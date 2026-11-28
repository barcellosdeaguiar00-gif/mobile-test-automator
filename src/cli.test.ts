import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./cli.js";
import { writeConfig, type Config } from "./config.js";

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
