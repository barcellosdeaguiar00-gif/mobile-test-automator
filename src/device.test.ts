import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureDeviceLogs,
  clearAndroidProxy,
  clearMacProxy,
  openDeepLink,
  setAndroidProxy,
  setMacProxy,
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

test("setMacProxy and clearMacProxy invoke networksetup for the Wi-Fi service by default", async () => {
  const { calls, exec } = recordingExec();
  await setMacProxy({ port: 8500, exec });
  await clearMacProxy({ exec });

  assert.deepEqual(calls, [
    { binary: "networksetup", args: ["-getwebproxy", "Wi-Fi"] },
    { binary: "networksetup", args: ["-getsecurewebproxy", "Wi-Fi"] },
    { binary: "networksetup", args: ["-setwebproxy", "Wi-Fi", "127.0.0.1", "8500"] },
    { binary: "networksetup", args: ["-setsecurewebproxy", "Wi-Fi", "127.0.0.1", "8500"] },
    { binary: "networksetup", args: ["-setwebproxystate", "Wi-Fi", "off"] },
    { binary: "networksetup", args: ["-setsecurewebproxystate", "Wi-Fi", "off"] },
  ]);

  await assert.rejects(
    () => setMacProxy({ host: "127.0.0.1;id", port: 8500, exec }),
    /Invalid macOS proxy host/,
  );
  await assert.rejects(
    () => setMacProxy({ port: 70000, exec }),
    /Invalid macOS proxy port/,
  );
});

test("setMacProxy honors a custom network service", async () => {
  const { calls, exec } = recordingExec();
  await setMacProxy({ port: 8500, networkService: "Ethernet", exec });

  assert.deepEqual(calls, [
    { binary: "networksetup", args: ["-getwebproxy", "Ethernet"] },
    { binary: "networksetup", args: ["-getsecurewebproxy", "Ethernet"] },
    { binary: "networksetup", args: ["-setwebproxy", "Ethernet", "127.0.0.1", "8500"] },
    { binary: "networksetup", args: ["-setsecurewebproxy", "Ethernet", "127.0.0.1", "8500"] },
  ]);
});

test("setMacProxy restores the previous proxy when it fails halfway", async () => {
  const { calls, exec } = recordingExec((_binary, args) => {
    const stdout =
      args[0] === "-getwebproxy" ? "Enabled: Yes\nServer: corp.proxy\nPort: 3128\n" : "Enabled: No\n";
    const failed = args[0] === "-setsecurewebproxy";
    return { exitCode: failed ? 1 : 0, stdout, stderr: failed ? "denied" : "" };
  });
  await assert.rejects(() => setMacProxy({ port: 8500, exec }), /denied/);
  assert.deepEqual(calls.slice(-2).map((c) => c.args), [
    ["-setwebproxy", "Wi-Fi", "corp.proxy", "3128"],
    ["-setsecurewebproxystate", "Wi-Fi", "off"],
  ]);
});

test("setMacProxy does not treat its own leftover endpoint as a previous proxy", async () => {
  const { exec } = recordingExec(() => ({
    exitCode: 0,
    stdout: "Enabled: Yes\nServer: 127.0.0.1\nPort: 8500\n",
    stderr: "",
  }));
  assert.deepEqual(await setMacProxy({ port: 8500, exec }), { web: undefined, secure: undefined });
});

