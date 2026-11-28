import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProgram,
  generateCommand,
  run,
  triageCommand,
} from "./cli.js";
import { writeConfig, type Config } from "./config.js";
import type {
  AiProviderName,
  CreateProviderOptions,
  LlmProvider,
} from "./ai/provider.js";
import type { GenerateFlowOptions, GenerateFlowResult } from "./ai/generate.js";
import type { TriageOptions, TriageResult } from "./ai/triage.js";

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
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

    const config: Config = {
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

    const timeline: string[] = [];
    let hoverflyPorts: { proxyPort?: number; adminPort?: number } = {};
    let maestroEnv: Record<string, string> | undefined;

    const res = await run(
      "flows/checkout.yaml",
      {
        configPath,
        device: "emulator-5554",
        junitOutput: "reports/junit.xml",
        quiet: true,
      },
      {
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
          timeline.push(`maestro:${flowPath}:${opts?.device}:${opts?.junitOutput}`);
          maestroEnv = opts?.env;
          return { passed: true, exitCode: 0, stdout: "ok", stderr: "" };
        },
      },
    );

    assert.equal(res.passed, true);
    assert.deepEqual(hoverflyPorts, { proxyPort: 8555, adminPort: 8899 });
    assert.deepEqual(maestroEnv, { SESSION_TOKEN: "live-tok" });
    assert.deepEqual(timeline, [
      "preflight:api",
      "hoverfly:start",
      `hoverfly:load:${simPath}`,
      "maestro:flows/checkout.yaml:emulator-5554:reports/junit.xml",
      "hoverfly:stop",
    ]);
  });
});

test("run() configures Android proxy AFTER preflight and clears it in finally", async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, "config.json");
    writeConfig(
      {
        preflight: {
          login: { mode: "ui", flowPath: "flows/login.yaml" },
        },
        hoverfly: { proxyPort: 8500, androidProxy: true },
      },
      configPath,
    );

    const timeline: string[] = [];
    await run(
      "flows/checkout.yaml",
      { configPath, device: "emulator-5554", quiet: true },
      {
        runPreflightFn: async () => {
          timeline.push("preflight:ui");
          return { mode: "ui", env: {} };
        },
        createHoverfly: (opts) => ({
          proxyPort: opts.proxyPort ?? 8500,
          start: async () => {
            timeline.push("hoverfly:start");
          },
          loadSimulationFile: async () => {},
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
      },
    );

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

test("run() always stops Hoverfly even if Maestro fails or throws", async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, "config.json");
    writeConfig({}, configPath);

    let stopped = false;
    await assert.rejects(
      () =>
        run(
          "flows/fail.yaml",
          { configPath },
          {
            createHoverfly: () => ({
              proxyPort: 8500,
              start: async () => {},
              loadSimulationFile: async () => {},
              stop: async () => {
                stopped = true;
              },
            }),
            runMaestroFn: async () => {
              throw new Error("maestro crashed");
            },
          },
        ),
      /maestro crashed/,
    );

    assert.equal(stopped, true);
  });
});

test("run() respects skipHoverfly and skipPreflight options", async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, "config.json");
    writeConfig(
      {
        preflight: {
          login: {
            mode: "api",
            endpoint: "https://auth.example.com/login",
            tokenPath: "token",
          },
        },
      },
      configPath,
    );

    let hoverflyCreated = false;
    let preflightCalled = false;

    const res = await run(
      "flows/smoke.yaml",
      { configPath, skipHoverfly: true, skipPreflight: true, quiet: true },
      {
        createHoverfly: () => {
          hoverflyCreated = true;
          return {
            proxyPort: 8500,
            start: async () => {},
            loadSimulationFile: async () => {},
            stop: async () => {},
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
      },
    );

    assert.equal(res.passed, false);
    assert.equal(hoverflyCreated, false);
    assert.equal(preflightCalled, false);
  });
});

