import { spawn, type ChildProcess } from "node:child_process";

export interface HoverflyOptions {
  proxyPort?: number;
  adminPort?: number;
  binary?: string;
}

/**
 * Controls a Hoverfly process in Spy mode: serves mapped simulations,
 * passes through to the real backend for everything else.
 */
export class HoverflyController {
  private readonly proxyPort: number;
  private readonly adminPort: number;
  private readonly binary: string;
  private process: ChildProcess | undefined;

  constructor(options: HoverflyOptions = {}) {
    this.proxyPort = options.proxyPort ?? 8500;
    this.adminPort = options.adminPort ?? 8888;
    this.binary = options.binary ?? "hoverfly";
  }

  async start(): Promise<void> {
    const child = spawn(this.binary, [
      "-spy",
      "-pp",
      String(this.proxyPort),
      "-ap",
      String(this.adminPort),
    ]);
    this.process = child;

    // Capture output so it isn't silently lost, without exposing it further.
    let stderr = "";
    child.stdout?.on("data", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const spawnError = new Promise<never>((_, reject) => {
      child.once("error", (err) => reject(err));
      child.once("exit", (code) => {
        if (code !== null && code !== 0) {
          reject(
            new Error(
              `hoverfly exited early with code ${code}${stderr ? `: ${stderr}` : ""}`,
            ),
          );
        }
      });
    });

    const healthCheck = (async () => {
      const deadline = Date.now() + 5000;
      let lastError: unknown;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://localhost:${this.adminPort}/api/health`);
          if (res.ok) return;
          lastError = new Error(`health check returned status ${res.status}`);
        } catch (err) {
          lastError = err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(
        `hoverfly did not become healthy within 5s on admin port ${this.adminPort}: ${String(lastError)}`,
      );
    })();

    await Promise.race([healthCheck, spawnError]);
  }

  async stop(): Promise<void> {
    const child = this.process;
    if (!child) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });

    this.process = undefined;
  }

  async setSimulation(simulation: unknown): Promise<void> {
    const res = await fetch(`http://localhost:${this.adminPort}/api/v2/simulation`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(simulation),
    });
    if (!res.ok) {
      throw new Error(
        `failed to set simulation: ${res.status} ${res.statusText} - ${await res.text()}`,
      );
    }
  }

  async clearSimulation(): Promise<void> {
    const res = await fetch(`http://localhost:${this.adminPort}/api/v2/simulation`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw new Error(
        `failed to clear simulation: ${res.status} ${res.statusText} - ${await res.text()}`,
      );
    }
  }
}
