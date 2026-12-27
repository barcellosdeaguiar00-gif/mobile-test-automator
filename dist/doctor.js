import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { defaultExec } from "./device.js";
import { HOVERFLY_UPGRADE_HINT, isVulnerableHoverflyVersion } from "./hoverfly.js";
const DEFAULT_CONFIG_PATH = "mobile-test-automator.config.json";
const ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const RESERVED_DEEPLINK_VARS = new Set(["token", "rawToken"]);
/**
 * Runs a subprocess via the given CommandExecutor without throwing on ENOENT or
 * non-zero exit codes, returning a structured diagnostic result instead.
 */
export async function safeExec(exec, binary, args) {
    try {
        const result = await exec(binary, args);
        return {
            ok: result.exitCode === 0,
            notFound: false,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            ...(result.exitCode !== 0
                ? {
                    error: firstLine(result.stderr, result.stdout).slice(0, 200) ||
                        `Exited with code ${result.exitCode}`,
                }
                : {}),
        };
    }
    catch (err) {
        const code = err?.code;
        const message = err instanceof Error ? err.message : String(err);
        const notFound = code === "ENOENT" || /\bENOENT\b/i.test(message);
        return {
            ok: false,
            notFound,
            stdout: "",
            stderr: "",
            error: message,
        };
    }
}
function firstLine(stdout, stderr = "") {
    const combined = stdout.trim() || stderr.trim();
    if (!combined)
        return "";
    return combined.split(/\r?\n/)[0]?.trim() ?? "";
}
function parseNodeMajor(rawVersion) {
    const normalized = rawVersion.trim().replace(/^v/i, "");
    const match = /^(\d+)/.exec(normalized);
    return match ? Number.parseInt(match[1], 10) : Number.NaN;
}
function collectPlaceholdersFromValue(value, out, exclude) {
    if (typeof value === "string") {
        for (const match of value.matchAll(ENV_PLACEHOLDER)) {
            const name = match[1];
            if (name && !exclude?.has(name)) {
                out.add(name);
            }
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            collectPlaceholdersFromValue(item, out, exclude);
        }
        return;
    }
    if (value !== null && typeof value === "object") {
        for (const entry of Object.values(value)) {
            collectPlaceholdersFromValue(entry, out, exclude);
        }
    }
}
function checkNodeVersion(rawVersion) {
    const major = parseNodeMajor(rawVersion);
    if (!Number.isFinite(major) || major < 20) {
        return {
            id: "node",
            name: "Node.js",
            status: "fail",
            detail: `Node.js ${rawVersion} (requires >= 20)`,
            hint: "Install Node.js 20 or newer (https://nodejs.org)",
        };
    }
    return {
        id: "node",
        name: "Node.js",
        status: "pass",
        detail: `Node.js ${rawVersion}`,
    };
}
async function checkMaestro(exec) {
    const res = await safeExec(exec, "maestro", ["--version"]);
    if (res.ok) {
        return {
            id: "maestro",
            name: "Maestro",
            status: "pass",
            detail: firstLine(res.stdout, res.stderr) || "installed",
        };
    }
    return {
        id: "maestro",
        name: "Maestro",
        status: "fail",
        detail: res.notFound
            ? "maestro binary not found in PATH"
            : res.error ?? "maestro --version failed",
        hint: 'Install Maestro: curl -Ls "https://get.maestro.mobile.dev" | bash',
    };
}
function checkConfigFile(configPath) {
    if (configPath) {
        try {
            const config = loadConfig(configPath);
            return {
                check: {
                    id: "config",
                    name: "Config",
                    status: "pass",
                    detail: `Valid config at ${configPath}`,
                },
                config,
            };
        }
        catch (err) {
            return {
                check: {
                    id: "config",
                    name: "Config",
                    status: "fail",
                    detail: err.message,
                    hint: `Verify "${configPath}" exists and matches the mobile-test-automator config schema`,
                },
            };
        }
    }
    if (existsSync(DEFAULT_CONFIG_PATH)) {
        try {
            const config = loadConfig(DEFAULT_CONFIG_PATH);
            return {
                check: {
                    id: "config",
                    name: "Config",
                    status: "pass",
                    detail: `Valid config at ${DEFAULT_CONFIG_PATH}`,
                },
                config,
            };
        }
        catch (err) {
            return {
                check: {
                    id: "config",
                    name: "Config",
                    status: "fail",
                    detail: err.message,
                    hint: `Fix schema errors in "${DEFAULT_CONFIG_PATH}" or run "mobile-test-automator init login"`,
                },
            };
        }
    }
    return {
        check: {
            id: "config",
            name: "Config",
            status: "warn",
            detail: `No ${DEFAULT_CONFIG_PATH} found in current directory`,
            hint: 'Run "mobile-test-automator init login" or pass --config <path>',
        },
    };
}
async function checkHoverflyAndSimulation(exec, skipHoverfly, config) {
    if (skipHoverfly || config?.hoverfly?.enabled === false) {
        return [
            {
                id: "hoverfly",
                name: "Hoverfly",
                status: "pass",
                detail: "Hoverfly disabled",
            },
        ];
    }
    const checks = [];
    const res = await safeExec(exec, "hoverfly", ["-version"]);
    if (res.ok && isVulnerableHoverflyVersion(firstLine(res.stdout, res.stderr))) {
        checks.push({
            id: "hoverfly",
            name: "Hoverfly",
            status: "fail",
            detail: firstLine(res.stdout, res.stderr),
            hint: HOVERFLY_UPGRADE_HINT,
        });
    }
    else if (res.ok) {
        checks.push({
            id: "hoverfly",
            name: "Hoverfly",
            status: "pass",
            detail: firstLine(res.stdout, res.stderr) || "installed",
        });
    }
    else {
        checks.push({
            id: "hoverfly",
            name: "Hoverfly",
            status: "fail",
            detail: res.notFound
                ? "hoverfly binary not found in PATH"
                : res.error ?? "hoverfly -version failed",
            hint: "Install Hoverfly (macOS: brew install SpectoLabs/tap/hoverfly; Linux: https://github.com/SpectoLabs/hoverfly/releases) or run with --no-hoverfly",
        });
    }
    const simulationPath = config?.hoverfly?.simulationPath;
    if (simulationPath) {
        if (!existsSync(simulationPath)) {
            checks.push({
                id: "simulation",
                name: "Hoverfly simulation",
                status: "fail",
                detail: `Simulation file not found: ${simulationPath}`,
                hint: "Create the simulation JSON file or update hoverfly.simulationPath",
            });
        }
        else {
            try {
                JSON.parse(readFileSync(simulationPath, "utf-8"));
                checks.push({
                    id: "simulation",
                    name: "Hoverfly simulation",
                    status: "pass",
                    detail: `Valid JSON simulation at ${simulationPath}`,
                });
            }
            catch (err) {
                checks.push({
                    id: "simulation",
                    name: "Hoverfly simulation",
                    status: "fail",
                    detail: `Invalid JSON in simulation file "${simulationPath}": ${err.message}`,
                    hint: "Fix JSON syntax in the Hoverfly simulation file",
                });
            }
        }
    }
    return checks;
}
function checkPreflight(preflight, envSource) {
    const checks = [];
    const requiredVars = new Set();
    const login = preflight.login;
    if (login.mode === "api") {
        collectPlaceholdersFromValue(login.endpoint, requiredVars);
        collectPlaceholdersFromValue(login.headers, requiredVars);
        collectPlaceholdersFromValue(login.body, requiredVars);
        if (login.inject?.method === "deeplink") {
            collectPlaceholdersFromValue(login.inject.urlTemplate, requiredVars, RESERVED_DEEPLINK_VARS);
        }
    }
    else {
        collectPlaceholdersFromValue(login.env, requiredVars);
    }
    const varList = [...requiredVars];
    const missingVars = varList.filter((name) => !envSource[name]?.trim());
    if (missingVars.length > 0) {
        checks.push({
            id: "preflight",
            name: "Preflight env",
            status: "fail",
            detail: `Missing required preflight environment variable(s): ${missingVars.join(", ")}`,
            hint: `Set ${missingVars.join(", ")} in your environment before running`,
        });
    }
    else {
        checks.push({
            id: "preflight",
            name: "Preflight env",
            status: "pass",
            detail: varList.length > 0
                ? `All ${varList.length} preflight env var(s) set (${varList.join(", ")})`
                : "Preflight configured (no env var placeholders referenced)",
        });
    }
    if (login.mode === "ui") {
        if (existsSync(login.flowPath)) {
            checks.push({
                id: "preflight-ui-flow",
                name: "Preflight UI flow",
                status: "pass",
                detail: `Preflight UI login flow found at ${login.flowPath}`,
            });
        }
        else {
            checks.push({
                id: "preflight-ui-flow",
                name: "Preflight UI flow",
                status: "fail",
                detail: `Preflight UI login flow not found: ${login.flowPath}`,
                hint: "Check preflight.login.flowPath in your config",
            });
        }
    }
    return checks;
}
async function checkAndroid(exec, targetPlatform) {
    const adbRes = await safeExec(exec, "adb", ["version"]);
    if (!adbRes.ok) {
        return [
            {
                id: "android-adb",
                name: "Android ADB",
                status: targetPlatform === "android" ? "fail" : "warn",
                detail: adbRes.notFound
                    ? "adb binary not found in PATH"
                    : adbRes.error ?? "adb version failed",
                hint: "Install Android SDK Platform-Tools and ensure adb is in PATH",
            },
        ];
    }
    const checks = [
        {
            id: "android-adb",
            name: "Android ADB",
            status: "pass",
            detail: firstLine(adbRes.stdout, adbRes.stderr) || "adb available",
        },
    ];
    const devicesRes = await safeExec(exec, "adb", ["devices"]);
    if (!devicesRes.ok) {
        checks.push({
            id: "android-device",
            name: "Android device",
            status: "warn",
            detail: devicesRes.error ?? "Failed to query connected Android devices",
            hint: "Boot an AVD in Android Studio or via emulator -avd <name>",
        });
        return checks;
    }
    const serials = [];
    for (const line of devicesRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("List of devices"))
            continue;
        const match = /^(\S+)\s+device\b/.exec(trimmed);
        if (match?.[1]) {
            serials.push(match[1]);
        }
    }
    if (serials.length > 1) {
        checks.push({
            id: "android-device",
            name: "Android device",
            status: "warn",
            detail: `${serials.length} connected Android devices: ${serials.join(", ")}`,
            hint: "Pass --device <serial> to run. Without it Maestro takes the first one, and clearState deletes the app's data there",
        });
    }
    else if (serials.length === 1) {
        checks.push({
            id: "android-device",
            name: "Android device",
            status: "pass",
            detail: `1 connected Android device: ${serials[0]}`,
        });
    }
    else {
        checks.push({
            id: "android-device",
            name: "Android device",
            status: "warn",
            detail: "No connected Android emulator/device",
            hint: "Boot an AVD in Android Studio or via emulator -avd <name>",
        });
    }
    return checks;
}
async function checkIos(exec, targetPlatform) {
    const simctlRes = await safeExec(exec, "xcrun", [
        "simctl",
        "list",
        "devices",
        "booted",
    ]);
    if (!simctlRes.ok) {
        return [
            {
                id: "ios-simctl",
                name: "iOS simctl",
                status: targetPlatform === "ios" ? "fail" : "warn",
                detail: simctlRes.notFound
                    ? "xcrun binary not found in PATH"
                    : simctlRes.error ?? "xcrun simctl failed",
                hint: "Install Xcode and Command Line Tools (macOS required for iOS simulators)",
            },
        ];
    }
    const checks = [
        {
            id: "ios-simctl",
            name: "iOS simctl",
            status: "pass",
            detail: "xcrun simctl available",
        },
    ];
    const booted = simctlRes.stdout
        .split(/\r?\n/)
        .filter((line) => line.includes("(Booted)"))
        .map((line) => line.trim().replace(/\s*\(Booted\)\s*$/, ""));
    if (booted.length >= 1) {
        checks.push({
            id: "ios-device",
            name: "iOS simulator",
            status: "pass",
            detail: `${booted.length} booted iOS simulator(s): ${booted.join(", ")}`,
        });
    }
    else {
        checks.push({
            id: "ios-device",
            name: "iOS simulator",
            status: "warn",
            detail: "No booted iOS Simulator",
            hint: 'Boot a simulator in Xcode or via "xcrun simctl boot <UDID>"',
        });
    }
    return checks;
}
function checkAiKey(config, envSource, checkAi) {
    const provider = config?.ai?.provider ?? "anthropic";
    const apiKeyEnv = config?.ai?.apiKeyEnv ??
        (provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY");
    const isSet = Boolean(envSource[apiKeyEnv]?.trim());
    if (isSet) {
        return {
            id: "ai-key",
            name: "AI API key",
            status: "pass",
            detail: `${apiKeyEnv} is set (${provider})`,
        };
    }
    return {
        id: "ai-key",
        name: "AI API key",
        status: checkAi ? "fail" : "warn",
        detail: `${apiKeyEnv} is not set (optional for deterministic run; required for generate/triage/--triage-on-failure)`,
        hint: `Export ${apiKeyEnv} in your environment to enable AI commands`,
    };
}
/**
 * Inspects the local environment (Node.js, Maestro, config, Hoverfly, preflight env,
 * Android/iOS tooling & devices, and AI key availability) without leaking secret values.
 */
export async function runDoctor(options = {}) {
    const exec = options.exec ?? defaultExec;
    const envSource = options.env ?? process.env;
    const nodeVersion = options.nodeVersion ?? process.versions.node;
    const checks = [];
    checks.push(checkNodeVersion(nodeVersion));
    checks.push(await checkMaestro(exec));
    const { check: configCheck, config: loadedConfig } = checkConfigFile(options.configPath);
    checks.push(configCheck);
    checks.push(...(await checkHoverflyAndSimulation(exec, options.skipHoverfly, loadedConfig)));
    if (loadedConfig?.preflight) {
        checks.push(...checkPreflight(loadedConfig.preflight, envSource));
    }
    if (options.platform === undefined || options.platform === "android") {
        checks.push(...(await checkAndroid(exec, options.platform)));
    }
    if (options.platform === undefined || options.platform === "ios") {
        checks.push(...(await checkIos(exec, options.platform)));
    }
    checks.push(checkAiKey(loadedConfig, envSource, options.checkAi));
    const summary = { pass: 0, warn: 0, fail: 0 };
    for (const check of checks) {
        summary[check.status] += 1;
    }
    return {
        ok: summary.fail === 0,
        platform: options.platform ?? "all",
        checks,
        summary,
    };
}
const STATUS_BADGE = {
    pass: "[PASS]",
    warn: "[WARN]",
    fail: "[FAIL]",
};
/**
 * Formats a DoctorReport into a human-readable CLI diagnostic summary.
 */
export function formatDoctorReport(report) {
    const lines = [`Doctor report (platform: ${report.platform})`, ""];
    for (const check of report.checks) {
        lines.push(`${STATUS_BADGE[check.status]} ${check.name}: ${check.detail}`);
        if (check.hint) {
            lines.push(`       Hint: ${check.hint}`);
        }
    }
    lines.push("");
    lines.push(`Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`);
    return lines.join("\n");
}
