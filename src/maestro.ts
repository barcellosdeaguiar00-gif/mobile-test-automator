import { spawn } from "node:child_process";
import type { Platform } from "./device.js";

/** GitHub kills a cancelled job after about 10 s, and cleanup and redaction must run before that. */
const KILL_AFTER_MS = 5_000;

export type MaestroResult = {
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

export interface MaestroRunOptions {
  /** Flow environment variables passed both as `-e KEY=VALUE` flags and child process env. */
  env?: Record<string, string>;
  /** Without a device, Maestro takes the first one of this platform, or of any platform when unset. */
  platform?: Platform;
  /** Target Android serial or iOS Simulator UDID (`maestro --device <id> test ...`). */
  device?: string;
  /** Path to write a JUnit XML report (`--format junit --output <path>`). */
  junitOutput?: string;
  /** Directory to save Maestro debug logs and failure screenshots (`--debug-output <dir>`). */
  debugOutput?: string;
  /** Only run flows matching these Maestro tags (`--include-tags`). */
  includeTags?: string[];
  /** Skip flows matching these Maestro tags (`--exclude-tags`). */
  excludeTags?: string[];
  /** Aborting it terminates Maestro and rejects the run once Maestro has exited. */
  signal?: AbortSignal;
}

export function buildMaestroArgs(
  flowPath: string,
  options?: MaestroRunOptions,
): string[] {
  const args: string[] = [];

  if (options?.platform) {
    args.push("--platform", options.platform);
  }

  if (options?.device) {
    args.push("--device", options.device);
  }

  args.push("test");

  if (options?.junitOutput) {
    args.push("--format", "junit", "--output", options.junitOutput);
  }

  if (options?.debugOutput) {
    args.push("--debug-output", options.debugOutput);
  }

  if (options?.includeTags && options.includeTags.length > 0) {
    args.push("--include-tags", options.includeTags.join(","));
  }

  if (options?.excludeTags && options.excludeTags.length > 0) {
    args.push("--exclude-tags", options.excludeTags.join(","));
  }

  if (options?.env) {
    for (const [key, value] of Object.entries(options.env)) {
      args.push("-e", `${key}=${value}`);
    }
  }

  args.push(flowPath);
  return args;
}

export async function runMaestroFlow(
  flowPath: string,
  options?: MaestroRunOptions,
  binary = "maestro",
): Promise<MaestroResult> {
  const args = buildMaestroArgs(flowPath, options);

  const signal = options?.signal;
  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      // The "new version" box is longer than the report excerpt and pushes the real error out of it.
      env: { MAESTRO_DISABLE_UPDATE_CHECK: "true", ...process.env, ...options?.env },
    });

    // Not spawn's own `signal` option: it rejects while Maestro is still writing artifacts,
    // so they would be redacted too early.
    let killTimer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("exit", () => {
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(signal.reason);
    });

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
      resolve({
        passed: exitCode === 0,
        exitCode: exitCode ?? 1,
        stdout,
        stderr,
      });
    });
  });
}
