import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildProgram, collectConfiguredSecrets, doctorCommand, generateCommand, run, triageCommand, } from "./cli.js";
import { loadConfig, writeConfig } from "./config.js";
import { validateMaestroFlowYaml } from "./ai/generate.js";
import { captureDeviceLogs } from "./device.js";
import { executionReportSchema } from "./report.js";
function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "mta-cli-test-"));
    return fn(dir).finally(() => {
        rmSync(dir, { recursive: true, force: true });
    });
}
test("run() executes preflight BEFORE starting Hoverfly, loads simulation, runs Maestro with token, and stops Hoverfly", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const simPath = join(dir, "sim.json");
        writeFileSync(simPath, JSON.stringify({ data: { pairs: [] } }));
        const config = {
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    tokenPath: "data.token",
                    envVar: "SESSION_TOKEN",
                },
            },
            hoverfly: {
                proxyPort: 8555,
                adminPort: 8899,
                simulationPath: simPath,
            },
        };
        writeConfig(config, configPath);
        const timeline = [];
        let hoverflyPorts = {};
        let maestroEnv;
        const res = await run("flows/checkout.yaml", {
            configPath,
            platform: "android",
            device: "emulator-5554",
            junitOutput: "reports/junit.xml",
            quiet: true,
        }, {
            preflightDeps: {
                fetchImpl: async () => {
                    timeline.push("preflight:api");
                    return new Response(JSON.stringify({ data: { token: "live-tok" } }), {
                        status: 200,
                    });
                },
            },
            createHoverfly: (opts) => {
                hoverflyPorts = { proxyPort: opts.proxyPort, adminPort: opts.adminPort };
                return {
                    proxyPort: opts.proxyPort ?? 8500,
                    start: async () => {
                        timeline.push("hoverfly:start");
                    },
                    loadSimulationFile: async (path) => {
                        timeline.push(`hoverfly:load:${path}`);
                    },
                    stop: async () => {
                        timeline.push("hoverfly:stop");
                    },
                };
            },
            setAndroidProxyFn: async ({ port, device }) => {
                timeline.push(`proxy:set:${port}:${device}`);
            },
            clearAndroidProxyFn: async (opts) => {
                timeline.push(`proxy:clear:${opts?.device}`);
            },
            runMaestroFn: async (flowPath, opts) => {
                timeline.push(`maestro:${flowPath}:${opts?.platform}:${opts?.device}:${opts?.junitOutput}`);
                maestroEnv = opts?.env;
                return { passed: true, exitCode: 0, stdout: "ok", stderr: "" };
            },
        });
        assert.equal(res.passed, true);
        assert.deepEqual(hoverflyPorts, { proxyPort: 8555, adminPort: 8899 });
        assert.deepEqual(maestroEnv, { SESSION_TOKEN: "live-tok" });
        assert.deepEqual(timeline, [
            "preflight:api",
            "hoverfly:start",
            `hoverfly:load:${simPath}`,
            "maestro:flows/checkout.yaml:android:emulator-5554:reports/junit.xml",
            "hoverfly:stop",
        ]);
    });
});
test("run() configures Android proxy AFTER preflight and clears it in finally", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: { mode: "ui", flowPath: "flows/login.yaml" },
            },
            hoverfly: { proxyPort: 8500, androidProxy: true },
        }, configPath);
        const timeline = [];
        await run("flows/checkout.yaml", { configPath, device: "emulator-5554", quiet: true }, {
            runPreflightFn: async () => {
                timeline.push("preflight:ui");
                return { mode: "ui", env: {} };
            },
            createHoverfly: (opts) => ({
                proxyPort: opts.proxyPort ?? 8500,
                start: async () => {
                    timeline.push("hoverfly:start");
                },
                loadSimulationFile: async () => { },
                stop: async () => {
                    timeline.push("hoverfly:stop");
                },
            }),
            setAndroidProxyFn: async ({ port, device }) => {
                timeline.push(`proxy:set:${port}:${device}`);
            },
            clearAndroidProxyFn: async (opts) => {
                timeline.push(`proxy:clear:${opts?.device}`);
            },
            runMaestroFn: async () => {
                timeline.push("maestro:test");
                return { passed: true, exitCode: 0, stdout: "ok", stderr: "" };
            },
        });
        assert.deepEqual(timeline, [
            "preflight:ui",
            "hoverfly:start",
            "proxy:set:8500:emulator-5554",
            "maestro:test",
            "proxy:clear:emulator-5554",
            "hoverfly:stop",
        ]);
    });
});
test("run() configures macOS proxy for --platform ios AFTER preflight and clears it in finally", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: { mode: "ui", flowPath: "flows/login.yaml" },
            },
            hoverfly: { proxyPort: 8500, iosProxy: true },
        }, configPath);
        const timeline = [];
        await run("flows/checkout.yaml", { configPath, platform: "ios", device: "SIMULATOR-UDID", quiet: true }, {
            runPreflightFn: async () => {
                timeline.push("preflight:ui");
                return { mode: "ui", env: {} };
            },
            createHoverfly: (opts) => ({
                proxyPort: opts.proxyPort ?? 8500,
                start: async () => {
                    timeline.push("hoverfly:start");
                },
                loadSimulationFile: async () => { },
                stop: async () => {
                    timeline.push("hoverfly:stop");
                },
            }),
            setMacProxyFn: async ({ port, networkService }) => {
                timeline.push(`proxy:set:${port}:${networkService ?? "Wi-Fi"}`);
            },
            clearMacProxyFn: async (opts) => {
                timeline.push(`proxy:clear:${opts?.networkService ?? "Wi-Fi"}`);
            },
            runMaestroFn: async () => {
                timeline.push("maestro:test");
                return { passed: true, exitCode: 0, stdout: "ok", stderr: "" };
            },
        });
        assert.deepEqual(timeline, [
            "preflight:ui",
            "hoverfly:start",
            "proxy:set:8500:Wi-Fi",
            "maestro:test",
            "proxy:clear:Wi-Fi",
            "hoverfly:stop",
        ]);
    });
});
test("run() restores the previous macOS proxy and warns when cleanup fails", async () => {
    const previous = { web: { host: "corp.proxy", port: "3128" } };
    let restored;
    await withTempDir(async (dir) => {
        const reportJsonPath = join(dir, "report.json");
        await run("flows/checkout.yaml", { platform: "ios", iosProxy: true, reportJsonPath, quiet: true }, {
            createHoverfly: () => ({
                proxyPort: 8500,
                start: async () => { },
                loadSimulationFile: async () => { },
                stop: async () => { },
            }),
            setMacProxyFn: async () => previous,
            clearMacProxyFn: async (opts) => {
                restored = opts?.previous;
                throw new Error("not authorized");
            },
            runMaestroFn: async () => ({ passed: true, exitCode: 0, stdout: "", stderr: "" }),
        });
        assert.deepEqual(restored, previous);
        assert.match(readFileSync(reportJsonPath, "utf-8"), /proxy-clear --platform ios.*not authorized/);
    });
});
test("run() redacts the session token from JUnit, debug files and truncated output", async () => {
    await withTempDir(async (dir) => {
        const token = "tok&en-SESSION-1234567890";
        const configPath = join(dir, "config.json");
        writeConfig({ preflight: { login: { mode: "api", endpoint: "https://a.example", tokenPath: "t" } } }, configPath);
        const junitOutput = join(dir, "junit.xml");
        const debugOutput = join(dir, "debug");
        const reportJsonPath = join(dir, "report.json");
        await run("flows/checkout.yaml", { configPath, skipHoverfly: true, junitOutput, debugOutput, reportJsonPath, quiet: true }, {
            runPreflightFn: async () => ({ mode: "api", token, env: { PREFLIGHT_TOKEN: token } }),
            runMaestroFn: async () => {
                mkdirSync(join(debugOutput, ".maestro"), { recursive: true });
                writeFileSync(join(debugOutput, ".maestro", "maestro.log"), `env ${token}`);
                writeFileSync(junitOutput, '<testsuites><testsuite><testcase name="a"><failure>tok&amp;en-SESSION-1234567890</failure></testcase></testsuite></testsuites>');
                // The token straddles the start of the 6000-char tail kept in the report.
                return { passed: false, exitCode: 1, stdout: token + "x".repeat(5925), stderr: "" };
            },
        });
        for (const file of [junitOutput, join(debugOutput, ".maestro", "maestro.log"), reportJsonPath]) {
            assert.doesNotMatch(readFileSync(file, "utf-8"), /SESSION|1234567890/, file);
        }
    });
});
test("load-e2e-env.sh values are redacted from Maestro's debug files, except short flags", async () => {
    await withTempDir(async (dir) => {
        const script = fileURLToPath(new URL("../scripts/load-e2e-env.sh", import.meta.url));
        const { stdout } = spawnSync("bash", ["-c", `source "${script}" >/dev/null; "${process.execPath}" -p 'JSON.stringify(process.env)'`], {
            encoding: "utf-8",
            env: { ...process.env, E2E_ENV: "MAESTRO_PASSWORD=hunter2-secret\nMAESTRO_RETRY=1\n" },
        });
        const debugOutput = join(dir, "debug");
        const commands = join(debugOutput, "commands.json");
        await run("flow.yaml", { skipHoverfly: true, skipPreflight: true, debugOutput, quiet: true }, {
            env: JSON.parse(stdout),
            runMaestroFn: async () => {
                mkdirSync(debugOutput);
                writeFileSync(commands, '{"MAESTRO_PASSWORD":"hunter2-secret","MAESTRO_RETRY":"1"}');
                // Linux timestamps files with a clock that lags Date.now() by a few milliseconds.
                const lagging = new Date(Date.now() - 100);
                utimesSync(commands, lagging, lagging);
                return { passed: true, exitCode: 0, stdout: "", stderr: "" };
            },
        });
        assert.equal(readFileSync(commands, "utf-8"), '{"MAESTRO_PASSWORD":"[REDACTED]","MAESTRO_RETRY":"1"}');
    });
});
test("run() does not configure macOS proxy for --platform android even if iosProxy is set", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({ hoverfly: { proxyPort: 8500, iosProxy: true } }, configPath);
        let macProxyCalled = false;
        await run("flows/checkout.yaml", { configPath, platform: "android", quiet: true }, {
            createHoverfly: (opts) => ({
                proxyPort: opts.proxyPort ?? 8500,
                start: async () => { },
                loadSimulationFile: async () => { },
                stop: async () => { },
            }),
            setMacProxyFn: async () => {
                macProxyCalled = true;
            },
            runMaestroFn: async () => ({ passed: true, exitCode: 0, stdout: "ok", stderr: "" }),
        });
        assert.equal(macProxyCalled, false);
    });
});
test("run() always stops Hoverfly even if Maestro fails or throws", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({}, configPath);
        let stopped = false;
        await assert.rejects(() => run("flows/fail.yaml", { configPath }, {
            createHoverfly: () => ({
                proxyPort: 8500,
                start: async () => { },
                loadSimulationFile: async () => { },
                stop: async () => {
                    stopped = true;
                },
            }),
            runMaestroFn: async () => {
                throw new Error("maestro crashed");
            },
        }), /maestro crashed/);
        assert.equal(stopped, true);
    });
});
test("SIGTERM stops Maestro and exits 143 with an error report instead of a result", async () => {
    await withTempDir(async (dir) => {
        const maestro = join(dir, "maestro");
        writeFileSync(maestro, "#!/bin/sh\ntouch started\nexec sleep 30\n", { mode: 0o755 });
        const reportPath = join(dir, "report.json");
        const cli = spawn(process.execPath, [
            fileURLToPath(new URL("./cli.js", import.meta.url)),
            ...["run", "flow.yaml", "--no-hoverfly", "--triage-on-failure"],
            ...["--debug-output", join(dir, "debug"), "--report-json", reportPath],
        ], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
        let stderr = "";
        cli.stderr.on("data", (chunk) => (stderr += chunk.toString()));
        while (!existsSync(join(dir, "started")))
            await sleep(20);
        cli.kill("SIGTERM");
        const [code] = await once(cli, "close");
        assert.equal(code, 143);
        assert.equal(stderr, "Error: Interrupted by SIGTERM\n");
        const report = executionReportSchema.parse(JSON.parse(readFileSync(reportPath, "utf-8")));
        assert.equal(report.status, "error");
        assert.equal(report.error, "Interrupted by SIGTERM");
        assert.equal(report.aiTriage, undefined);
    });
});
test("run() respects skipHoverfly and skipPreflight options", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    tokenPath: "token",
                },
            },
        }, configPath);
        let hoverflyCreated = false;
        let preflightCalled = false;
        const res = await run("flows/smoke.yaml", { configPath, skipHoverfly: true, skipPreflight: true, quiet: true }, {
            createHoverfly: () => {
                hoverflyCreated = true;
                return {
                    proxyPort: 8500,
                    start: async () => { },
                    loadSimulationFile: async () => { },
                    stop: async () => { },
                };
            },
            runPreflightFn: async () => {
                preflightCalled = true;
                return { mode: "api", env: {} };
            },
            runMaestroFn: async () => ({
                passed: false,
                exitCode: 1,
                stdout: "",
                stderr: "failed",
            }),
        });
        assert.equal(res.passed, false);
        assert.equal(hoverflyCreated, false);
        assert.equal(preflightCalled, false);
    });
});
function createStubProvider(name = "anthropic", model = "claude-sonnet-4-20250514") {
    return {
        name,
        model,
        complete: async () => {
            throw new Error("Stub provider complete() should not be called in CLI unit tests");
        },
    };
}
test("generateCommand() flows config.ai and preflight.login.envVar through when overrides are omitted", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    tokenPath: "data.token",
                    envVar: "AUTH_SESSION_TOKEN",
                },
            },
            ai: {
                provider: "openai",
                model: "gpt-4o-mini",
                apiKeyEnv: "CUSTOM_OPENAI_KEY",
            },
        }, configPath);
        let capturedProviderOpts;
        let capturedGenerateOpts;
        let capturedProvider;
        const expectedResult = {
            yaml: "appId: com.example.app\n---\n- launchApp\n",
            attempts: 1,
            model: "gpt-4o-mini",
            provider: "openai",
            outputPath: "flows/generated.yaml",
        };
        const result = await generateCommand({
            appId: "com.example.app",
            story: "User logs in and sees dashboard",
            screenshotPath: "screen.png",
            hierarchyPath: "tree.xml",
            exampleFlowPath: "flows/example.yaml",
            outputPath: "flows/generated.yaml",
            maxAttempts: 3,
            configPath,
            quiet: true,
        }, {
            createProvider: (opts) => {
                capturedProviderOpts = opts;
                return createStubProvider(opts?.provider ?? "openai", opts?.model ?? "gpt-4o-mini");
            },
            generateFn: async (opts, provider) => {
                capturedGenerateOpts = opts;
                capturedProvider = provider;
                return expectedResult;
            },
        });
        assert.deepEqual(capturedProviderOpts, {
            provider: "openai",
            model: "gpt-4o-mini",
            apiKeyEnv: "CUSTOM_OPENAI_KEY",
            baseUrl: undefined,
        });
        assert.deepEqual(capturedGenerateOpts, {
            appId: "com.example.app",
            story: "User logs in and sees dashboard",
            screenshotPath: "screen.png",
            hierarchyPath: "tree.xml",
            exampleFlowPath: "flows/example.yaml",
            preflightEnvVar: "AUTH_SESSION_TOKEN",
            outputPath: "flows/generated.yaml",
            maxAttempts: 3,
        });
        assert.equal(capturedProvider?.name, "openai");
        assert.equal(capturedProvider?.model, "gpt-4o-mini");
        assert.deepEqual(result, expectedResult);
    });
});
test("generateCommand() lets CLI overrides take precedence over config", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    tokenPath: "token",
                    envVar: "CONFIG_TOKEN",
                },
            },
            ai: {
                provider: "openai",
                model: "gpt-4o",
                apiKeyEnv: "CONFIG_KEY",
            },
        }, configPath);
        let capturedProviderOpts;
        let capturedGenerateOpts;
        await generateCommand({
            appId: "com.example.app",
            story: "Checkout flow",
            preflightEnvVar: "CLI_TOKEN",
            provider: "anthropic",
            model: "claude-sonnet-4-20250514",
            apiKeyEnv: "CLI_KEY",
            baseUrl: "https://cli.example.com",
            configPath,
            quiet: true,
        }, {
            createProvider: (opts) => {
                capturedProviderOpts = opts;
                return createStubProvider("anthropic", opts?.model);
            },
            generateFn: async (opts) => {
                capturedGenerateOpts = opts;
                return {
                    yaml: "appId: com.example.app\n---\n- launchApp",
                    attempts: 1,
                    model: "claude-sonnet-4-20250514",
                    provider: "anthropic",
                };
            },
        });
        assert.deepEqual(capturedProviderOpts, {
            provider: "anthropic",
            model: "claude-sonnet-4-20250514",
            apiKeyEnv: "CLI_KEY",
            baseUrl: "https://cli.example.com",
        });
        assert.equal(capturedGenerateOpts?.preflightEnvVar, "CLI_TOKEN");
    });
});
test("generateCommand() rejects an invalid provider override", async () => {
    let providerCalled = false;
    let generateCalled = false;
    await assert.rejects(() => generateCommand({
        appId: "com.example.app",
        story: "Checkout",
        provider: "gemini",
        quiet: true,
    }, {
        createProvider: () => {
            providerCalled = true;
            return createStubProvider();
        },
        generateFn: async () => {
            generateCalled = true;
            return {
                yaml: "appId: com.example.app\n---\n- launchApp",
                attempts: 1,
                model: "m",
                provider: "anthropic",
            };
        },
    }), /Invalid AI provider "gemini", expected "anthropic" or "openai"/);
    assert.equal(providerCalled, false);
    assert.equal(generateCalled, false);
});
test("triageCommand() merges config.ai, applies CLI overrides, and propagates result", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            ai: {
                provider: "anthropic",
                model: "claude-sonnet-4-20250514",
                apiKeyEnv: "CONFIG_ANTHROPIC_KEY",
            },
        }, configPath);
        let capturedProviderOpts;
        let capturedTriageOpts;
        let capturedProvider;
        const expectedResult = {
            report: {
                classification: "broken_selector",
                confidence: "high",
                summary: "Submit button testTag changed",
                rootCause: "testTag renamed from submit_btn to checkout_submit",
                failedStep: "tapOn: submit_btn",
            },
            markdown: "## AI Failure Triage Report\n",
            model: "gpt-4o",
            provider: "openai",
            artifactsCollected: {
                images: ["after.png"],
                textFiles: ["junit.xml"],
            },
            outputPath: "reports/triage.md",
            jsonOutputPath: "reports/triage.json",
        };
        const result = await triageCommand({
            flowPath: "flows/checkout.yaml",
            debugDir: "debug/",
            beforeScreenshotPath: "before.png",
            afterScreenshotPath: "after.png",
            beforeHierarchyPath: "before.xml",
            afterHierarchyPath: "after.xml",
            junitPath: "junit.xml",
            outputPath: "reports/triage.md",
            jsonOutputPath: "reports/triage.json",
            configPath,
            provider: "openai",
            model: "gpt-4o",
            quiet: true,
        }, {
            createProvider: (opts) => {
                capturedProviderOpts = opts;
                return createStubProvider(opts?.provider ?? "openai", opts?.model ?? "gpt-4o");
            },
            triageFn: async (opts, provider) => {
                capturedTriageOpts = opts;
                capturedProvider = provider;
                return expectedResult;
            },
        });
        assert.deepEqual(capturedProviderOpts, {
            provider: "openai",
            model: "gpt-4o",
            apiKeyEnv: "CONFIG_ANTHROPIC_KEY",
            baseUrl: undefined,
        });
        assert.deepEqual(capturedTriageOpts, {
            flowPath: "flows/checkout.yaml",
            debugDir: "debug/",
            beforeScreenshotPath: "before.png",
            afterScreenshotPath: "after.png",
            beforeHierarchyPath: "before.xml",
            afterHierarchyPath: "after.xml",
            junitPath: "junit.xml",
            outputPath: "reports/triage.md",
            jsonOutputPath: "reports/triage.json",
        });
        assert.equal(capturedProvider?.name, "openai");
        assert.equal(capturedProvider?.model, "gpt-4o");
        assert.deepEqual(result, expectedResult);
    });
});
test("triageCommand() rejects an invalid provider override", async () => {
    await assert.rejects(() => triageCommand({
        flowPath: "flows/checkout.yaml",
        provider: "bad-provider",
        quiet: true,
    }), /Invalid AI provider "bad-provider", expected "anthropic" or "openai"/);
});
test("CLI generate rejects invalid --max-attempts values", async () => {
    for (const invalidValue of ["0", "-2", "1.5", "abc"]) {
        const program = buildProgram();
        program.exitOverride();
        await assert.rejects(() => program.parseAsync([
            "generate",
            "--app-id",
            "com.example.app",
            "--story",
            "Login",
            "--max-attempts",
            invalidValue,
        ], { from: "user" }), /Invalid --max-attempts/);
    }
});
test("triageCommand() automatically passes resolved preflight secrets to secretsToRedact", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    body: { password: "${QA_SECRET_PASS}" },
                    tokenPath: "token",
                    envVar: "AUTH_TOKEN",
                },
            },
        }, configPath);
        let capturedSecrets;
        await triageCommand({
            flowPath: "flows/checkout.yaml",
            configPath,
            secretsToRedact: ["extra-secret"],
            quiet: true,
        }, {
            env: { QA_SECRET_PASS: "p@ssword123", AUTH_TOKEN: "live-tok-999" },
            createProvider: () => ({
                name: "anthropic",
                model: "claude-sonnet-4-20250514",
                complete: async () => ({ text: "{}", model: "claude-sonnet-4-20250514" }),
            }),
            triageFn: async (opts) => {
                capturedSecrets = opts.secretsToRedact;
                return {
                    report: {
                        classification: "unknown",
                        confidence: "low",
                        summary: "s",
                        rootCause: "r",
                    },
                    markdown: "# report\n",
                    model: "claude-sonnet-4-20250514",
                    provider: "anthropic",
                    artifactsCollected: { images: [], textFiles: [] },
                };
            },
        });
        assert.ok(capturedSecrets);
        assert.ok(capturedSecrets.includes("p@ssword123"));
        assert.ok(capturedSecrets.includes("live-tok-999"));
        assert.ok(capturedSecrets.includes("extra-secret"));
    });
});
test("run() writes Markdown, JSON, and $GITHUB_STEP_SUMMARY reports on PASS with JUnit parsed and secrets redacted", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const junitPath = join(dir, "reports", "junit.xml");
        const reportPath = join(dir, "reports", "e2e-report.md");
        const reportJsonPath = join(dir, "reports", "e2e-report.json");
        const stepSummaryPath = join(dir, "step-summary.md");
        writeFileSync(stepSummaryPath, "# Existing Step Summary\n", "utf-8");
        const apiPassword = "PassSecret/+=42";
        const sessionToken = "tok_live_secret_987";
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    body: { password: "${QA_PASS}" },
                    tokenPath: "data.token",
                    envVar: "AUTH_TOKEN",
                },
            },
            ai: {
                provider: "anthropic",
                model: "claude-sonnet-4-20250514",
            },
        }, configPath);
        let triageCalled = false;
        const res = await run("flows/login.yaml", {
            configPath,
            platform: "ios",
            device: "iPhone-16",
            junitOutput: junitPath,
            reportPath,
            reportJsonPath,
            stepSummaryPath,
            triageOnFailure: true,
            quiet: true,
        }, {
            env: { QA_PASS: apiPassword },
            preflightDeps: {
                env: { QA_PASS: apiPassword },
                fetchImpl: async () => new Response(JSON.stringify({ data: { token: sessionToken } }), {
                    status: 200,
                }),
            },
            createHoverfly: () => ({
                proxyPort: 8500,
                start: async () => { },
                loadSimulationFile: async () => { },
                stop: async () => { },
            }),
            runMaestroFn: async () => {
                mkdirSync(join(dir, "reports"), { recursive: true });
                writeFileSync(junitPath, `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="LoginSuite" tests="1" failures="0" skipped="0" time="1.5">
  <testcase name="login_ok" classname="com.app.Auth" time="1.5"/>
</testsuite>`, "utf-8");
                return {
                    passed: true,
                    exitCode: 0,
                    stdout: `Authenticated with ${sessionToken} and ${apiPassword}\nPASS`,
                    stderr: "",
                };
            },
            triageFn: async () => {
                triageCalled = true;
                throw new Error("Should not triage on passing run");
            },
        });
        assert.equal(res.passed, true);
        assert.equal(triageCalled, false);
        assert.ok(res.report);
        assert.equal(res.report.status, "passed");
        assert.equal(res.report.preflight.status, "passed");
        assert.equal(res.report.preflight.mode, "api");
        assert.equal(res.report.junit?.passed, 1);
        assert.equal(res.report.junit?.total, 1);
        assert.equal(res.report.aiTriage, undefined);
        const md = readFileSync(reportPath, "utf-8");
        const jsonRaw = readFileSync(reportJsonPath, "utf-8");
        const summaryRaw = readFileSync(stepSummaryPath, "utf-8");
        assert.match(md, /## Mobile E2E Execution Report — PASS/);
        assert.match(md, /\| JUnit \| 1 passed, 0 failed, 0 skipped/);
        assert.match(summaryRaw, /# Existing Step Summary/);
        assert.match(summaryRaw, /## Mobile E2E Execution Report — PASS/);
        const parsedJson = executionReportSchema.parse(JSON.parse(jsonRaw));
        assert.equal(parsedJson.status, "passed");
        assert.equal(parsedJson.maestro?.stdoutExcerpt?.includes(sessionToken), false);
        assert.equal(parsedJson.maestro?.stdoutExcerpt?.includes(apiPassword), false);
        assert.ok(parsedJson.maestro?.stdoutExcerpt?.includes("[REDACTED]"));
        assert.equal(md.includes(sessionToken), false);
        assert.equal(md.includes(apiPassword), false);
        assert.equal(jsonRaw.includes(sessionToken), false);
        assert.equal(jsonRaw.includes(apiPassword), false);
    });
});
test("run() on FAIL enforces timeline (preflight -> hoverfly:start -> maestro:fail -> device:logs -> hoverfly:stop -> ai:triage) and embeds redacted root cause", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const debugOutput = join(dir, "reports", "android-debug");
        const olderRunLog = join(debugOutput, "older-run.log");
        mkdirSync(debugOutput, { recursive: true });
        writeFileSync(olderRunLog, "from an earlier run");
        utimesSync(olderRunLog, 1_700_000_000, 1_700_000_000);
        const junitPath = join(dir, "reports", "junit.xml");
        const reportPath = join(dir, "reports", "android-e2e-report.md");
        const reportJsonPath = join(dir, "reports", "android-e2e-report.json");
        const apiSecret = "SuperSecretPwd!";
        const liveToken = "BearerLiveTokenXYZ";
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    body: { password: "${QA_PASS}" },
                    tokenPath: "token",
                    envVar: "AUTH_TOKEN",
                },
            },
            hoverfly: {
                proxyPort: 8500,
                androidProxy: true,
            },
            ai: {
                provider: "openai",
                model: "gpt-4o",
            },
        }, configPath);
        const timeline = [];
        let capturedTriageOpts;
        let capturedProviderOpts;
        const res = await run("flows/checkout.yaml", {
            configPath,
            platform: "android",
            device: "emulator-5554",
            junitOutput: junitPath,
            debugOutput,
            reportPath,
            reportJsonPath,
            captureDeviceLogs: true,
            triageOnFailure: true,
            aiProvider: "anthropic",
            aiModel: "claude-sonnet-4-20250514",
            quiet: true,
        }, {
            env: { QA_PASS: apiSecret },
            runPreflightFn: async () => {
                timeline.push("preflight");
                return {
                    mode: "api",
                    token: liveToken,
                    env: { AUTH_TOKEN: liveToken },
                };
            },
            createHoverfly: () => ({
                proxyPort: 8500,
                start: async () => {
                    timeline.push("hoverfly:start");
                },
                loadSimulationFile: async () => { },
                stop: async () => {
                    timeline.push("hoverfly:stop");
                },
            }),
            setAndroidProxyFn: async () => {
                timeline.push("proxy:set");
            },
            clearAndroidProxyFn: async () => {
                timeline.push("proxy:clear");
            },
            runMaestroFn: async () => {
                timeline.push("maestro:fail");
                mkdirSync(debugOutput, { recursive: true });
                writeFileSync(join(debugOutput, "after.png"), "png-bytes", "utf-8");
                mkdirSync(join(dir, "reports"), { recursive: true });
                writeFileSync(junitPath, `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="CheckoutSuite" tests="1" failures="1" time="2.4">
  <testcase name="tap_pay" classname="com.app.CheckoutTest" time="2.4">
    <failure message="Element missing: pay_btn" type="AssertionError">at CheckoutFlow.yaml:14
  token=${liveToken}</failure>
  </testcase>
</testsuite>`, "utf-8");
                return {
                    passed: false,
                    exitCode: 1,
                    stdout: `Running checkout with ${apiSecret}`,
                    stderr: `Element pay_btn not found for ${liveToken}`,
                };
            },
            captureDeviceLogsFn: async ({ platform, device, outputPath }) => {
                timeline.push("device:logs");
                assert.equal(platform, "android");
                assert.equal(device, "emulator-5554");
                mkdirSync(debugOutput, { recursive: true });
                writeFileSync(outputPath, "E/AndroidRuntime: NullPointerException\n", "utf-8");
                return {
                    platform,
                    outputPath,
                    lineCount: 1,
                    byteLength: 40,
                    truncated: false,
                };
            },
            createProvider: (opts) => {
                capturedProviderOpts = opts;
                return createStubProvider(opts?.provider ?? "anthropic", opts?.model);
            },
            triageFn: async (opts) => {
                timeline.push("ai:triage");
                capturedTriageOpts = opts;
                return {
                    report: {
                        classification: "broken_selector",
                        confidence: "high",
                        summary: "Checkout pay button selector changed.",
                        rootCause: `Button testTag renamed from pay_btn to confirm_pay (saw ${liveToken}).`,
                        failedStep: "tapOn: pay_btn",
                        selectorFix: {
                            oldSelector: "pay_btn",
                            suggestedSelector: "confirm_pay",
                            reason: "Updated Compose testTag in UI hierarchy.",
                            patchedFlowYaml: "appId: com.app\n---\n- tapOn: confirm_pay\n",
                        },
                        recommendedActions: ["Update tapOn selector in PR for human review."],
                    },
                    markdown: "## AI Triage\n",
                    model: "claude-sonnet-4-20250514",
                    provider: "anthropic",
                    artifactsCollected: { images: [], textFiles: [] },
                };
            },
        });
        assert.equal(res.passed, false);
        assert.deepEqual(timeline, [
            "preflight",
            "hoverfly:start",
            "proxy:set",
            "maestro:fail",
            "device:logs",
            "proxy:clear",
            "hoverfly:stop",
            "ai:triage",
        ]);
        assert.equal(capturedProviderOpts?.provider, "anthropic");
        assert.equal(capturedProviderOpts?.model, "claude-sonnet-4-20250514");
        assert.equal(capturedTriageOpts?.debugDir, debugOutput);
        assert.ok(capturedTriageOpts.debugSinceMs > 1_700_000_000_000);
        assert.equal(capturedTriageOpts?.junitPath, junitPath);
        assert.ok(capturedTriageOpts?.secretsToRedact?.includes(apiSecret));
        assert.ok(capturedTriageOpts?.secretsToRedact?.includes(liveToken));
        const expectedDeviceLog = join(debugOutput, "device.log");
        assert.equal(res.report?.artifacts.deviceLogPath, expectedDeviceLog);
        assert.ok(res.report?.artifacts.textLogs.includes(expectedDeviceLog));
        assert.ok(!res.report?.artifacts.textLogs.includes(olderRunLog));
        assert.ok(res.report?.artifacts.screenshots.includes(join(debugOutput, "after.png")));
        const md = readFileSync(reportPath, "utf-8");
        const jsonRaw = readFileSync(reportJsonPath, "utf-8");
        const parsedJson = executionReportSchema.parse(JSON.parse(jsonRaw));
        assert.equal(parsedJson.status, "failed");
        assert.equal(parsedJson.aiTriage?.status, "completed");
        assert.match(parsedJson.aiTriage?.report?.rootCause ?? "", /Button testTag renamed from pay_btn to confirm_pay/);
        assert.match(parsedJson.junit?.cases[0]?.stacktrace ?? "", /at CheckoutFlow\.yaml:14/);
        assert.match(md, /## Mobile E2E Execution Report — FAIL/);
        assert.match(md, /### Failures & Stacktraces/);
        assert.match(md, /at CheckoutFlow\.yaml:14/);
        assert.match(md, /### AI Root-Cause Analysis & Learning/);
        assert.match(md, /Button testTag renamed from pay_btn to confirm_pay/);
        assert.match(md, /confirm_pay/);
        assert.equal(md.includes(apiSecret), false);
        assert.equal(md.includes(liveToken), false);
        assert.equal(jsonRaw.includes(apiSecret), false);
        assert.equal(jsonRaw.includes(liveToken), false);
    });
});
test("run() handles AI triage failure gracefully without masking Maestro failure", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const reportPath = join(dir, "report.md");
        const reportJsonPath = join(dir, "report.json");
        writeConfig({}, configPath);
        const res = await run("flows/fail.yaml", {
            configPath,
            reportPath,
            reportJsonPath,
            captureDeviceLogs: true,
            triageOnFailure: true,
            skipHoverfly: true,
            skipPreflight: true,
            quiet: true,
        }, {
            runMaestroFn: async () => ({
                passed: false,
                exitCode: 1,
                stdout: "",
                stderr: "Assertion failed",
            }),
            createProvider: () => createStubProvider("anthropic", "claude-sonnet-4-20250514"),
            triageFn: async () => {
                throw new Error("LLM rate limit 429");
            },
        });
        assert.equal(res.passed, false);
        assert.equal(res.report?.status, "failed");
        assert.equal(res.report?.aiTriage?.status, "failed");
        assert.equal(res.report?.aiTriage?.error, "LLM rate limit 429");
        assert.ok(res.report?.warnings?.some((w) => w.includes("LLM rate limit 429")));
        assert.ok(res.report?.warnings?.some((w) => w.includes("--platform android|ios is required for --capture-device-logs")));
        const md = readFileSync(reportPath, "utf-8");
        const jsonRaw = readFileSync(reportJsonPath, "utf-8");
        assert.match(md, /AI triage did not complete: LLM rate limit 429/);
        assert.equal(executionReportSchema.parse(JSON.parse(jsonRaw)).aiTriage?.status, "failed");
    });
});
test("run() writes an error execution report when preflight throws before rethrowing", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const reportPath = join(dir, "error-report.md");
        const reportJsonPath = join(dir, "error-report.json");
        const secretPass = "PreflightSecret99";
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://auth.example.com/login",
                    body: { password: "${QA_PASS}" },
                    tokenPath: "token",
                },
            },
        }, configPath);
        let hoverflyStarted = false;
        await assert.rejects(() => run("flows/checkout.yaml", {
            configPath,
            platform: "android",
            reportPath,
            reportJsonPath,
            quiet: true,
        }, {
            env: { QA_PASS: secretPass },
            runPreflightFn: async () => {
                throw new Error(`Invalid credentials using ${secretPass}`);
            },
            createHoverfly: () => ({
                proxyPort: 8500,
                start: async () => {
                    hoverflyStarted = true;
                },
                loadSimulationFile: async () => { },
                stop: async () => { },
            }),
        }), /Invalid credentials/);
        assert.equal(hoverflyStarted, false);
        const md = readFileSync(reportPath, "utf-8");
        const jsonRaw = readFileSync(reportJsonPath, "utf-8");
        const parsed = executionReportSchema.parse(JSON.parse(jsonRaw));
        assert.equal(parsed.status, "error");
        assert.equal(parsed.preflight.status, "failed");
        assert.equal(parsed.preflight.mode, "api");
        assert.ok(parsed.preflight.error?.includes("[REDACTED]"));
        assert.ok(parsed.error?.includes("[REDACTED]"));
        assert.equal(md.includes(secretPass), false);
        assert.equal(jsonRaw.includes(secretPass), false);
        assert.match(md, /## Mobile E2E Execution Report — ERROR/);
    });
});
test("run() passes merged secrets into captureDeviceLogs and redacts rethrown orchestrationError messages", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        const debugOutput = join(dir, "debug");
        const reportJsonPath = join(dir, "report.json");
        const apiPass = "MergePassSecret1!";
        const preflightOnlySecret = "PreflightEnvSecret2!";
        const aiKey = "sk-ant-secret-ai-key-99";
        const liveToken = "live_jwt_secret_token";
        writeConfig({
            preflight: {
                login: {
                    mode: "api",
                    endpoint: "https://${API_HOST}/login",
                    body: { password: "${QA_PASS}" },
                    tokenPath: "token",
                    envVar: "AUTH_TOKEN",
                    inject: {
                        method: "deeplink",
                        platform: "android",
                        urlTemplate: "myapp://auth?code=${DEEPLINK_CODE}&token=${token}",
                    },
                },
            },
            ai: {
                provider: "anthropic",
                apiKeyEnv: "CUSTOM_AI_KEY",
            },
        }, configPath);
        // Part 1: Verify device.log redacts liveToken, deeplink placeholder secret, and AI key.
        const res = await run("flows/fail.yaml", {
            configPath,
            platform: "android",
            device: "emulator-5554",
            debugOutput,
            reportJsonPath,
            captureDeviceLogs: true,
            skipHoverfly: true,
            quiet: true,
        }, {
            env: { QA_PASS: apiPass, CUSTOM_AI_KEY: aiKey },
            preflightDeps: {
                env: {
                    API_HOST: "auth.internal",
                    QA_PASS: "stale-pass",
                    DEEPLINK_CODE: preflightOnlySecret,
                },
            },
            runPreflightFn: async () => ({
                mode: "api",
                token: liveToken,
                env: { AUTH_TOKEN: liveToken },
            }),
            runMaestroFn: async () => ({
                passed: false,
                exitCode: 1,
                stdout: "",
                stderr: "failed",
            }),
            captureDeviceLogsFn: (opts) => captureDeviceLogs({
                ...opts,
                exec: async () => ({
                    exitCode: 0,
                    stdout: `logcat token=${liveToken} dl=${preflightOnlySecret} pass=${apiPass} ai=${aiKey}\n`,
                    stderr: "",
                }),
            }),
        });
        const deviceLogPath = join(debugOutput, "device.log");
        assert.equal(res.report?.artifacts.deviceLogPath, deviceLogPath);
        const writtenLog = readFileSync(deviceLogPath, "utf-8");
        assert.equal(writtenLog.includes(liveToken), false);
        assert.equal(writtenLog.includes(preflightOnlySecret), false);
        assert.equal(writtenLog.includes(apiPass), false);
        assert.equal(writtenLog.includes(aiKey), false);
        assert.equal(writtenLog, "logcat token=[REDACTED] dl=[REDACTED] pass=[REDACTED] ai=[REDACTED]\n");
        // Part 2: Verify rethrown orchestrationError redacts secrets from error.message.
        await assert.rejects(() => run("flows/boom.yaml", {
            configPath,
            skipHoverfly: true,
            quiet: true,
        }, {
            env: { QA_PASS: apiPass, CUSTOM_AI_KEY: aiKey },
            preflightDeps: {
                env: { DEEPLINK_CODE: preflightOnlySecret },
            },
            runPreflightFn: async () => {
                throw new Error(`Preflight boom pass=${apiPass} dl=${preflightOnlySecret} ai=${aiKey}`);
            },
        }), (err) => {
            assert.equal(err.message.includes(apiPass), false);
            assert.equal(err.message.includes(preflightOnlySecret), false);
            assert.equal(err.message.includes(aiKey), false);
            assert.equal(err.message, "Preflight boom pass=[REDACTED] dl=[REDACTED] ai=[REDACTED]");
            return true;
        });
    });
});
test("run() does not mask orchestrationError when writeExecutionReport fails", async () => {
    await withTempDir(async (dir) => {
        const configPath = join(dir, "config.json");
        writeConfig({}, configPath);
        // Regular file used as parent directory forces mkdirSync/writeFileSync to fail cleanly across OSes.
        const blockerFile = join(dir, "not-a-directory");
        writeFileSync(blockerFile, "blocker", "utf-8");
        const invalidReportPath = join(blockerFile, "report.md");
        await assert.rejects(() => run("flows/crash.yaml", {
            configPath,
            reportPath: invalidReportPath,
            skipHoverfly: true,
            skipPreflight: true,
            quiet: true,
        }, {
            runMaestroFn: async () => {
                throw new Error("Original orchestration failure");
            },
        }), /Original orchestration failure/);
    });
});
test("run() writes an error execution report when --config points to a missing file", async () => {
    await withTempDir(async (dir) => {
        const missingConfig = join(dir, "does-not-exist.json");
        const reportPath = join(dir, "error-report.md");
        const reportJsonPath = join(dir, "error-report.json");
        await assert.rejects(() => run("flows/smoke.yaml", {
            configPath: missingConfig,
            reportPath,
            reportJsonPath,
            quiet: true,
        }), /Failed to read config file/);
        const md = readFileSync(reportPath, "utf-8");
        const parsed = executionReportSchema.parse(JSON.parse(readFileSync(reportJsonPath, "utf-8")));
        assert.equal(parsed.status, "error");
        assert.match(parsed.error ?? "", /Failed to read config file/);
        assert.match(md, /## Mobile E2E Execution Report — ERROR/);
        assert.match(md, /Failed to read config file/);
    });
});
test("collectConfiguredSecrets redacts inject.urlTemplate placeholders and AI API keys", () => {
    const config = {
        preflight: {
            login: {
                mode: "api",
                endpoint: "https://auth.example.com/login",
                tokenPath: "token",
                envVar: "AUTH_TOKEN",
                inject: {
                    method: "deeplink",
                    platform: "ios",
                    urlTemplate: "${APP_SCHEME}://cb?key=${DEEPLINK_KEY}&token=${token}",
                },
            },
        },
        ai: {
            provider: "anthropic",
            apiKeyEnv: "TEAM_ANTHROPIC_KEY",
        },
    };
    const secrets = collectConfiguredSecrets(config, {
        AUTH_TOKEN: "tok-1",
        APP_SCHEME: "mysecretapp",
        DEEPLINK_KEY: "dl-secret-2",
        TEAM_ANTHROPIC_KEY: "sk-team-3",
        ANTHROPIC_API_KEY: "sk-anth-4",
        OPENAI_API_KEY: "sk-openai-5",
        CLI_OVERRIDE_KEY: "sk-cli-6",
    }, ["CLI_OVERRIDE_KEY", config.ai?.apiKeyEnv, "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    assert.ok(secrets.includes("tok-1"));
    assert.ok(secrets.includes("mysecretapp"));
    assert.ok(secrets.includes("dl-secret-2"));
    assert.ok(secrets.includes("sk-team-3"));
    assert.ok(secrets.includes("sk-anth-4"));
    assert.ok(secrets.includes("sk-openai-5"));
    assert.ok(secrets.includes("sk-cli-6"));
});
test("doctorCommand() forwards options to runDoctor and CLI rejects invalid --platform", async () => {
    let receivedOpts;
    const report = await doctorCommand({
        platform: "ios",
        configPath: "examples/mobile-test-automator.config.json",
        checkAi: true,
        skipHoverfly: true,
        quiet: true,
    }, {
        runDoctorFn: async (opts) => {
            receivedOpts = opts;
            return {
                ok: true,
                platform: "ios",
                checks: [],
                summary: { pass: 1, warn: 0, fail: 0 },
            };
        },
    });
    assert.equal(report.ok, true);
    assert.equal(receivedOpts?.platform, "ios");
    assert.equal(receivedOpts?.checkAi, true);
    assert.equal(receivedOpts?.skipHoverfly, true);
    const program = buildProgram();
    await assert.rejects(() => program.parseAsync(["doctor", "--platform", "windows"], { from: "user" }), /Invalid platform "windows"/);
});
test("repository examples/ files stay valid against configSchema and Maestro YAML validator", () => {
    const cfg = loadConfig("examples/mobile-test-automator.config.json");
    assert.equal(cfg.preflight?.login.mode, "api");
    assert.equal(cfg.hoverfly?.simulationPath, "./examples/hoverfly-simulation.json");
    const sim = JSON.parse(readFileSync("examples/hoverfly-simulation.json", "utf-8"));
    assert.equal(sim.meta?.schemaVersion, "v5");
    assert.ok(Array.isArray(sim.data?.pairs) && sim.data.pairs.length >= 1);
    const flowYaml = readFileSync("examples/smoke-flow.yaml", "utf-8");
    const validation = validateMaestroFlowYaml(flowYaml, "com.example.app");
    assert.equal(validation.valid, true, validation.errors.join("; "));
});
