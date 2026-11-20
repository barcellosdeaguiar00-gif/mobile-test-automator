#!/usr/bin/env node
// Intentionally untested: thin CLI wiring (prompts + command dispatch) over
// modules (config/maestro/hoverfly) that carry the actual logic and tests.
import { Command } from "commander";
import { createInterface } from "node:readline/promises";
import { loadConfig, writeConfig, type Config } from "./config.js";
import { runMaestroFlow } from "./maestro.js";
import { HoverflyController } from "./hoverfly.js";

const CONFIG_PATH = "mobile-test-automator.config.json";

export async function initLogin(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const mode = (await rl.question("Login mode (api/ui): ")).trim().toLowerCase();
    if (mode !== "api" && mode !== "ui") {
      throw new Error(`Invalid mode "${mode}", expected "api" or "ui"`);
    }

    let login: Config["preflight"]["login"];
    if (mode === "api") {
      const endpoint = (await rl.question("Auth endpoint URL: ")).trim();
      const tokenPath = (await rl.question("JSON path to token/session in response (e.g. data.token): ")).trim();
      login = { mode, endpoint, tokenPath };
    } else {
      const flowPath = (await rl.question("Path to Maestro flow that performs the real UI login: ")).trim();
      login = { mode, flowPath };
    }

    writeConfig({ preflight: { login } }, CONFIG_PATH);
    console.log(`Wrote preflight.login config to ${CONFIG_PATH}`);
  } finally {
    rl.close();
  }
}

export async function run(flowPath: string, configPath?: string): Promise<{ passed: boolean }> {
  const config = loadConfig(configPath);
  void config; // preflight wiring (api/ui session capture) lands once the pre-flight module exists

  const hoverfly = new HoverflyController();
  await hoverfly.start();
  try {
    const result = await runMaestroFlow(flowPath);
    console.log(result.passed ? "PASS" : "FAIL");
    process.exitCode = result.passed ? 0 : 1;
    return { passed: result.passed };
  } finally {
    await hoverfly.stop();
  }
}

const program = new Command();
program.name("mobile-test-automator").description("AI-directed mobile test automation CLI (Maestro-based)");

const init = program.command("init").description("Interactive setup wizards");
init
  .command("login")
  .description("Configure the preflight login primitive (api or ui mode)")
  .action(initLogin);

program
  .command("run")
  .argument("<flowPath>", "Path to a Maestro flow file")
  .description("Run a Maestro flow and report pass/fail")
  .action(async (flowPath: string) => {
    await run(flowPath);
  });

// Only parse argv when run directly as the CLI, not when imported as a library (e.g. by action-entry.ts).
if (import.meta.url === `file://${process.argv[1]}`) {
  program.parseAsync(process.argv);
}
