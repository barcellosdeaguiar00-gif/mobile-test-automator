import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadConfig, writeConfig, type Config } from "./config.js";

function tmpConfigPath(): string {
  return join(tmpdir(), `mta-config-${randomUUID()}.json`);
}

test("api-mode config round-trips through writeConfig + loadConfig", () => {
  const path = tmpConfigPath();
  const config: Config = {
    preflight: {
      login: {
        mode: "api",
        endpoint: "https://auth.example.com/login",
        tokenPath: "data.token",
      },
    },
  };
  try {
    writeConfig(config, path);
    const loaded = loadConfig(path);
    assert.deepEqual(loaded, config);
  } finally {
    rmSync(path, { force: true });
  }
});

test("ui-mode config round-trips through writeConfig + loadConfig", () => {
  const path = tmpConfigPath();
  const config: Config = {
    preflight: {
      login: {
        mode: "ui",
        flowPath: "./flows/login.yaml",
      },
    },
  };
  try {
    writeConfig(config, path);
    const loaded = loadConfig(path);
    assert.deepEqual(loaded, config);
  } finally {
    rmSync(path, { force: true });
  }
});

test("api-mode config missing endpoint throws", () => {
  const path = tmpConfigPath();
  const invalid = {
    preflight: {
      login: {
        mode: "api",
        tokenPath: "data.token",
      },
    },
  };
  try {
    assert.throws(() => writeConfig(invalid as unknown as Config, path));
  } finally {
    rmSync(path, { force: true });
  }
});
