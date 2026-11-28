import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Platform = "android" | "ios";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandExecutor = (
  binary: string,
  args: string[],
) => Promise<CommandResult>;

export function defaultExec(binary: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ exitCode: exitCode ?? 1, stdout, stderr });
    });
  });
}

async function execOrThrow(
  exec: CommandExecutor,
  binary: string,
  args: string[],
  context: string,
): Promise<CommandResult> {
  const result = await exec(binary, args);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(
      `${context} failed (${binary} exited with code ${result.exitCode})${detail ? `: ${detail}` : ""}`,
    );
  }
  return result;
}

function adbDeviceArgs(device?: string): string[] {
  return device ? ["-s", device] : [];
}

/**
 * POSIX single-quotes a string so `adb shell` (/system/bin/sh -c on device)
 * treats URL query separators (`&`, `;`, `$`, spaces) literally.
 */
export function quoteForAdbShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface OpenDeepLinkOptions {
  platform: Platform;
  url: string;
  device?: string;
  exec?: CommandExecutor;
}

/**
 * Opens a deep link on Android (adb am start) or iOS Simulator (xcrun simctl openurl).
 * Used by preflight session injection so the app receives a real backend-issued token.
 */
export async function openDeepLink(options: OpenDeepLinkOptions): Promise<void> {
  const exec = options.exec ?? defaultExec;
  if (options.platform === "android") {
    await execOrThrow(
      exec,
      "adb",
      [
        ...adbDeviceArgs(options.device),
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        quoteForAdbShell(options.url),
      ],
      "Android deep link injection",
    );
  } else {
    await execOrThrow(
      exec,
      "xcrun",
      ["simctl", "openurl", options.device ?? "booted", options.url],
      "iOS deep link injection",
    );
  }
}

export interface TrustCaCertOptions {
  platform: Platform;
  certPath: string;
  device?: string;
  exec?: CommandExecutor;
}

export interface TrustCaCertResult {
  platform: Platform;
  hash?: string;
  target: string;
}

/**
 * Installs a proxy root CA certificate (e.g. Hoverfly) on an Android emulator
 * (/system/etc/security/cacerts/<hash>.0 via adb root/remount/push) or an iOS
 * Simulator (xcrun simctl keychain add-root-cert).
 */
export async function trustCaCert(
  options: TrustCaCertOptions,
): Promise<TrustCaCertResult> {
  if (!existsSync(options.certPath)) {
    throw new Error(`Certificate file not found at "${options.certPath}"`);
  }

  const exec = options.exec ?? defaultExec;

  if (options.platform === "ios") {
    const targetDevice = options.device ?? "booted";
    await execOrThrow(
      exec,
      "xcrun",
      ["simctl", "keychain", targetDevice, "add-root-cert", options.certPath],
      "iOS simulator root CA installation",
    );
    return { platform: "ios", target: `simctl:keychain:${targetDevice}` };
  }

  // Android: compute OpenSSL old subject hash and push to /system/etc/security/cacerts/<hash>.0
  const hashResult = await execOrThrow(
    exec,
    "openssl",
    ["x509", "-inform", "PEM", "-subject_hash_old", "-noout", "-in", options.certPath],
    "OpenSSL subject_hash_old computation",
  );
  const hash = hashResult.stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!hash || !/^[0-9a-fA-F]{8}$/.test(hash)) {
    throw new Error(
      `Unexpected OpenSSL subject_hash_old output "${hashResult.stdout.trim()}" for "${options.certPath}"`,
    );
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "mta-cacert-"));
  const hashedFile = join(tmpDir, `${hash}.0`);
  const remotePath = `/system/etc/security/cacerts/${hash}.0`;
  const devArgs = adbDeviceArgs(options.device);

  try {
    copyFileSync(options.certPath, hashedFile);
    await execOrThrow(exec, "adb", [...devArgs, "root"], "adb root");
    await execOrThrow(
      exec,
      "adb",
      [...devArgs, "wait-for-device"],
      "adb wait-for-device",
    );
    await execOrThrow(exec, "adb", [...devArgs, "remount"], "adb remount");
    await execOrThrow(
      exec,
      "adb",
      [...devArgs, "push", hashedFile, remotePath],
      "adb push CA certificate",
    );
    await execOrThrow(
      exec,
      "adb",
      [...devArgs, "shell", "chmod", "644", remotePath],
      "adb chmod CA certificate",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return { platform: "android", hash, target: remotePath };
}

export async function setAndroidProxy(options: {
  host?: string;
  port: number;
  device?: string;
  exec?: CommandExecutor;
}): Promise<void> {
  const exec = options.exec ?? defaultExec;
  const host = options.host ?? "10.0.2.2";
  if (!/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new Error(`Invalid Android proxy host "${host}"`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid Android proxy port "${options.port}"`);
  }
  await execOrThrow(
    exec,
    "adb",
    [
      ...adbDeviceArgs(options.device),
      "shell",
      "settings",
      "put",
      "global",
      "http_proxy",
      `${host}:${options.port}`,
    ],
    "Set Android HTTP proxy",
  );
}

export async function clearAndroidProxy(options: {
  device?: string;
  exec?: CommandExecutor;
} = {}): Promise<void> {
  const exec = options.exec ?? defaultExec;
  await execOrThrow(
    exec,
    "adb",
    [
      ...adbDeviceArgs(options.device),
      "shell",
      "settings",
      "put",
      "global",
      "http_proxy",
      ":0",
    ],
    "Clear Android HTTP proxy",
  );
}
