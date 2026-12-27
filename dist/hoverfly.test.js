import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HoverflyController, isVulnerableHoverflyVersion } from "./hoverfly.js";
function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "hoverfly-test-"));
    return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}
function makeFakeBinary(dir, script) {
    const path = join(dir, "fake-hoverfly.sh");
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    return path;
}
test("setSimulation PUTs the simulation JSON to the admin API", async () => {
    const calls = [];
    const controller = new HoverflyController({
        adminPort: 9999,
        fetchImpl: async (url, init) => {
            calls.push({
                url: String(url),
                method: init?.method ?? "GET",
                body: String(init?.body ?? ""),
            });
            return new Response("ok", { status: 200 });
        },
    });
    await controller.setSimulation({ data: { pairs: [] } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://localhost:9999/api/v2/simulation");
    assert.equal(calls[0].method, "PUT");
    assert.deepEqual(JSON.parse(calls[0].body), { data: { pairs: [] } });
});
test("setSimulation throws with status and body on a non-ok response", async () => {
    const controller = new HoverflyController({
        adminPort: 9999,
        fetchImpl: async () => new Response("bad simulation", { status: 400 }),
    });
    await assert.rejects(() => controller.setSimulation({}), (err) => {
        assert.match(err.message, /400/);
        assert.match(err.message, /bad simulation/);
        return true;
    });
});
test("loadSimulationFile reads JSON file and PUTs it to Hoverfly", async () => {
    await withTempDir(async (dir) => {
        const simPath = join(dir, "sim.json");
        writeFileSync(simPath, JSON.stringify({ meta: { schemaVersion: "v5" }, data: { pairs: [] } }));
        let received;
        const controller = new HoverflyController({
            adminPort: 9999,
            fetchImpl: async (_url, init) => {
                received = JSON.parse(String(init?.body));
                return new Response("ok", { status: 200 });
            },
        });
        await controller.loadSimulationFile(simPath);
        assert.deepEqual(received, { meta: { schemaVersion: "v5" }, data: { pairs: [] } });
    });
});
test("clearSimulation DELETEs the simulation endpoint", async () => {
    const calls = [];
    const controller = new HoverflyController({
        adminPort: 9999,
        fetchImpl: async (url, init) => {
            calls.push({ url: String(url), method: init?.method ?? "GET" });
            return new Response("ok", { status: 200 });
        },
    });
    await controller.clearSimulation();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "DELETE");
    assert.equal(calls[0].url, "http://localhost:9999/api/v2/simulation");
});
test("start() polls /api/health until ok and stop() terminates the process", async () => {
    await withTempDir(async (dir) => {
        const bin = makeFakeBinary(dir, "#!/bin/sh\nsleep 10\n");
        let healthChecks = 0;
        const controller = new HoverflyController({
            binary: bin,
            adminPort: 9876,
            startupTimeoutMs: 2000,
            fetchImpl: async (url) => {
                if (String(url).endsWith("/version"))
                    return new Response('{"version":"v1.12.18"}');
                assert.equal(String(url), "http://localhost:9876/api/health");
                healthChecks++;
                if (healthChecks < 2) {
                    throw new Error("ECONNREFUSED");
                }
                return new Response("ok", { status: 200 });
            },
        });
        await controller.start();
        assert.ok(healthChecks >= 2);
        await controller.stop();
    });
});
test("start() refuses vulnerable Hoverfly versions", async () => {
    await withTempDir(async (dir) => {
        const controller = new HoverflyController({
            binary: makeFakeBinary(dir, "#!/bin/sh\nsleep 10\n"),
            fetchImpl: async () => new Response('{"version":"v1.10.2"}'),
        });
        await assert.rejects(() => controller.start(), /Refusing to run Hoverfly.*v1\.10\.2/);
    });
});
test("isVulnerableHoverflyVersion compares against the minimum safe release", () => {
    for (const v of ["v1.10.2", "1.12.16", "0.99.99"])
        assert.equal(isVulnerableHoverflyVersion(v), true, v);
    for (const v of ["v1.12.17", "v1.12.18", "1.13.0", "2.0.0"])
        assert.equal(isVulnerableHoverflyVersion(v), false, v);
});
test("HoverflyController requires the CA certificate and key together", () => {
    assert.throws(() => new HoverflyController({ caCertPath: "ca.pem" }), /both the certificate and the key/);
});
test("start() reports the fatal log line Hoverfly writes to stdout", async () => {
    await withTempDir(async (dir) => {
        const bin = makeFakeBinary(dir, `#!/bin/sh\nprintf 'INFO Using memory backend\\n\\033[31mFATA\\033[0m Failed to start proxy: address already in use\\n'\nexit 1\n`);
        const controller = new HoverflyController({
            binary: bin,
            fetchImpl: async () => {
                throw new Error("ECONNREFUSED");
            },
        });
        await assert.rejects(() => controller.start(), {
            message: "hoverfly exited early with code 1: FATA Failed to start proxy: address already in use",
        });
    });
});
test("start() rejects immediately when binary exits non-zero", async () => {
    await withTempDir(async (dir) => {
        const bin = makeFakeBinary(dir, "#!/bin/sh\necho 'port in use' >&2\nexit 2\n");
        const controller = new HoverflyController({
            binary: bin,
            startupTimeoutMs: 5000,
            fetchImpl: async () => {
                throw new Error("ECONNREFUSED");
            },
        });
        await assert.rejects(() => controller.start(), /hoverfly exited early with code 2: port in use/);
    });
});
test("start() kills spawned process and rejects on health check timeout", async () => {
    await withTempDir(async (dir) => {
        const bin = makeFakeBinary(dir, "#!/bin/sh\nsleep 10\n");
        const controller = new HoverflyController({
            binary: bin,
            startupTimeoutMs: 250,
            fetchImpl: async () => {
                throw new Error("ECONNREFUSED");
            },
        });
        await assert.rejects(() => controller.start(), /hoverfly did not become healthy within 250ms/);
    });
});