test("captureDeviceLogs runs adb logcat with device and writes nested output file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-logs-android-"));
  const outputPath = join(dir, "nested", "dir", "android.log");

  try {
    const sampleLogs = "01-01 12:00:00.000 I/ActivityManager: Start proc\n01-01 12:00:01.000 E/App: Crash\n";
    const { calls, exec } = recordingExec(() => ({
      exitCode: 0,
      stdout: sampleLogs,
      stderr: "",
    }));

    const res = await captureDeviceLogs({
      platform: "android",
      outputPath,
      device: "emulator-5554",
      exec,
    });

    assert.deepEqual(calls, [
      {
        binary: "adb",
        args: ["-s", "emulator-5554", "logcat", "-d", "-t", "400"],
      },
    ]);
    assert.deepEqual(res, {
      platform: "android",
      outputPath,
      lineCount: 2,
      byteLength: Buffer.byteLength(sampleLogs, "utf-8"),
      truncated: false,
    });
    assert.equal(readFileSync(outputPath, "utf-8"), sampleLogs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("captureDeviceLogs runs xcrun simctl spawn booted log show on iOS and handles empty output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-logs-ios-"));
  const outputPath = join(dir, "ios.log");

  try {
    const { calls, exec } = recordingExec(() => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    }));

    const res = await captureDeviceLogs({
      platform: "ios",
      outputPath,
      exec,
    });

    assert.deepEqual(calls, [
      {
        binary: "xcrun",
        args: [
          "simctl",
          "spawn",
          "booted",
          "log",
          "show",
          "--last",
          "2m",
          "--style",
          "compact",
          "--predicate",
          'processImagePath CONTAINS "/Containers/Bundle/Application/" AND NOT process BEGINSWITH "maestro-driver" AND subsystem != "com.apple.dt.xctest"',
        ],
      },
    ]);
    assert.deepEqual(res, {
      platform: "ios",
      outputPath,
      lineCount: 0,
      byteLength: 0,
      truncated: false,
    });
    assert.equal(readFileSync(outputPath, "utf-8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("captureDeviceLogs keeps UTF-8 tail safely when output exceeds maxBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-logs-trunc-"));
  const outputPath = join(dir, "truncated.log");

  try {
    // Prefix with multi-byte UTF-8 emojis so slicing at maxBytes lands inside a 4-byte character.
    const oldLines = "old line 1\nold line 2 💥💥💥\n";
    const recentCrash = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: boom\n";
    const fullLogs = `${oldLines}${recentCrash}`;
    const recentBytes = Buffer.byteLength(recentCrash, "utf-8");
    // Choose maxBytes slightly larger than recentCrash so the slice lands mid-emoji.
    const maxBytes = recentBytes + 5;

    const { exec } = recordingExec(() => ({
      exitCode: 0,
      stdout: fullLogs,
      stderr: "",
    }));

    const res = await captureDeviceLogs({
      platform: "android",
      outputPath,
      maxLines: 250,
      maxBytes,
      exec,
    });

    const written = readFileSync(outputPath, "utf-8");
    assert.equal(res.truncated, true);
    assert.equal(res.byteLength, Buffer.byteLength(written, "utf-8"));
    assert.ok(written.startsWith(`...[truncated to last ${maxBytes} bytes]\n`));
    assert.ok(written.endsWith(recentCrash));
    assert.ok(!written.includes("old line 1"));
    assert.ok(!written.includes("\uFFFD"), "must not contain replacement characters from split UTF-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("captureDeviceLogs validates maxLines/maxBytes/outputPath and propagates command errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-logs-err-"));
  const outputPath = join(dir, "err.log");

  try {
    const { exec: okExec } = recordingExec();

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () =>
          captureDeviceLogs({
            platform: "android",
            outputPath,
            maxLines: bad,
            exec: okExec,
          }),
        /Invalid maxLines/,
      );
      await assert.rejects(
        () =>
          captureDeviceLogs({
            platform: "ios",
            outputPath,
            maxBytes: bad,
            exec: okExec,
          }),
        /Invalid maxBytes/,
      );
    }

    await assert.rejects(
      () =>
        captureDeviceLogs({
          platform: "android",
          outputPath: "   ",
          exec: okExec,
        }),
      /Invalid outputPath/,
    );

    const { exec: androidFailExec } = recordingExec(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "device offline",
    }));
    await assert.rejects(
      () =>
        captureDeviceLogs({
          platform: "android",
          outputPath,
          exec: androidFailExec,
        }),
      /Android device logcat capture failed \(adb exited with code 1\): device offline/,
    );

    const { exec: iosFailExec } = recordingExec(() => ({
      exitCode: 2,
      stdout: "",
      stderr: "Invalid device: booted",
    }));
    await assert.rejects(
      () =>
        captureDeviceLogs({
          platform: "ios",
          outputPath,
          exec: iosFailExec,
        }),
      /iOS simulator log capture failed \(xcrun exited with code 2\): Invalid device: booted/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("captureDeviceLogs redacts raw and URL-encoded deep-link secrets in written device.log and errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mta-logs-redact-"));
  const outputPath = join(dir, "device.log");
  const deepLinkToken = "jwt+secret/token=42";
  const encodedToken = encodeURIComponent(deepLinkToken);

  try {
    const rawLogs = [
      `01-01 12:00:00.000 I/ActivityTaskManager: START u0 {dat=myapp://login?token=${encodedToken}}`,
      `01-01 12:00:01.000 D/AuthManager: stored raw token=${deepLinkToken}`,
      "",
    ].join("\n");

    const { exec } = recordingExec(() => ({
      exitCode: 0,
      stdout: rawLogs,
      stderr: "",
    }));

    const res = await captureDeviceLogs({
      platform: "android",
      outputPath,
      secretsToRedact: [deepLinkToken],
      exec,
    });

    const written = readFileSync(outputPath, "utf-8");
    assert.equal(written.includes(deepLinkToken), false);
    assert.equal(written.includes(encodedToken), false);
    assert.match(written, /dat=myapp:\/\/login\?token=\[REDACTED\]/);
    assert.match(written, /stored raw token=\[REDACTED\]/);
    assert.equal(res.byteLength, Buffer.byteLength(written, "utf-8"));

    const { exec: failExec } = recordingExec(() => ({
      exitCode: 1,
      stdout: "",
      stderr: `failed while reading ${encodedToken}`,
    }));

    await assert.rejects(
      () =>
        captureDeviceLogs({
          platform: "android",
          outputPath,
          secretsToRedact: [deepLinkToken],
          exec: failExec,
        }),
      (err: Error) => {
        assert.equal(err.message.includes(encodedToken), false);
        assert.match(err.message, /failed while reading \[REDACTED\]/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
