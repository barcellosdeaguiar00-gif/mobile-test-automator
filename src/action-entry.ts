import * as core from "@actions/core";
import { run } from "./cli.js";

async function main(): Promise<void> {
  try {
    const flowPath = core.getInput("flow-path", { required: true });
    const configPath = core.getInput("config-path") || undefined;

    const { passed } = await run(flowPath, configPath);
    core.setOutput("passed", String(passed));
    if (!passed) {
      core.setFailed(`Maestro flow "${flowPath}" failed`);
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);
    core.setFailed(message);
  }
}

main();
