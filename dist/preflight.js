import { openDeepLink } from "./device.js";
import { runMaestroFlow, } from "./maestro.js";
const ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function redactSecrets(text, secrets) {
    const candidates = new Set();
    for (const secret of secrets) {
        if (!secret)
            continue;
        candidates.add(secret);
        // Artifacts carry the same value JSON- or XML-escaped.
        candidates.add(JSON.stringify(secret).slice(1, -1));
        candidates.add(secret
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;"));
        const encoded = encodeURIComponent(secret);
        if (encoded) {
            candidates.add(encoded);
        }
    }
    if (candidates.size === 0) {
        return text;
    }
    const sorted = [...candidates].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(sorted.map(escapeRegExp).join("|"), "g");
    return text.replace(pattern, () => "[REDACTED]");
}
function sanitizeUrlForLog(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return `${parsed.origin}${parsed.pathname}`;
    }
    catch {
        return rawUrl.split("?")[0] ?? rawUrl;
    }
}
/**
 * Replaces `${VAR_NAME}` placeholders with values from `env`.
 * Throws if any referenced variable is missing so secrets are never silently empty.
 */
export function interpolateString(input, env = process.env, collectedSecrets) {
    return input.replace(ENV_PLACEHOLDER, (_match, name) => {
        const val = env[name];
        if (val === undefined) {
            throw new Error(`Missing required environment variable "${name}" referenced in preflight config`);
        }
        if (collectedSecrets && val.length > 0) {
            collectedSecrets.add(val);
        }
        return val;
    });
}
export function interpolateValue(value, env = process.env, collectedSecrets) {
    if (typeof value === "string") {
        return interpolateString(value, env, collectedSecrets);
    }
    if (Array.isArray(value)) {
        return value.map((item) => interpolateValue(item, env, collectedSecrets));
    }
    if (value !== null && typeof value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = interpolateValue(v, env, collectedSecrets);
        }
        return out;
    }
    return value;
}
/**
 * Resolves a dot-separated path (e.g. `data.session.token` or `items.0.token`)
 * from a JSON payload and validates that it yields a non-empty string token.
 */
export function extractJsonPath(payload, path) {
    const segments = path.split(".").filter((s) => s.length > 0);
    if (segments.length === 0) {
        throw new Error(`Invalid tokenPath "${path}": must not be empty`);
    }
    let current = payload;
    for (const segment of segments) {
        if (current === null || typeof current !== "object") {
            throw new Error(`Could not resolve tokenPath "${path}": stopped at "${segment}" on non-object value`);
        }
        if (Array.isArray(current)) {
            const idx = Number(segment);
            if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
                throw new Error(`Could not resolve tokenPath "${path}": invalid array index "${segment}"`);
            }
            current = current[idx];
        }
        else {
            const record = current;
            if (!Object.hasOwn(record, segment)) {
                throw new Error(`Could not resolve tokenPath "${path}": property "${segment}" not found`);
            }
            current = record[segment];
        }
    }
    if (typeof current !== "string" || current.trim().length === 0) {
        throw new Error(`Value at tokenPath "${path}" must be a non-empty string (got ${typeof current})`);
    }
    return current;
}
function hasHeaderCaseInsensitive(headers, target) {
    const lower = target.toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}
/**
 * Executes the preflight login fixture against the real backend (before Hoverfly
 * simulations are active) and prepares/injects the genuine session for downstream tests.
 */
export async function runPreflight(preflight, deps = {}) {
    const envSource = deps.env ?? process.env;
    const login = preflight.login;
    if (login.mode === "api") {
        const fetchImpl = deps.fetchImpl ?? fetch;
        const interpolatedSecrets = new Set();
        const endpoint = interpolateString(login.endpoint, envSource, interpolatedSecrets);
        const method = login.method ?? "POST";
        const headers = {};
        if (login.headers) {
            for (const [k, v] of Object.entries(login.headers)) {
                headers[k] = interpolateString(v, envSource, interpolatedSecrets);
            }
        }
        let requestBody;
        if (login.body !== undefined && method !== "GET") {
            const resolvedBody = interpolateValue(login.body, envSource, interpolatedSecrets);
            requestBody = JSON.stringify(resolvedBody);
            if (!hasHeaderCaseInsensitive(headers, "content-type")) {
                headers["Content-Type"] = "application/json";
            }
        }
        const res = await fetchImpl(endpoint, {
            method,
            headers,
            body: requestBody,
        });
        if (!res.ok) {
            const text = await res.text();
            const snippet = redactSecrets(text, [...interpolatedSecrets]).slice(0, 300);
            throw new Error(`Preflight API login failed (${method} ${sanitizeUrlForLog(endpoint)}): ${res.status} ${res.statusText}${snippet ? ` - ${snippet}` : ""}`);
        }
        let json;
        try {
            json = await res.json();
        }
        catch (err) {
            const msg = redactSecrets(err.message, [...interpolatedSecrets]);
            throw new Error(`Preflight API login response from "${sanitizeUrlForLog(endpoint)}" is not valid JSON: ${msg}`);
        }
        const token = extractJsonPath(json, login.tokenPath);
        const envVar = login.envVar ?? "PREFLIGHT_TOKEN";
        if (login.inject?.method === "deeplink") {
            const targetPlatform = deps.platform ?? login.inject.platform;
            if (!targetPlatform) {
                throw new Error('Deep link injection requires a target platform: set "preflight.login.inject.platform" in config or pass --platform android|ios');
            }
            const url = interpolateString(login.inject.urlTemplate, {
                ...envSource,
                token: encodeURIComponent(token),
                rawToken: token,
            });
            const openLink = deps.openLink ?? openDeepLink;
            try {
                await openLink({
                    platform: targetPlatform,
                    url,
                    device: deps.device,
                });
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new Error(redactSecrets(msg, [token, ...interpolatedSecrets]));
            }
        }
        return {
            mode: "api",
            token,
            env: { [envVar]: token },
        };
    }
    // mode === "ui"
    const resolvedFlowEnv = {};
    if (login.env) {
        for (const [k, v] of Object.entries(login.env)) {
            resolvedFlowEnv[k] = interpolateString(v, envSource);
        }
    }
    const runFlow = deps.runFlow ?? runMaestroFlow;
    const result = await runFlow(login.flowPath, {
        env: Object.keys(resolvedFlowEnv).length > 0 ? resolvedFlowEnv : undefined,
        platform: deps.platform,
        device: deps.device,
    }, deps.maestroBinary);
    if (!result.passed) {
        const detail = redactSecrets(result.stderr.trim() || result.stdout.trim(), Object.values(resolvedFlowEnv));
        throw new Error(`Preflight UI login flow "${login.flowPath}" failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`);
    }
    return {
        mode: "ui",
        env: {},
    };
}
