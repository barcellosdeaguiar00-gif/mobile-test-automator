import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

export interface HoverflyOptions {
  proxyPort?: number;
  adminPort?: number;
  binary?: string;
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
  private readonly startupTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private process: ChildProcess | undefined;

  constructor(options: HoverflyOptions = {}) {
    this.proxyPort = options.proxyPort ?? 8500;
    this.adminPort = options.adminPort ?? 8888;
    this.binary = options.binary ?? "hoverfly";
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
    ]);
    this.process = child;

    let stderr = "";
    child.stdout?.on("data", () => {});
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
        reject(
          new Error(
            `hoverfly exited early with ${reason}${stderr ? `: ${stderr.trim()}` : ""}`,
          ),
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
    } catch (err) {
      aborted = true;
      await this.stop();
      throw err;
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