function createStubProvider(
  name: AiProviderName = "anthropic",
  model = "claude-sonnet-4-20250514",
): LlmProvider {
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
    writeConfig(
      {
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
          baseUrl: "https://llm.internal.example",
        },
      },
      configPath,
    );

    let capturedProviderOpts: CreateProviderOptions | undefined;
    let capturedGenerateOpts: GenerateFlowOptions | undefined;
    let capturedProvider: LlmProvider | undefined;
    const expectedResult: GenerateFlowResult = {
      yaml: "appId: com.example.app\n---\n- launchApp\n",
      attempts: 1,
      model: "gpt-4o-mini",
      provider: "openai",
      outputPath: "flows/generated.yaml",
    };

    const result = await generateCommand(
      {
        appId: "com.example.app",
        story: "User logs in and sees dashboard",
        screenshotPath: "screen.png",
        hierarchyPath: "tree.xml",
        exampleFlowPath: "flows/example.yaml",
        outputPath: "flows/generated.yaml",
        maxAttempts: 3,
        configPath,
        quiet: true,
      },
      {
        createProvider: (opts) => {
          capturedProviderOpts = opts;
          return createStubProvider(opts?.provider ?? "openai", opts?.model ?? "gpt-4o-mini");
        },
        generateFn: async (opts, provider) => {
          capturedGenerateOpts = opts;
          capturedProvider = provider;
          return expectedResult;
        },
      },
    );

    assert.deepEqual(capturedProviderOpts, {
      provider: "openai",
      model: "gpt-4o-mini",
      apiKeyEnv: "CUSTOM_OPENAI_KEY",
      baseUrl: "https://llm.internal.example",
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
    writeConfig(
      {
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
          baseUrl: "https://config.example.com",
        },
      },
      configPath,
    );

    let capturedProviderOpts: CreateProviderOptions | undefined;
    let capturedGenerateOpts: GenerateFlowOptions | undefined;

    await generateCommand(
      {
        appId: "com.example.app",
        story: "Checkout flow",
        preflightEnvVar: "CLI_TOKEN",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        apiKeyEnv: "CLI_KEY",
        baseUrl: "https://cli.example.com",
        configPath,
        quiet: true,
      },
      {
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
      },
    );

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

  await assert.rejects(
    () =>
      generateCommand(
        {
          appId: "com.example.app",
          story: "Checkout",
          provider: "gemini" as AiProviderName,
          quiet: true,
        },
        {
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
        },
      ),
    /Invalid AI provider "gemini", expected "anthropic" or "openai"/,
  );

  assert.equal(providerCalled, false);
  assert.equal(generateCalled, false);
});

test("triageCommand() merges config.ai, applies CLI overrides, and propagates result", async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, "config.json");
    writeConfig(
      {
        ai: {
          provider: "anthropic",
          model: "claude-sonnet-4-20250514",
          apiKeyEnv: "CONFIG_ANTHROPIC_KEY",
          baseUrl: "https://anthropic.internal",
        },
      },
      configPath,
    );

    let capturedProviderOpts: CreateProviderOptions | undefined;
    let capturedTriageOpts: TriageOptions | undefined;
    let capturedProvider: LlmProvider | undefined;

    const expectedResult: TriageResult = {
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

    const result = await triageCommand(
      {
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
      },
      {
        createProvider: (opts) => {
          capturedProviderOpts = opts;
          return createStubProvider(opts?.provider ?? "openai", opts?.model ?? "gpt-4o");
        },
        triageFn: async (opts, provider) => {
          capturedTriageOpts = opts;
          capturedProvider = provider;
          return expectedResult;
        },
      },
    );

    assert.deepEqual(capturedProviderOpts, {
      provider: "openai",
      model: "gpt-4o",
      apiKeyEnv: "CONFIG_ANTHROPIC_KEY",
      baseUrl: "https://anthropic.internal",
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
  await assert.rejects(
    () =>
      triageCommand({
        flowPath: "flows/checkout.yaml",
        provider: "bad-provider" as AiProviderName,
        quiet: true,
      }),
    /Invalid AI provider "bad-provider", expected "anthropic" or "openai"/,
  );
});

test("CLI generate rejects invalid --max-attempts values", async () => {
  for (const invalidValue of ["0", "-2", "1.5", "abc"]) {
    const program = buildProgram();
    program.exitOverride();
    await assert.rejects(
      () =>
        program.parseAsync(
          [
            "generate",
            "--app-id",
            "com.example.app",
            "--story",
            "Login",
            "--max-attempts",
            invalidValue,
          ],
          { from: "user" },
        ),
      /Invalid --max-attempts/,
    );
  }
});

test("triageCommand() automatically passes resolved preflight secrets to secretsToRedact", async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, "config.json");
    writeConfig(
      {
        preflight: {
          login: {
            mode: "api",
            endpoint: "https://auth.example.com/login",
            body: { password: "${QA_SECRET_PASS}" },
            tokenPath: "token",
            envVar: "AUTH_TOKEN",
          },
        },
      },
      configPath,
    );

    let capturedSecrets: string[] | undefined;
    await triageCommand(
      {
        flowPath: "flows/checkout.yaml",
        configPath,
        secretsToRedact: ["extra-secret"],
        quiet: true,
      },
      {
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
      },
    );

    assert.ok(capturedSecrets);
    assert.ok(capturedSecrets.includes("p@ssword123"));
    assert.ok(capturedSecrets.includes("live-tok-999"));
    assert.ok(capturedSecrets.includes("extra-secret"));
  });
});
