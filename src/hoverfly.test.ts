import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { HoverflyController } from "./hoverfly.js";

// start()/stop() spawn a real hoverfly binary and are integration-level;
// not covered here since no real binary exists in this sandbox.

function startFakeAdmin(): Promise<{ port: number; server: http.Server; calls: Array<{ method: string; url: string; body: string }> }> {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, server, calls });
    });
  });
}

test("setSimulation PUTs the simulation JSON to the admin API", async () => {
  const { port, server, calls } = await startFakeAdmin();
  const controller = new HoverflyController({ adminPort: port });

  await controller.setSimulation({ data: { pairs: [] } });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "PUT");
  assert.equal(calls[0]!.url, "/api/v2/simulation");
  assert.deepEqual(JSON.parse(calls[0]!.body), { data: { pairs: [] } });

  server.close();
});

test("setSimulation throws with status and body on a non-ok response", async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 400;
    res.end("bad simulation");
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const controller = new HoverflyController({ adminPort: port });

  await assert.rejects(
    () => controller.setSimulation({}),
    (err: Error) => {
      assert.match(err.message, /400/);
      assert.match(err.message, /bad simulation/);
      return true;
    },
  );

  server.close();
});

test("clearSimulation DELETEs the simulation endpoint", async () => {
  const { port, server, calls } = await startFakeAdmin();
  const controller = new HoverflyController({ adminPort: port });

  await controller.clearSimulation();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "DELETE");
  assert.equal(calls[0]!.url, "/api/v2/simulation");

  server.close();
});
