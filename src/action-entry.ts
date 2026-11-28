import * as core from "@actions/core";
import { run } from "./cli.js";
import type { Platform } from "./device.js";

function optionalBooleanInput(name: string): boolean | undefined {
  const raw = core.getInput(name).trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid boolean value "${raw}" for input "${name}"`);
}

function splitTags(value: string): string[] | undefined {
  const tags = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return tags.length > 0 ? tags : undefined;
}

async function main(): Promise<void> {
  try {
    const flowPath = core.getInput("flow-path", { required: true });
    const configPath = core.getInput("config-path") || undefined;
    const simulationPath = core.getInput("simulation-path") || undefined;
    const platformRaw = core.getInput("platform").trim().toLowerCase();
    if (platformRaw && platformRaw !== "android" && platformRaw !== "ios") {
      throw new Error(
        `Invalid platform "${platformRaw}", expected "android" or "ios"`,
      );
    }
    const platform = (platformRaw || undefined) as Platform | undefined;
    const device = core.getInput("device") || undefined;
    const junitOutput = core.getInput("junit-output") || undefined;
    const debugOutput = core.getInput("debug-output") || undefined;
    const includeTags = splitTags(core.getInput("include-tags"));
    const excludeTags = splitTags(core.getInput("exclude-tags"));
    const skipHoverfly = optionalBooleanInput("skip-hoverfly");
    const skipPreflight = optionalBooleanInput("skip-preflight");
    const androidProxy = optionalBooleanInput("android-proxy");

    const { passed } = await run(flowPath, {
      configPath,
      simulationPath,
      platform,
      device,
      junitOutput,
      debugOutput,
      includeTags,
      excludeTags,
      skipHoverfly,
      skipPreflight,
      androidProxy,
    });
    core.setOutput("passed", String(passed));
    if (!passed) {
      core.setFailed(`Maestro flow "${flowPath}" failed`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    core.setFailed(message);
  }
}

main();
