import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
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

test("full api-mode config with body, headers, deeplink inject, and hoverfly round-trips", () => {
  const path = tmpConfigPath();
  const config: Config = {
    preflight: {
      login: {
        mode: "api",
        endpoint: "https://auth.example.com/login",
        method: "POST",
        headers: { "X-Client": "mobile-e2e" },
        body: { email: "${TEST_USER_EMAIL}", password: "${TEST_USER_PASSWORD}" },
        tokenPath: "data.session.token",
        envVar: "AUTH_TOKEN",
        inject: {
          method: "deeplink",
          urlTemplate: "myapp://login?token=${token}",
          platform: "android",
        },
      },
    },
    hoverfly: {
      enabled: true,
      proxyPort: 8501,
      adminPort: 8889,
      simulationPath: "./mocks/checkout.json",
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

test("config without preflight (hoverfly-only) round-trips", () => {
  const path = tmpConfigPath();
  const config: Config = {
    hoverfly: {
      simulationPath: "./mocks/sim.json",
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

test("loadConfig throws clear errors on missing file or invalid JSON", () => {
  const missingPath = tmpConfigPath();
  assert.throws(() => loadConfig(missingPath), /Failed to read config file/);

  const badJsonPath = tmpConfigPath();
  try {
    writeFileSync(badJsonPath, "{ not valid json");
    assert.throws(() => loadConfig(badJsonPath), /Failed to parse config file/);
  } finally {
    rmSync(badJsonPath, { force: true });
  }
});
