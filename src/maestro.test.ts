import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMaestroFlow } from "./maestro.js";

function makeFakeBinary(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "maestro-test-"));
  const path = join(dir, "fake-maestro.sh");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

test("passed: true and stdout captured on exit 0", async () => {
  const bin = makeFakeBinary("#!/bin/sh\necho mocked output\nexit 0\n");
  const result = await runMaestroFlow("flow.yaml", undefined, bin);
  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /mocked output/);
});

test("passed: false on exit 1", async () => {
  const bin = makeFakeBinary("#!/bin/sh\necho failure\nexit 1\n");
  const result = await runMaestroFlow("flow.yaml", undefined, bin);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, 1);
});

test("rejects when binary does not exist", async () => {
  await assert.rejects(() =>
    runMaestroFlow("flow.yaml", undefined, "/nonexistent/maestro-binary"),
  );
});
