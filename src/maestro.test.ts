import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMaestroArgs, runMaestroFlow } from "./maestro.js";

function withFakeBinary(
  script: string,
  fn: (binPath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "maestro-test-"));
  const path = join(dir, "fake-maestro.sh");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return fn(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("buildMaestroArgs formats device, junit, debug-output, tags, and -e env flags", () => {
  const args = buildMaestroArgs("flows/checkout.yaml", {
    device: "emulator-5554",
    junitOutput: "reports/junit.xml",
    debugOutput: "reports/debug",
    includeTags: ["smoke", "auth"],
    excludeTags: ["wip"],
    env: { PREFLIGHT_TOKEN: "tok_123", BASE_URL: "https://api.example.com" },
  });

  assert.deepEqual(args, [
    "--device",
    "emulator-5554",
    "test",
    "--format",
    "junit",
    "--output",
    "reports/junit.xml",
    "--debug-output",
    "reports/debug",
    "--include-tags",
    "smoke,auth",
    "--exclude-tags",
    "wip",
    "-e",
    "PREFLIGHT_TOKEN=tok_123",
    "-e",
    "BASE_URL=https://api.example.com",
    "flows/checkout.yaml",
  ]);
});

test("passed: true and stdout/stderr/args captured on exit 0", async () => {
  await withFakeBinary(
    "#!/bin/sh\necho \"args:$*\"\necho \"env:$PREFLIGHT_TOKEN\"\necho \"warn\" >&2\nexit 0\n",
    async (bin) => {
      const result = await runMaestroFlow(
        "flow.yaml",
        { env: { PREFLIGHT_TOKEN: "secret_tok" } },
        bin,
      );
      assert.equal(result.passed, true);
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /args:test -e PREFLIGHT_TOKEN=secret_tok flow\.yaml/);
      assert.match(result.stdout, /env:secret_tok/);
      assert.match(result.stderr, /warn/);
    },
  );
});

test("passed: false on exit 1", async () => {
  await withFakeBinary("#!/bin/sh\necho failure\nexit 1\n", async (bin) => {
    const result = await runMaestroFlow("flow.yaml", undefined, bin);
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, 1);
  });
});

test("rejects when binary does not exist", async () => {
  await assert.rejects(() =>
    runMaestroFlow("flow.yaml", undefined, "/nonexistent/maestro-binary"),
  );
});
