import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

/** Oldest release without known high/critical advisories (CVE-2025-54123, CVE-2026-144956). */
const MIN_HOVERFLY_VERSION = [1, 12, 17] as const;

/** True when `text` contains a Hoverfly version older than the minimum safe release. */
export function isVulnerableHoverflyVersion(text: string): boolean {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return false;
  for (const [i, min] of MIN_HOVERFLY_VERSION.entries()) {
    const actual = Number(match[i + 1]);
    if (actual !== min) return actual < min;
  }
  return false;
}

export const HOVERFLY_UPGRADE_HINT = `Upgrade Hoverfly to v${MIN_HOVERFLY_VERSION.join(".")} or newer: older releases allow remote code execution (CVE-2025-54123)`;

export interface HoverflyOptions {
  proxyPort?: number;
  adminPort?: number;
  binary?: string;
  /** CA used to sign intercepted HTTPS; without it Hoverfly uses its publicly known default. */
  caCertPath?: string;
  caKeyPath?: string;
  startupTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Controls a Hoverfly process in Spy mode: serves mapped simulations,
 * passes through to the real backend for everything else.
 */
export class HoverflyController {
  readonly proxyPort: number;
  readonly adminPort: number;
  private readonly binary: string;
  private readonly caArgs: string[];
  private readonly startupTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private process: ChildProcess | undefined;

  constructor(options: HoverflyOptions = {}) {
    this.proxyPort = options.proxyPort ?? 8500;
    this.adminPort = options.adminPort ?? 8888;
    this.binary = options.binary ?? "hoverfly";
    if (Boolean(options.caCertPath) !== Boolean(options.caKeyPath)) {
      throw new Error("Hoverfly CA requires both the certificate and the key path");
    }
    this.caArgs =
      options.caCertPath && options.caKeyPath
        ? ["-cert", options.caCertPath, "-key", options.caKeyPath]
        : [];
    this.startupTimeoutMs = options.startupTimeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async start(): Promise<void> {
    if (this.process) {
      throw new Error("HoverflyController is already started");
    }

    const child = spawn(this.binary, [
      "-spy",
      "-pp",
      String(this.proxyPort),
      "-ap",
      String(this.adminPort),
      ...this.caArgs,
    ]);
    this.process = child;

    let stderr = "";
    // Hoverfly logs fatal startup errors, such as a port already in use, to stdout.
    let lastLog = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      lastLog = chunk.toString().trim().split("\n").at(-1) || lastLog;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    let aborted = false;

    const spawnError = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        aborted = true;
        reject(err);
      });
      child.once("close", (code, signal) => {
        aborted = true;
        const reason =
          signal !== null ? `signal ${signal}` : `code ${code ?? "unknown"}`;
        const detail = stripVTControlCharacters(stderr.trim() || lastLog);
        reject(
          new Error(`hoverfly exited early with ${reason}${detail ? `: ${detail}` : ""}`),
        );
      });
    });
    // Prevent unhandled rejection if healthCheck settles first.
    spawnError.catch(() => {});

    const healthCheck = (async () => {
      const deadline = Date.now() + this.startupTimeoutMs;
      let lastError: unknown;
      while (!aborted && Date.now() < deadline) {
        try {
          const res = await this.fetchImpl(
            `http://localhost:${this.adminPort}/api/health`,
            { signal: AbortSignal.timeout(1000) },
          );
          if (res.ok) return;
          lastError = new Error(`health check returned status ${res.status}`);
        } catch (err) {
          lastError = err;
        }
        if (aborted) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (aborted) return;
      throw new Error(
        `hoverfly did not become healthy within ${this.startupTimeoutMs}ms on admin port ${this.adminPort}: ${String(lastError)}`,
      );
    })();

    try {
      await Promise.race([healthCheck, spawnError]);
      await this.assertSafeVersion();
    } catch (err) {
      aborted = true;
      await this.stop();
      throw err;
    }
  }

  private async assertSafeVersion(): Promise<void> {
    const res = await this.fetchImpl(
      `http://localhost:${this.adminPort}/api/v2/hoverfly/version`,
      { signal: AbortSignal.timeout(1000) },
    );
    const version = await res.text();
    if (isVulnerableHoverflyVersion(version)) {
      throw new Error(`Refusing to run Hoverfly ${version.trim()}. ${HOVERFLY_UPGRADE_HINT}`);
    }
  }

  async stop(): Promise<void> {
    const child = this.process;
    if (!child) return;

    if (child.exitCode !== null || child.signalCode !== null) {
      this.process = undefined;
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });

    this.process = undefined;
  }

  async setSimulation(simulation: unknown): Promise<void> {
    const res = await this.fetchImpl(
      `http://localhost:${this.adminPort}/api/v2/simulation`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(simulation),
      },
    );
    if (!res.ok) {
      throw new Error(
        `failed to set simulation: ${res.status} ${res.statusText} - ${await res.text()}`,
      );
    }
  }

  async loadSimulationFile(filePath: string): Promise<void> {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf-8");
    } catch (err) {
      throw new Error(
        `Failed to read Hoverfly simulation file "${filePath}": ${(err as Error).message}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Failed to parse Hoverfly simulation file "${filePath}" as JSON: ${(err as Error).message}`,
      );
    }

    await this.setSimulation(parsed);
  }

  async clearSimulation(): Promise<void> {
    const res = await this.fetchImpl(
      `http://localhost:${this.adminPort}/api/v2/simulation`,
      {
        method: "DELETE",
      },
    );
    if (!res.ok) {
      throw new Error(
        `failed to clear simulation: ${res.status} ${res.statusText} - ${await res.text()}`,
      );
    }
  }
}
