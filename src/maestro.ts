import { spawn } from "node:child_process";

export type MaestroResult = {
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

export async function runMaestroFlow(
  flowPath: string,
  options?: { env?: Record<string, string> },
  binary = "maestro",
): Promise<MaestroResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["test", flowPath], {
      env: options?.env ? { ...process.env, ...options.env } : process.env,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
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
