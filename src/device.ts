import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets } from "./preflight.js";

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
  secretsToRedact?: string[],
): Promise<CommandResult> {
  let result: CommandResult;
  try {
    result = await exec(binary, args);
  } catch (err) {
    if (secretsToRedact && secretsToRedact.length > 0) {
      const msg = err instanceof Error ? err.message : String(err);
      const redacted = redactSecrets(msg, secretsToRedact);
      if (redacted !== msg) {
        throw new Error(redacted);
      }
    }
    throw err;
  }
  if (result.exitCode !== 0) {
    const rawDetail = result.stderr.trim() || result.stdout.trim();
    const detail =
      secretsToRedact && secretsToRedact.length > 0
        ? redactSecrets(rawDetail, secretsToRedact)
        : rawDetail;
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
    const { stdout, stderr } = await execOrThrow(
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
    // `am start` exits 0 even when no installed app handles the link.
    const error = /^Error: .*/m.exec(`${stdout}\n${stderr}`)?.[0];
    if (error) throw new Error(`Android deep link injection failed: ${error}`);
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

const APEX_CACERTS = "/apex/com.android.conscrypt/cacerts";

/**
 * Android 14+ reads system CAs from the read-only Conscrypt APEX and ignores /system.
 * Apps have private mount namespaces, so a copy that includes the new CA is bind-mounted
 * in zygote (inherited by future apps) and in every running app. Lasts until reboot.
 * The directory is refilled in place: replacing it would orphan mounts from an earlier call.
 */
function apexTrustScript(pushedCert: string): string {
  return `set -e
dir=/data/local/tmp/mta-cacerts
mkdir -p $dir
chmod 755 $dir
rm -f $dir/*
cp ${APEX_CACERTS}/* $dir/
mv ${pushedCert} $dir/
chmod 644 $dir/*
chcon u:object_r:system_security_cacerts_file:s0 $dir $dir/*
zygotes=$(pidof zygote zygote64)
for zygote in $zygotes; do
  for pid in $zygote $(ps -o PID= -P $zygote); do
    grep -q mta-cacerts /proc/$pid/mountinfo && continue
    nsenter --mount=/proc/$pid/ns/mnt -- mount --bind $dir ${APEX_CACERTS} || [ ! -d /proc/$pid ]
  done
done`;
}

/**
 * Installs a proxy root CA certificate (e.g. Hoverfly) in the system store of an
 * Android emulator (needs adb root) or in an iOS Simulator keychain.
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

  // Android looks system CAs up by OpenSSL old subject hash: <hash>.0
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
    const { stdout: uid } = await execOrThrow(
      exec,
      "adb",
      [...devArgs, "shell", "id", "-u"],
      "adb shell id",
    );
    if (uid.trim() !== "0") {
      throw new Error(
        "Installing a system CA needs adb root, which Google Play images refuse. Use a google_apis emulator image, or trust user CAs in the app's network_security_config.xml",
      );
    }

    const hasApexStore =
      (await exec("adb", [...devArgs, "shell", "test", "-d", APEX_CACERTS])).exitCode === 0;
    if (hasApexStore) {
      const pushedCert = `/data/local/tmp/${hash}.0`;
      await execOrThrow(
        exec,
        "adb",
        [...devArgs, "push", hashedFile, pushedCert],
        "adb push CA certificate",
      );
      await execOrThrow(
        exec,
        "adb",
        [...devArgs, "shell", apexTrustScript(pushedCert)],
        "Conscrypt APEX CA installation",
      );
      return { platform: "android", hash, target: `${APEX_CACERTS}/${hash}.0` };
    }

    const remotePath = `/system/etc/security/cacerts/${hash}.0`;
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
    return { platform: "android", hash, target: remotePath };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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

type ProxyEndpoint = { host: string; port: string };
/** Proxy settings that were enabled before the run, so they can be restored. */
export type MacProxyState = { web?: ProxyEndpoint; secure?: ProxyEndpoint };

async function readMacProxy(
  exec: CommandExecutor,
  flag: "-getwebproxy" | "-getsecurewebproxy",
  networkService: string,
  own: ProxyEndpoint,
): Promise<ProxyEndpoint | undefined> {
  const { stdout } = await execOrThrow(
    exec,
    "networksetup",
    [flag, networkService],
    "Read macOS proxy",
  );
  const host = /^Server: *(\S+)/m.exec(stdout)?.[1];
  const port = /^Port: *(\d+)/m.exec(stdout)?.[1];
  if (!/^Enabled: *Yes/m.test(stdout) || !host || !port) return undefined;
  // Our own endpoint is a leftover from a killed run, not a setting to restore.
  return host === own.host && port === own.port ? undefined : { host, port };
}

/**
 * iOS Simulator shares the host macOS network stack, so there is no per-device
 * proxy setting like Android's `settings put global http_proxy` — the proxy has
 * to be set on the Mac's active network service via `networksetup`.
 */
export async function setMacProxy(options: {
  host?: string;
  port: number;
  networkService?: string;
  exec?: CommandExecutor;
}): Promise<MacProxyState> {
  const exec = options.exec ?? defaultExec;
  const host = options.host ?? "127.0.0.1";
  const networkService = options.networkService ?? "Wi-Fi";
  if (!/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new Error(`Invalid macOS proxy host "${host}"`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid macOS proxy port "${options.port}"`);
  }
  const own = { host, port: String(options.port) };
  const previous: MacProxyState = {
    web: await readMacProxy(exec, "-getwebproxy", networkService, own),
    secure: await readMacProxy(exec, "-getsecurewebproxy", networkService, own),
  };
  try {
    await execOrThrow(
      exec,
      "networksetup",
      ["-setwebproxy", networkService, host, own.port],
      "Set macOS HTTP proxy",
    );
    await execOrThrow(
      exec,
      "networksetup",
      ["-setsecurewebproxy", networkService, host, own.port],
      "Set macOS HTTPS proxy",
    );
  } catch (err) {
    await clearMacProxy({ networkService, previous, exec });
    throw err;
  }
  return previous;
}

/** Restores `previous` when given; otherwise turns the proxy off. */
export async function clearMacProxy(options: {
  networkService?: string;
  previous?: MacProxyState;
  exec?: CommandExecutor;
} = {}): Promise<void> {
  const exec = options.exec ?? defaultExec;
  const networkService = options.networkService ?? "Wi-Fi";
  const { web, secure } = options.previous ?? {};
  const results = await Promise.allSettled([
    execOrThrow(
      exec,
      "networksetup",
      web
        ? ["-setwebproxy", networkService, web.host, web.port]
        : ["-setwebproxystate", networkService, "off"],
      "Clear macOS HTTP proxy",
    ),
    execOrThrow(
      exec,
      "networksetup",
      secure
        ? ["-setsecurewebproxy", networkService, secure.host, secure.port]
        : ["-setsecurewebproxystate", networkService, "off"],
      "Clear macOS HTTPS proxy",
    ),
  ]);
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

const DEFAULT_LOG_MAX_LINES = 400;
const DEFAULT_LOG_MAX_BYTES = 131_072; // 128 KiB

export interface CaptureDeviceLogsOptions {
  platform: Platform;
  outputPath: string;
  device?: string;
  maxLines?: number;
  maxBytes?: number;
  secretsToRedact?: string[];
  exec?: CommandExecutor;
}

export interface CaptureDeviceLogsResult {
  platform: Platform;
  outputPath: string;
  lineCount: number;
  byteLength: number;
  truncated: boolean;
}

function validatePositiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    !Number.isInteger(resolved) ||
    resolved <= 0
  ) {
    throw new Error(
      `Invalid ${name} (${String(value)}): must be a finite positive integer`,
    );
  }
  return resolved;
}

function sliceTailUtf8(
  content: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  const rawBuffer = Buffer.from(content, "utf-8");
  if (rawBuffer.length <= maxBytes) {
    return { content, truncated: false };
  }

  let start = rawBuffer.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte character.
  while (start < rawBuffer.length && (rawBuffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }

  const tail = rawBuffer.subarray(start).toString("utf-8");
  return {
    content: `...[truncated to last ${maxBytes} bytes]\n${tail}`,
    truncated: true,
  };
}

function countLines(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/**
 * Captures recent native device/simulator logs (Android logcat or iOS simctl log show),
 * truncates to the tail when exceeding maxBytes without splitting multi-byte UTF-8 sequences,
 * and writes the result to disk for post-failure diagnostics.
 */
export async function captureDeviceLogs(
  options: CaptureDeviceLogsOptions,
): Promise<CaptureDeviceLogsResult> {
  if (!options.outputPath || !options.outputPath.trim()) {
    throw new Error("Invalid outputPath: must be a non-empty file path");
  }

  const maxLines = validatePositiveInteger(
    options.maxLines,
    DEFAULT_LOG_MAX_LINES,
    "maxLines",
  );
  const maxBytes = validatePositiveInteger(
    options.maxBytes,
    DEFAULT_LOG_MAX_BYTES,
    "maxBytes",
  );
  const exec = options.exec ?? defaultExec;
  const secrets = options.secretsToRedact?.filter((s) => s.length > 0);

  const result =
    options.platform === "android"
      ? await execOrThrow(
          exec,
          "adb",
          [...adbDeviceArgs(options.device), "logcat", "-d", "-t", String(maxLines)],
          "Android device logcat capture",
          secrets,
        )
      : await execOrThrow(
          exec,
          "xcrun",
          [
            "simctl",
            "spawn",
            options.device ?? "booted",
            "log",
            "show",
            "--last",
            "2m",
            "--style",
            "compact",
          ],
          "iOS simulator log capture",
          secrets,
        );

  const redactedStdout =
    secrets && secrets.length > 0
      ? redactSecrets(result.stdout, secrets)
      : result.stdout;

  const { content: finalContent, truncated } = sliceTailUtf8(
    redactedStdout,
    maxBytes,
  );

  mkdirSync(dirname(options.outputPath), { recursive: true });
  writeFileSync(options.outputPath, finalContent, "utf-8");

  return {
    platform: options.platform,
    outputPath: options.outputPath,
    lineCount: countLines(finalContent),
    byteLength: Buffer.byteLength(finalContent, "utf-8"),
    truncated,
  };
}
