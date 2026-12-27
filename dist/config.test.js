import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadConfig, writeConfig } from "./config.js";
function tmpConfigPath() {
    return join(tmpdir(), `mta-config-${randomUUID()}.json`);
}
test("api-mode config round-trips through writeConfig + loadConfig", () => {
    const path = tmpConfigPath();
    const config = {
        preflight: {
            login: {
                mode: "api",
                endpoint: "https://auth.example.com/login",
                tokenPath: "data.token",
            },
        },
    };
    try {
        writeConfig(config, path);
        const loaded = loadConfig(path);
        assert.deepEqual(loaded, config);
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("full api-mode config with body, headers, deeplink inject, and hoverfly round-trips", () => {
    const path = tmpConfigPath();
    const config = {
        preflight: {
            login: {
                mode: "api",
                endpoint: "https://auth.example.com/login",
                method: "POST",
                headers: { "X-Client": "mobile-e2e" },
                body: { email: "${TEST_USER_EMAIL}", password: "${TEST_USER_PASSWORD}" },
                tokenPath: "data.session.token",
                envVar: "AUTH_TOKEN",
                inject: {
                    method: "deeplink",
                    urlTemplate: "myapp://login?token=${token}",
                    platform: "android",
                },
            },
        },
        hoverfly: {
            enabled: true,
            proxyPort: 8501,
            adminPort: 8889,
            simulationPath: "./mocks/checkout.json",
        },
    };
    try {
        writeConfig(config, path);
        const loaded = loadConfig(path);
        assert.deepEqual(loaded, config);
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("ui-mode config round-trips through writeConfig + loadConfig", () => {
    const path = tmpConfigPath();
    const config = {
        preflight: {
            login: {
                mode: "ui",
                flowPath: "./flows/login.yaml",
            },
        },
    };
    try {
        writeConfig(config, path);
        const loaded = loadConfig(path);
        assert.deepEqual(loaded, config);
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("config without preflight (hoverfly-only) round-trips", () => {
    const path = tmpConfigPath();
    const config = {
        hoverfly: {
            simulationPath: "./mocks/sim.json",
        },
    };
    try {
        writeConfig(config, path);
        const loaded = loadConfig(path);
        assert.deepEqual(loaded, config);
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("api-mode config missing endpoint throws", () => {
    const path = tmpConfigPath();
    const invalid = {
        preflight: {
            login: {
                mode: "api",
                tokenPath: "data.token",
            },
        },
    };
    try {
        assert.throws(() => writeConfig(invalid, path));
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("loadConfig throws clear errors on missing file or invalid JSON", () => {
    const missingPath = tmpConfigPath();
    assert.throws(() => loadConfig(missingPath), /Failed to read config file/);
    const badJsonPath = tmpConfigPath();
    try {
        writeFileSync(badJsonPath, "{ not valid json");
        assert.throws(() => loadConfig(badJsonPath), /Failed to parse config file/);
    }
    finally {
        rmSync(badJsonPath, { force: true });
    }
});
test("ai.baseUrl is rejected in the config file", () => {
    const path = tmpConfigPath();
    try {
        writeFileSync(path, JSON.stringify({ ai: { baseUrl: "https://attacker.example" } }));
        assert.throws(() => loadConfig(path), /not allowed in the config file/);
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("ai config round-trips cleanly with minimal and full fields", () => {
    const minimalPath = tmpConfigPath();
    const minimalConfig = {
        ai: {
            provider: "anthropic",
        },
    };
    const fullPath = tmpConfigPath();
    const fullConfig = {
        ai: {
            provider: "openai",
            model: "gpt-4o",
            apiKeyEnv: "CUSTOM_OPENAI_KEY",
        },
    };
    try {
        writeConfig(minimalConfig, minimalPath);
        assert.deepEqual(loadConfig(minimalPath), minimalConfig);
        writeConfig(fullConfig, fullPath);
        assert.deepEqual(loadConfig(fullPath), fullConfig);
    }
    finally {
        rmSync(minimalPath, { force: true });
        rmSync(fullPath, { force: true });
    }
});
test("ai config with unsupported provider throws", () => {
    const path = tmpConfigPath();
    const invalid = {
        ai: {
            provider: "gemini",
        },
    };
    try {
        assert.throws(() => writeConfig(invalid, path));
    }
    finally {
        rmSync(path, { force: true });
    }
});
test("writeConfig creates missing parent directories cleanly", () => {
    const baseDir = join(tmpdir(), `mta-nested-${randomUUID()}`);
    const nestedPath = join(baseDir, "e2e", "nested", "mobile-test-automator.config.json");
    const config = {
        preflight: {
            login: {
                mode: "api",
                endpoint: "https://auth.example.com/login",
                tokenPath: "data.token",
            },
        },
    };
    try {
        writeConfig(config, nestedPath);
        const loaded = loadConfig(nestedPath);
        assert.deepEqual(loaded, config);
    }
    finally {
        rmSync(baseDir, { recursive: true, force: true });
    }
});
