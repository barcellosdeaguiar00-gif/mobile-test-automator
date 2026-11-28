import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = resolve(CURRENT_DIR, "action-entry.cjs");

test("bundled dist/action-entry.cjs runs standalone without node_modules", () => {
  assert.ok(
    existsSync(BUNDLE_PATH),
    `Expected standalone GitHub Action bundle at "${BUNDLE_PATH}" (run "npm run build")`,
  );

  const isolatedDir = mkdtempSync(join(tmpdir(), "mta-action-bundle-"));
  const copiedBundle = join(isolatedDir, "action-entry.cjs");

  try {
    copyFileSync(BUNDLE_PATH, copiedBundle);
    // Running outside the repo without node_modules and without INPUT_FLOW-PATH
    // verifies all runtime deps (@actions/core, commander, zod) are bundled cleanly
    // and that action-entry runs without triggering CLI argv parsing.
    const result = spawnSync(process.execPath, [copiedBundle], {
      cwd: isolatedDir,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf-8",
    });

    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::Input required and not supplied: flow-path/);
    assert.doesNotMatch(result.stderr, /Cannot find module|ERR_MODULE_NOT_FOUND/);
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});
