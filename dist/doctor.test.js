import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDoctorReport, runDoctor, safeExec, } from "./doctor.js";
function makeTempDir() {
    return mkdtempSync(join(tmpdir(), "mta-doctor-"));
}
function enoentError(binary) {
    const err = new Error(`spawn ${binary} ENOENT`);
    err.code = "ENOENT";
    return err;
}
function makeHealthyExec() {
    return async (binary, args) => {
        if (binary === "maestro" && args[0] === "--version") {
            return { exitCode: 0, stdout: "1.39.1\n", stderr: "" };
        }
        if (binary === "hoverfly" && args[0] === "-version") {
            return { exitCode: 0, stdout: "v1.12.18\n", stderr: "" };
        }
        if (binary === "adb" && args[0] === "version") {
            return {
                exitCode: 0,
                stdout: "Android Debug Bridge version 1.0.41\nVersion 35.0.2\n",
                stderr: "",
            };
        }
        if (binary === "adb" && args[0] === "devices") {
            return {
                exitCode: 0,
                stdout: [
                    "List of devices attached",
                    "emulator-5554\tdevice product:sdk_gphone64_arm64",
                    "offline-device\toffline",
                    "",
                ].join("\n"),
                stderr: "",
            };
        }
        if (binary === "xcrun" && args[0] === "simctl") {
            return {
                exitCode: 0,
                stdout: [
                    "== Devices ==",
                    "-- iOS 18.0 --",
                    "    iPhone 16 Pro (AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE) (Booted)",
                ].join("\n"),
                stderr: "",
            };
        }
        throw new Error(`Unexpected command: ${binary} ${args.join(" ")}`);
    };
}
function findCheck(checks, id) {
    const found = checks.find((c) => c.id === id);
    assert.ok(found, `Expected check "${id}" to be present`);
    return found;
}
test("safeExec handles success, non-zero exit code, and ENOENT cleanly", async () => {
    const exec = async (binary) => {
        if (binary === "good") {
            return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        if (binary === "bad") {
            return { exitCode: 2, stdout: "", stderr: "boom\n" };
        }
        throw enoentError(binary);
    };
    const okRes = await safeExec(exec, "good", []);
    assert.deepEqual(okRes, {
        ok: true,
        notFound: false,
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
    });
    const failRes = await safeExec(exec, "bad", []);
    assert.deepEqual(failRes, {
        ok: false,
        notFound: false,
        exitCode: 2,
        stdout: "",
        stderr: "boom\n",
        error: "boom",
    });
    const missingRes = await safeExec(exec, "missing-bin", ["--version"]);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.notFound, true);
    assert.equal(missingRes.exitCode, undefined);
    assert.match(missingRes.error ?? "", /ENOENT/);
});
test("healthy full local environment passes all checks with zero warnings/failures", async () => {
    const dir = makeTempDir();
    const simPath = join(dir, "simulation.json");
    const configPath = join(dir, "mobile-test-automator.config.json");
    const secretPassword = "super-secret-password-value";
    const secretApiKey = "sk-ant-very-secret-key";
    try {
        writeFileSync(simPath, JSON.stringify({ data: { pairs: [] }, meta: {} }));
        writeFileSync(configPath, JSON.stringify({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "${AUTH_BASE_URL}/login",
                    headers: { "X-Api-Key": "${AUTH_CLIENT_KEY}" },
                    body: { email: "${TEST_USER_EMAIL}", password: "${TEST_USER_PASSWORD}" },
                    tokenPath: "data.token",
                    inject: {
                        method: "deeplink",
                        urlTemplate: "myapp://auth?token=${token}&raw=${rawToken}",
                    },
                },
            },
            hoverfly: {
                enabled: true,
                simulationPath: simPath,
            },
            ai: {
                provider: "anthropic",
            },
        }));
        const report = await runDoctor({
            configPath,
            nodeVersion: "20.18.0",
            exec: makeHealthyExec(),
            env: {
                AUTH_BASE_URL: "https://auth.example.com",
                AUTH_CLIENT_KEY: "client-key-secret",
                TEST_USER_EMAIL: "tester@example.com",
                TEST_USER_PASSWORD: secretPassword,
                ANTHROPIC_API_KEY: secretApiKey,
            },
        });
        assert.equal(report.ok, true);
        assert.equal(report.platform, "all");
        assert.deepEqual(report.summary, { pass: 11, warn: 0, fail: 0 });
        assert.deepEqual(report.checks.map((c) => c.id), [
            "node",
            "maestro",
            "config",
            "hoverfly",
            "simulation",
            "preflight",
            "android-adb",
            "android-device",
            "ios-simctl",
            "ios-device",
            "ai-key",
        ]);
        const formatted = formatDoctorReport(report);
        assert.ok(!formatted.includes(secretPassword));
        assert.ok(!formatted.includes(secretApiKey));
        assert.ok(!JSON.stringify(report).includes(secretPassword));
        assert.ok(!JSON.stringify(report).includes(secretApiKey));
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("reports missing Maestro, Hoverfly, preflight env vars, simulation file, and never leaks secrets", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const missingSimPath = join(dir, "does-not-exist.json");
    const presentSecret = "present-secret-must-never-appear";
    const aiSecret = "sk-openai-must-never-appear";
    try {
        writeFileSync(configPath, JSON.stringify({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    body: {
                        user: "${PRESENT_USER}",
                        password: "${MISSING_PASSWORD}",
                    },
                    tokenPath: "token",
                },
            },
            hoverfly: {
                enabled: true,
                simulationPath: missingSimPath,
            },
            ai: {
                provider: "openai",
            },
        }));
        const exec = async (binary) => {
            throw enoentError(binary);
        };
        const report = await runDoctor({
            configPath,
            nodeVersion: "18.19.0",
            exec,
            env: {
                PRESENT_USER: presentSecret,
                OPENAI_API_KEY: aiSecret,
            },
        });
        assert.equal(report.ok, false);
        const nodeCheck = findCheck(report.checks, "node");
        assert.equal(nodeCheck.status, "fail");
        assert.match(nodeCheck.hint ?? "", /Node\.js 20/);
        const maestroCheck = findCheck(report.checks, "maestro");
        assert.equal(maestroCheck.status, "fail");
        assert.equal(maestroCheck.hint, 'Install Maestro: curl -Ls "https://get.maestro.mobile.dev" | bash');
        const hoverflyCheck = findCheck(report.checks, "hoverfly");
        assert.equal(hoverflyCheck.status, "fail");
        assert.match(hoverflyCheck.hint ?? "", /SpectoLabs\/tap\/hoverfly/);
        assert.match(hoverflyCheck.hint ?? "", /--no-hoverfly/);
        const simCheck = findCheck(report.checks, "simulation");
        assert.equal(simCheck.status, "fail");
        const preflightCheck = findCheck(report.checks, "preflight");
        assert.equal(preflightCheck.status, "fail");
        assert.match(preflightCheck.detail, /MISSING_PASSWORD/);
        assert.ok(!preflightCheck.detail.includes("PRESENT_USER"));
        const aiCheck = findCheck(report.checks, "ai-key");
        assert.equal(aiCheck.status, "pass");
        assert.equal(aiCheck.detail, "OPENAI_API_KEY is set (openai)");
        const serialized = JSON.stringify(report);
        const formatted = formatDoctorReport(report);
        assert.ok(!serialized.includes(presentSecret));
        assert.ok(!serialized.includes(aiSecret));
        assert.ok(!formatted.includes(presentSecret));
        assert.ok(!formatted.includes(aiSecret));
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("invalid JSON simulation file fails simulation check", async () => {
    const dir = makeTempDir();
    const simPath = join(dir, "broken.json");
    const configPath = join(dir, "config.json");
    try {
        writeFileSync(simPath, "{ not valid json");
        writeFileSync(configPath, JSON.stringify({
            hoverfly: { enabled: true, simulationPath: simPath },
        }));
        const report = await runDoctor({
            configPath,
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: {},
        });
        assert.equal(report.ok, false);
        const simCheck = findCheck(report.checks, "simulation");
        assert.equal(simCheck.status, "fail");
        assert.match(simCheck.detail, /Invalid JSON/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("platform scoping: ios ignores missing adb and fails on missing xcrun; android ignores missing xcrun and fails on missing adb; all warns on missing tools", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    try {
        writeFileSync(configPath, JSON.stringify({ hoverfly: { enabled: false } }));
        const noPlatformToolsExec = async (binary, args) => {
            if (binary === "maestro") {
                return { exitCode: 0, stdout: "1.39.0\n", stderr: "" };
            }
            if (binary === "adb" || binary === "xcrun") {
                throw enoentError(binary);
            }
            throw new Error(`Unexpected: ${binary} ${args.join(" ")}`);
        };
        const iosReport = await runDoctor({
            platform: "ios",
            configPath,
            nodeVersion: "20.11.0",
            exec: noPlatformToolsExec,
            env: {},
        });
        assert.equal(iosReport.ok, false);
        assert.equal(iosReport.checks.some((c) => c.id.startsWith("android-")), false);
        assert.equal(findCheck(iosReport.checks, "ios-simctl").status, "fail");
        assert.equal(iosReport.checks.some((c) => c.id === "ios-device"), false);
        const androidReport = await runDoctor({
            platform: "android",
            configPath,
            nodeVersion: "20.11.0",
            exec: noPlatformToolsExec,
            env: {},
        });
        assert.equal(androidReport.ok, false);
        assert.equal(androidReport.checks.some((c) => c.id.startsWith("ios-")), false);
        assert.equal(findCheck(androidReport.checks, "android-adb").status, "fail");
        assert.equal(androidReport.checks.some((c) => c.id === "android-device"), false);
        const allReport = await runDoctor({
            configPath,
            nodeVersion: "20.11.0",
            exec: noPlatformToolsExec,
            env: {},
        });
        assert.equal(allReport.ok, true);
        assert.equal(findCheck(allReport.checks, "android-adb").status, "warn");
        assert.equal(findCheck(allReport.checks, "ios-simctl").status, "warn");
        assert.equal(findCheck(allReport.checks, "ai-key").status, "warn");
        assert.equal(allReport.summary.warn, 3);
        assert.equal(allReport.summary.fail, 0);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("skipHoverfly passes when hoverfly binary is absent, and checkAi turns missing AI key into fail", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    try {
        writeFileSync(configPath, JSON.stringify({
            hoverfly: { enabled: true, simulationPath: join(dir, "missing.json") },
            ai: { provider: "anthropic", apiKeyEnv: "CUSTOM_LLM_KEY" },
        }));
        const exec = async (binary, args) => {
            if (binary === "maestro") {
                return { exitCode: 0, stdout: "1.39.0\n", stderr: "" };
            }
            if (binary === "hoverfly") {
                throw enoentError("hoverfly");
            }
            if (binary === "adb" && args[0] === "version") {
                return { exitCode: 0, stdout: "adb 1.0.41\n", stderr: "" };
            }
            if (binary === "adb" && args[0] === "devices") {
                return { exitCode: 0, stdout: "List of devices attached\n\n", stderr: "" };
            }
            if (binary === "xcrun") {
                return { exitCode: 0, stdout: "== Devices ==\n", stderr: "" };
            }
            throw new Error(`Unexpected: ${binary}`);
        };
        const report = await runDoctor({
            configPath,
            skipHoverfly: true,
            checkAi: true,
            nodeVersion: "22.0.0",
            exec,
            env: {},
        });
        assert.equal(report.ok, false);
        const hoverflyCheck = findCheck(report.checks, "hoverfly");
        assert.equal(hoverflyCheck.status, "pass");
        assert.equal(hoverflyCheck.detail, "Hoverfly disabled");
        assert.equal(report.checks.some((c) => c.id === "simulation"), false);
        assert.equal(findCheck(report.checks, "android-device").status, "warn");
        assert.equal(findCheck(report.checks, "ios-device").status, "warn");
        const aiCheck = findCheck(report.checks, "ai-key");
        assert.equal(aiCheck.status, "fail");
        assert.match(aiCheck.detail, /CUSTOM_LLM_KEY is not set/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("several Android devices are a warning, because Maestro takes the first one", async () => {
    const healthy = makeHealthyExec();
    const report = await runDoctor({
        platform: "android",
        exec: async (binary, args) => binary === "adb" && args[0] === "devices"
            ? { exitCode: 0, stdout: "List of devices attached\nR5CX123\tdevice\nemulator-5554\tdevice\n", stderr: "" }
            : healthy(binary, args),
        env: {},
    });
    const check = findCheck(report.checks, "android-device");
    assert.equal(check.status, "warn");
    assert.match(check.detail, /R5CX123, emulator-5554/);
    assert.match(check.hint ?? "", /--device/);
});
test("reserved deeplink placeholders ${token} and ${rawToken} are not flagged as missing env vars", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    try {
        writeFileSync(configPath, JSON.stringify({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    tokenPath: "token",
                    inject: {
                        method: "deeplink",
                        urlTemplate: "myapp://callback?token=${token}&raw=${rawToken}&env=${APP_ENV}",
                    },
                },
            },
            hoverfly: { enabled: false },
        }));
        const report = await runDoctor({
            configPath,
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: { APP_ENV: "staging" },
        });
        const preflightCheck = findCheck(report.checks, "preflight");
        assert.equal(preflightCheck.status, "pass");
        assert.match(preflightCheck.detail, /APP_ENV/);
        assert.ok(!preflightCheck.detail.includes("token"));
        assert.ok(!preflightCheck.detail.includes("rawToken"));
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("ui preflight mode validates env placeholders and flowPath existence", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const flowPath = join(dir, "login.yaml");
    try {
        writeFileSync(flowPath, "appId: com.example\n---\n- launchApp\n");
        writeFileSync(configPath, JSON.stringify({
            preflight: {
                login: {
                    mode: "ui",
                    flowPath,
                    env: {
                        EMAIL: "${UI_EMAIL}",
                        STATIC_FLAG: "true",
                    },
                },
            },
            hoverfly: { enabled: false },
        }));
        const passReport = await runDoctor({
            configPath,
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: { UI_EMAIL: "ui@example.com" },
        });
        assert.equal(findCheck(passReport.checks, "preflight").status, "pass");
        assert.equal(findCheck(passReport.checks, "preflight-ui-flow").status, "pass");
        rmSync(flowPath, { force: true });
        const failReport = await runDoctor({
            configPath,
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: {},
        });
        assert.equal(failReport.ok, false);
        assert.equal(findCheck(failReport.checks, "preflight").status, "fail");
        assert.equal(findCheck(failReport.checks, "preflight-ui-flow").status, "fail");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("omitted configPath warns when default config is absent and fails when explicit configPath is missing", async () => {
    const dir = makeTempDir();
    const originalCwd = process.cwd();
    try {
        process.chdir(dir);
        const missingDefaultReport = await runDoctor({
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: {},
        });
        const configCheck = findCheck(missingDefaultReport.checks, "config");
        assert.equal(configCheck.status, "warn");
        assert.match(configCheck.detail, /No mobile-test-automator\.config\.json found/);
        assert.equal(configCheck.hint, 'Run "mobile-test-automator init login" or pass --config <path>');
        const missingExplicitReport = await runDoctor({
            configPath: join(dir, "nonexistent.json"),
            nodeVersion: "20.11.0",
            exec: makeHealthyExec(),
            env: {},
        });
        assert.equal(missingExplicitReport.ok, false);
        assert.equal(findCheck(missingExplicitReport.checks, "config").status, "fail");
    }
    finally {
        process.chdir(originalCwd);
        rmSync(dir, { recursive: true, force: true });
    }
});
test("formatDoctorReport renders [PASS], [WARN], [FAIL], indented Hint, and Summary cleanly", () => {
    const output = formatDoctorReport({
        ok: false,
        platform: "android",
        checks: [
            { id: "node", name: "Node.js", status: "pass", detail: "Node.js 20.18.0" },
            {
                id: "android-device",
                name: "Android device",
                status: "warn",
                detail: "No connected Android emulator/device",
                hint: "Boot an AVD",
            },
            {
                id: "maestro",
                name: "Maestro",
                status: "fail",
                detail: "maestro binary not found in PATH",
                hint: "Install Maestro",
            },
        ],
        summary: { pass: 1, warn: 1, fail: 1 },
    });
    assert.equal(output, [
        "Doctor report (platform: android)",
        "",
        "[PASS] Node.js: Node.js 20.18.0",
        "[WARN] Android device: No connected Android emulator/device",
        "       Hint: Boot an AVD",
        "[FAIL] Maestro: maestro binary not found in PATH",
        "       Hint: Install Maestro",
        "",
        "Summary: 1 passed, 1 warning(s), 1 failed",
    ].join("\n"));
});
