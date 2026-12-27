import { z } from "zod";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const injectSchema = z.discriminatedUnion("method", [
    z.object({
        method: z.literal("env"),
    }),
    z.object({
        method: z.literal("deeplink"),
        urlTemplate: z.string().min(1),
        /** Optional target platform; can be supplied at runtime via `--platform android|ios`. */
        platform: z.enum(["android", "ios"]).optional(),
    }),
]);
const apiLoginSchema = z.object({
    mode: z.literal("api"),
    endpoint: z.string().min(1),
    method: z.enum(["GET", "POST", "PUT", "PATCH"]).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.unknown()).optional(),
    tokenPath: z.string().min(1),
    envVar: z.string().min(1).optional(),
    inject: injectSchema.optional(),
});
const uiLoginSchema = z.object({
    mode: z.literal("ui"),
    flowPath: z.string().min(1),
    env: z.record(z.string(), z.string()).optional(),
});
const loginSchema = z.discriminatedUnion("mode", [
    apiLoginSchema,
    uiLoginSchema,
]);
const hoverflySchema = z.object({
    enabled: z.boolean().optional(),
    proxyPort: z.number().int().min(1).max(65535).optional(),
    adminPort: z.number().int().min(1).max(65535).optional(),
    simulationPath: z.string().min(1).optional(),
    androidProxy: z.boolean().optional(),
    iosProxy: z.boolean().optional(),
    iosNetworkService: z.string().min(1).optional(),
    caCertPath: z.string().min(1).optional(),
    caKeyPath: z.string().min(1).optional(),
});
const aiSchema = z.object({
    provider: z.enum(["anthropic", "openai"]).optional(),
    model: z.string().min(1).optional(),
    apiKeyEnv: z.string().min(1).optional(),
    /** Rejected on purpose: a repo-supplied config must not choose where API keys are sent. */
    baseUrl: z
        .never({ error: "not allowed in the config file; pass --base-url (generate/triage) or --ai-base-url (run)" })
        .optional(),
});
export const configSchema = z.object({
    preflight: z
        .object({
        login: loginSchema,
    })
        .optional(),
    hoverfly: hoverflySchema.optional(),
    ai: aiSchema.optional(),
});
export function loadConfig(path = "mobile-test-automator.config.json") {
    let raw;
    try {
        raw = readFileSync(path, "utf-8");
    }
    catch (err) {
        throw new Error(`Failed to read config file at "${path}": ${err.message}`);
    }
    let json;
    try {
        json = JSON.parse(raw);
    }
    catch (err) {
        throw new Error(`Failed to parse config file at "${path}" as JSON: ${err.message}`);
    }
    const result = configSchema.safeParse(json);
    if (!result.success) {
        throw new Error(`Invalid config file at "${path}": ${result.error.message}`);
    }
    return result.data;
}
export function writeConfig(config, path = "mobile-test-automator.config.json") {
    const result = configSchema.safeParse(config);
    if (!result.success) {
        throw new Error(`Invalid config: ${result.error.message}`);
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(result.data, null, 2));
}
