import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildMaestroArgs, runMaestroFlow } from "./maestro.js";
function withFakeBinary(script, fn) {
    const dir = mkdtempSync(join(tmpdir(), "maestro-test-"));
    const path = join(dir, "fake-maestro.sh");
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    return fn(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}
test("buildMaestroArgs formats platform, device, junit, debug-output, tags, and -e env flags", () => {
    const args = buildMaestroArgs("flows/checkout.yaml", {
        platform: "android",
        device: "emulator-5554",
        junitOutput: "reports/junit.xml",
        debugOutput: "reports/debug",
        includeTags: ["smoke", "auth"],
        excludeTags: ["wip"],
        env: { PREFLIGHT_TOKEN: "tok_123", BASE_URL: "https://api.example.com" },
    });
    assert.deepEqual(args, [
        "--platform",
        "android",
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
    await withFakeBinary("#!/bin/sh\necho \"args:$*\"\necho \"env:$PREFLIGHT_TOKEN\"\necho \"warn\" >&2\nexit 0\n", async (bin) => {
        const result = await runMaestroFlow("flow.yaml", { env: { PREFLIGHT_TOKEN: "secret_tok" } }, bin);
        assert.equal(result.passed, true);
        assert.equal(result.exitCode, 0);
        assert.match(result.stdout, /args:test -e PREFLIGHT_TOKEN=secret_tok flow\.yaml/);
        assert.match(result.stdout, /env:secret_tok/);
        assert.match(result.stderr, /warn/);
    });
});
test("Maestro runs without its update notice, unless the user asks for it", async () => {
    await withFakeBinary('#!/bin/sh\necho "disabled:$MAESTRO_DISABLE_UPDATE_CHECK"\n', async (bin) => {
        assert.match((await runMaestroFlow("flow.yaml", undefined, bin)).stdout, /disabled:true/);
        const asked = { env: { MAESTRO_DISABLE_UPDATE_CHECK: "false" } };
        assert.match((await runMaestroFlow("flow.yaml", asked, bin)).stdout, /disabled:false/);
    });
});
test("passed: false on exit 1", async () => {
    await withFakeBinary("#!/bin/sh\necho failure\nexit 1\n", async (bin) => {
        const result = await runMaestroFlow("flow.yaml", undefined, bin);
        assert.equal(result.passed, false);
        assert.equal(result.exitCode, 1);
    });
});
test("rejects when binary does not exist", async () => {
    await assert.rejects(() => runMaestroFlow("flow.yaml", undefined, "/nonexistent/maestro-binary"));
});
test("abort rejects only after Maestro has exited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maestro-abort-"));
    const started = join(dir, "started");
    const lastWrite = join(dir, "last-write");
    try {
        await withFakeBinary(`#!/bin/sh\ntrap 'sleep 0.5; touch "${lastWrite}"; exit 0' TERM\ntouch "${started}"\nwhile :; do sleep 0.05; done\n`, async (bin) => {
            const interrupt = new AbortController();
            const run = runMaestroFlow("flow.yaml", { signal: interrupt.signal }, bin);
            while (!existsSync(started))
                await sleep(20);
            interrupt.abort(new Error("Interrupted by test"));
            await assert.rejects(run, /Interrupted by test/);
            assert.equal(existsSync(lastWrite), true);
        });
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
