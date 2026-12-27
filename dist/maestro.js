import { spawn } from "node:child_process";
/** GitHub kills a cancelled job after about 10 s, and cleanup and redaction must run before that. */
const KILL_AFTER_MS = 5_000;
export function buildMaestroArgs(flowPath, options) {
    const args = [];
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
export async function runMaestroFlow(flowPath, options, binary = "maestro") {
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
        let killTimer;
        const onAbort = () => {
            child.kill("SIGTERM");
            killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("exit", () => {
            clearTimeout(killTimer);
            signal?.removeEventListener("abort", onAbort);
            if (signal?.aborted)
                reject(signal.reason);
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk) => {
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
