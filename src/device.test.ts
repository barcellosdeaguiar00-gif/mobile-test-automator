import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAndroidProxy,
  openDeepLink,
  setAndroidProxy,
  trustCaCert,
  type CommandExecutor,
} from "./device.js";

function recordingExec(
  handler?: (binary: string, args: string[]) => { exitCode: number; stdout: string; stderr: string },
): {
  calls: Array<{ binary: string; args: string[] }>;
  exec: CommandExecutor;
} {
  const calls: Array<{ binary: string; args: string[] }> = [];
  const exec: CommandExecutor = async (binary, args) => {
    calls.push({ binary, args });
    if (handler) {
      return handler(binary, args);
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, exec };
}

test("openDeepLink invokes adb shell am start on Android with POSIX-quoted URL", async () => {
  const { calls, exec } = recordingExec();
  await openDeepLink({
    platform: "android",
    url: "myapp://login?foo=1&token=a'b",
    device: "emulator-5554",
    exec,
  });

  assert.deepEqual(calls, [
    {
      binary: "adb",
      args: [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        "'myapp://login?foo=1&token=a'\\''b'",
      ],
    },
  ]);
});

test("openDeepLink invokes xcrun simctl openurl on iOS defaulting to booted", async () => {
  const { calls, exec } = recordingExec();
  await openDeepLink({
    platform: "ios",
    url: "myapp://login?token=abc",
    exec,
  });

  assert.deepEqual(calls, [
    {
      binary: "xcrun",
      args: ["simctl", "openurl", "booted", "myapp://login?token=abc"],
    },
  ]);
});

test("trustCaCert installs root CA on iOS simulator keychain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-dev-test-"));
  const certPath = join(dir, "ca.pem");
  writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n");

  try {
    const { calls, exec } = recordingExec();
    const res = await trustCaCert({
      platform: "ios",
      certPath,
      device: "SIM-UDID-1",
      exec,
    });

    assert.equal(res.platform, "ios");
    assert.equal(res.target, "simctl:keychain:SIM-UDID-1");
    assert.deepEqual(calls, [
      {
        binary: "xcrun",
        args: ["simctl", "keychain", "SIM-UDID-1", "add-root-cert", certPath],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trustCaCert hashes PEM with openssl and pushes to /system/etc/security/cacerts on Android", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-dev-test-"));
  const certPath = join(dir, "ca.pem");
  writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n");

  try {
    const { calls, exec } = recordingExec((binary) => {
      if (binary === "openssl") {
        return { exitCode: 0, stdout: "9a5ba575\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const res = await trustCaCert({
      platform: "android",
      certPath,
      device: "emulator-5554",
      exec,
    });

    assert.equal(res.platform, "android");
    assert.equal(res.hash, "9a5ba575");
    assert.equal(res.target, "/system/etc/security/cacerts/9a5ba575.0");
    assert.equal(calls.length, 6);
    assert.equal(calls[0]!.binary, "openssl");
    assert.deepEqual(calls[1], { binary: "adb", args: ["-s", "emulator-5554", "root"] });
    assert.deepEqual(calls[2], {
      binary: "adb",
      args: ["-s", "emulator-5554", "wait-for-device"],
    });
    assert.deepEqual(calls[3], { binary: "adb", args: ["-s", "emulator-5554", "remount"] });
    assert.equal(calls[4]!.binary, "adb");
    assert.equal(calls[4]!.args[2], "push");
    assert.match(calls[4]!.args[3]!, /9a5ba575\.0$/);
    assert.equal(calls[4]!.args[4], "/system/etc/security/cacerts/9a5ba575.0");
    assert.deepEqual(calls[5], {
      binary: "adb",
      args: [
        "-s",
        "emulator-5554",
        "shell",
        "chmod",
        "644",
        "/system/etc/security/cacerts/9a5ba575.0",
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trustCaCert throws when cert file does not exist", async () => {
  await assert.rejects(
    () =>
      trustCaCert({
        platform: "ios",
        certPath: "/nonexistent/hoverfly-ca.pem",
      }),
    /Certificate file not found/,
  );
});

test("setAndroidProxy and clearAndroidProxy invoke adb settings and validate input", async () => {
  const { calls, exec } = recordingExec();
  await setAndroidProxy({ port: 8500, exec });
  await clearAndroidProxy({ exec });

  assert.deepEqual(calls, [
    {
      binary: "adb",
      args: ["shell", "settings", "put", "global", "http_proxy", "10.0.2.2:8500"],
    },
    {
      binary: "adb",
      args: ["shell", "settings", "put", "global", "http_proxy", ":0"],
    },
  ]);

  await assert.rejects(
    () => setAndroidProxy({ host: "10.0.2.2;id", port: 8500, exec }),
    /Invalid Android proxy host/,
  );
  await assert.rejects(
    () => setAndroidProxy({ port: 70000, exec }),
    /Invalid Android proxy port/,
  );
});
