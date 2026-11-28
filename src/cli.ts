#!/usr/bin/env node
import { Command } from "commander";
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { loadConfig, writeConfig, type Config, type LoginConfig } from "./config.js";
import {
  createProviderFromConfig,
  type AiProviderName,
  type LlmProvider,
} from "./ai/provider.js";
import { generateMaestroFlow, type GenerateFlowResult } from "./ai/generate.js";
import { triageFailure, type TriageResult } from "./ai/triage.js";
import {
  clearAndroidProxy,
  setAndroidProxy,
  trustCaCert,
  type Platform,
} from "./device.js";
import { HoverflyController, type HoverflyOptions } from "./hoverfly.js";
import {
  runMaestroFlow,
  type MaestroResult,
  type MaestroRunOptions,
} from "./maestro.js";
import {
  runPreflight,
  redactSecrets,
  type PreflightDependencies,
} from "./preflight.js";

const DEFAULT_CONFIG_PATH = "mobile-test-automator.config.json";

export interface RunOptions {
  configPath?: string;
  simulationPath?: string;
  platform?: Platform;
  device?: string;
  junitOutput?: string;
  debugOutput?: string;
  includeTags?: string[];
  excludeTags?: string[];
  skipHoverfly?: boolean;
  skipPreflight?: boolean;
  androidProxy?: boolean;
  /** Suppress forwarding Maestro stdout/stderr (useful in unit tests). */
  quiet?: boolean;
}

export interface RunDependencies {
  createHoverfly?: (
    options: HoverflyOptions,
  ) => Pick<HoverflyController, "start" | "stop" | "loadSimulationFile" | "proxyPort">;
  runPreflightFn?: typeof runPreflight;
  runMaestroFn?: (
    flowPath: string,
    options?: MaestroRunOptions,
    binary?: string,
  ) => Promise<MaestroResult>;
  preflightDeps?: PreflightDependencies;
  setAndroidProxyFn?: typeof setAndroidProxy;
  clearAndroidProxyFn?: typeof clearAndroidProxy;
}

export interface GenerateCommandOptions {
  appId: string;
  story: string;
  screenshotPath?: string;
  hierarchyPath?: string;
  exampleFlowPath?: string;
  preflightEnvVar?: string;
  outputPath?: string;
  maxAttempts?: number;
  configPath?: string;
  provider?: AiProviderName;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  /** Suppress writing YAML or status messages to stdout (useful in unit tests). */
  quiet?: boolean;
}

export interface GenerateCommandDependencies {
  createProvider?: typeof createProviderFromConfig;
  generateFn?: typeof generateMaestroFlow;
}

export interface TriageCommandOptions {
  flowPath: string;
  debugDir?: string;
  beforeScreenshotPath?: string;
  afterScreenshotPath?: string;
  beforeHierarchyPath?: string;
  afterHierarchyPath?: string;
  junitPath?: string;
  outputPath?: string;
  jsonOutputPath?: string;
  secretsToRedact?: string[];
  configPath?: string;
  provider?: AiProviderName;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  /** Suppress writing Markdown or status messages to stdout (useful in unit tests). */
  quiet?: boolean;
}

export interface TriageCommandDependencies {
  createProvider?: typeof createProviderFromConfig;
  triageFn?: typeof triageFailure;
  env?: NodeJS.ProcessEnv;
}

function loadOptionalConfig(configPath?: string): Config {
  if (configPath) {
    return loadConfig(configPath);
  }
  if (existsSync(DEFAULT_CONFIG_PATH)) {
    return loadConfig(DEFAULT_CONFIG_PATH);
  }
  return {};
}

function parseAiProvider(provider: string | undefined): AiProviderName | undefined {
  if (provider === undefined) return undefined;
  if (provider === "anthropic" || provider === "openai") {
    return provider;
  }
  throw new Error(
    `Invalid AI provider "${provider}", expected "anthropic" or "openai"`,
  );
}

function createConfiguredAiProvider(
  options: {
    provider?: AiProviderName;
    model?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
  },
  config: Config,
  createProvider: typeof createProviderFromConfig = createProviderFromConfig,
): LlmProvider {
  const providerOverride = parseAiProvider(options.provider);
  return createProvider({
    provider: providerOverride ?? config.ai?.provider,
    model: options.model ?? config.ai?.model,
    apiKeyEnv: options.apiKeyEnv ?? config.ai?.apiKeyEnv,
    baseUrl: options.baseUrl ?? config.ai?.baseUrl,
  });
}

function parsePositiveInt(value: string, optionName: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${optionName} "${value}", expected a positive integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${optionName} "${value}", expected a positive integer`);
  }
  return parsed;
}

export async function initLogin(configPath = DEFAULT_CONFIG_PATH): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const mode = (await rl.question("Login mode (api/ui): ")).trim().toLowerCase();
    if (mode !== "api" && mode !== "ui") {
      throw new Error(`Invalid mode "${mode}", expected "api" or "ui"`);
    }

    let login: LoginConfig;
    if (mode === "api") {
      const endpoint = (await rl.question("Auth endpoint URL: ")).trim();
      const tokenPath = (
        await rl.question("JSON path to token/session in response (e.g. data.token): ")
      ).trim();
      const bodyRaw = (
        await rl.question(
          'Optional JSON request body (supports ${ENV_VAR}, leave blank for none): ',
        )
      ).trim();
      const envVar = (
        await rl.question("Maestro env var name for token [PREFLIGHT_TOKEN]: ")
      ).trim();
      const deepLinkUrl = (
        await rl.question(
          'Optional deep link URL template (e.g. myapp://login?token=${token}, leave blank for env-only): ',
        )
      ).trim();

      let body: Record<string, unknown> | undefined;
      if (bodyRaw) {
        const parsed: unknown = JSON.parse(bodyRaw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Request body must be a JSON object");
        }
        body = parsed as Record<string, unknown>;
      }

      let inject: Extract<LoginConfig, { mode: "api" }>["inject"];
      if (deepLinkUrl) {
        const platform = (
          await rl.question(
            "Deep link target platform (android/ios, leave blank to choose via --platform at runtime): ",
          )
        )
          .trim()
          .toLowerCase();
        if (platform !== "" && platform !== "android" && platform !== "ios") {
          throw new Error(`Invalid platform "${platform}", expected "android", "ios", or blank`);
        }
        inject = {
          method: "deeplink",
          urlTemplate: deepLinkUrl,
          ...(platform ? { platform } : {}),
        };
      }

      login = {
        mode,
        endpoint,
        tokenPath,
        ...(body ? { body } : {}),
        ...(envVar ? { envVar } : {}),
        ...(inject ? { inject } : {}),
      };
    } else {
      const flowPath = (
        await rl.question("Path to Maestro flow that performs the real UI login: ")
      ).trim();
      login = { mode, flowPath };
    }

    let existing: Config = {};
    if (existsSync(configPath)) {
      try {
        existing = loadConfig(configPath);
      } catch (err) {
        throw new Error(
          `Existing config at "${configPath}" is invalid and would be overwritten (${(err as Error).message}). Fix or remove it before re-running "init login".`,
        );
      }
    }

    writeConfig({ ...existing, preflight: { login } }, configPath);
    console.log(`Wrote preflight.login config to ${configPath}`);
  } finally {
    rl.close();
  }
}

export async function run(
  flowPath: string,
  configPathOrOptions?: string | RunOptions,
  deps: RunDependencies = {},
): Promise<{ passed: boolean }> {
  const options: RunOptions =
    typeof configPathOrOptions === "string"
      ? { configPath: configPathOrOptions }
      : (configPathOrOptions ?? {});

  const config = loadOptionalConfig(options.configPath);

  // 1. Pre-flight runs BEFORE Hoverfly starts so auth always hits the real backend directly.
  let preflightEnv: Record<string, string> = {};
  const secretsToRedact: string[] = [];
  if (!options.skipPreflight && config.preflight) {
    const runPreflightFn = deps.runPreflightFn ?? runPreflight;
    const preflightResult = await runPreflightFn(config.preflight, {
      device: options.device,
      platform: options.platform,
      ...deps.preflightDeps,
    });
    preflightEnv = preflightResult.env;
    if (preflightResult.token) {
      secretsToRedact.push(preflightResult.token);
    }
    secretsToRedact.push(...Object.values(preflightEnv));
  }

  // 2. Start Hoverfly in Spy mode (unless explicitly disabled) and load simulation if configured.
  const hoverflyEnabled =
    !options.skipHoverfly && config.hoverfly?.enabled !== false;
  const manageAndroidProxy =
    hoverflyEnabled && (options.androidProxy ?? config.hoverfly?.androidProxy ?? false);

  let hoverfly:
    | Pick<HoverflyController, "start" | "stop" | "loadSimulationFile" | "proxyPort">
    | undefined;
  let proxyConfigured = false;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (proxyConfigured) {
      const clearProxyFn = deps.clearAndroidProxyFn ?? clearAndroidProxy;
      try {
        await clearProxyFn({ device: options.device });
      } catch {
        // Best-effort cleanup so Hoverfly still stops.
      }
    }
    if (hoverfly) {
      await hoverfly.stop();
    }
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    void cleanup().finally(() => {
      process.exitCode = signal === "SIGINT" ? 130 : 143;
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (hoverflyEnabled) {
      const createHoverfly =
        deps.createHoverfly ?? ((opts: HoverflyOptions) => new HoverflyController(opts));
      hoverfly = createHoverfly({
        proxyPort: config.hoverfly?.proxyPort,
        adminPort: config.hoverfly?.adminPort,
      });
      await hoverfly.start();
    }

    const simulationPath =
      options.simulationPath ?? config.hoverfly?.simulationPath;
    if (hoverfly && simulationPath) {
      await hoverfly.loadSimulationFile(simulationPath);
    }

    if (hoverfly && manageAndroidProxy) {
      const setProxyFn = deps.setAndroidProxyFn ?? setAndroidProxy;
      await setProxyFn({ port: hoverfly.proxyPort, device: options.device });
      proxyConfigured = true;
    }

    const runMaestroFn = deps.runMaestroFn ?? runMaestroFlow;
    const result = await runMaestroFn(flowPath, {
      env: Object.keys(preflightEnv).length > 0 ? preflightEnv : undefined,
      device: options.device,
      junitOutput: options.junitOutput,
      debugOutput: options.debugOutput,
      includeTags: options.includeTags,
      excludeTags: options.excludeTags,
    });

    if (!options.quiet) {
      if (result.stdout) {
        process.stdout.write(redactSecrets(result.stdout, secretsToRedact));
      }
      if (result.stderr) {
        process.stderr.write(redactSecrets(result.stderr, secretsToRedact));
      }
      console.log(result.passed ? "PASS" : "FAIL");
    }
    return { passed: result.passed };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

function splitTags(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const tags = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return tags.length > 0 ? tags : undefined;
}

export async function generateCommand(
  options: GenerateCommandOptions,
  deps: GenerateCommandDependencies = {},
): Promise<GenerateFlowResult> {
  const config = loadOptionalConfig(options.configPath);
  const configPreflightEnvVar =
    config.preflight?.login.mode === "api"
      ? config.preflight.login.envVar
      : undefined;

  const provider = createConfiguredAiProvider(
    options,
    config,
    deps.createProvider,
  );
  const generateFn = deps.generateFn ?? generateMaestroFlow;

  const result = await generateFn(
    {
      appId: options.appId,
      story: options.story,
      screenshotPath: options.screenshotPath,
      hierarchyPath: options.hierarchyPath,
      exampleFlowPath: options.exampleFlowPath,
      preflightEnvVar: options.preflightEnvVar ?? configPreflightEnvVar,
      outputPath: options.outputPath,
      maxAttempts: options.maxAttempts,
    },
    provider,
  );

  if (!options.quiet) {
    if (options.outputPath) {
      console.log(
        `Wrote Maestro flow to ${result.outputPath ?? options.outputPath} (${result.provider}/${result.model}, ${result.attempts} attempt(s))`,
      );
    } else {
      process.stdout.write(`${result.yaml}\n`);
    }
  }

  return result;
}

function collectConfiguredSecrets(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const secretValues = new Set<string>();
  const envVarNames = new Set<string>();

  if (config.preflight?.login.mode === "api") {
    envVarNames.add(config.preflight.login.envVar ?? "PREFLIGHT_TOKEN");
    const serialized = JSON.stringify({
      endpoint: config.preflight.login.endpoint,
      headers: config.preflight.login.headers,
      body: config.preflight.login.body,
    });
    for (const match of serialized.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      if (match[1]) envVarNames.add(match[1]);
    }
  } else if (config.preflight?.login.mode === "ui" && config.preflight.login.env) {
    for (const [k, v] of Object.entries(config.preflight.login.env)) {
      envVarNames.add(k);
      for (const match of v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
        if (match[1]) envVarNames.add(match[1]);
      }
    }
  }

  for (const name of envVarNames) {
    const val = env[name];
    if (val && val.trim().length > 0) {
      secretValues.add(val);
    }
  }

  return [...secretValues];
}

export async function triageCommand(
  options: TriageCommandOptions,
  deps: TriageCommandDependencies = {},
): Promise<TriageResult> {
  const config = loadOptionalConfig(options.configPath);
  const provider = createConfiguredAiProvider(
    options,
    config,
    deps.createProvider,
  );
  const triageFn = deps.triageFn ?? triageFailure;
  const secretsToRedact = [
    ...new Set([
      ...collectConfiguredSecrets(config, deps.env),
      ...(options.secretsToRedact ?? []),
    ]),
  ];

  const result = await triageFn(
    {
      flowPath: options.flowPath,
      debugDir: options.debugDir,
      beforeScreenshotPath: options.beforeScreenshotPath,
      afterScreenshotPath: options.afterScreenshotPath,
      beforeHierarchyPath: options.beforeHierarchyPath,
      afterHierarchyPath: options.afterHierarchyPath,
      junitPath: options.junitPath,
      outputPath: options.outputPath,
      jsonOutputPath: options.jsonOutputPath,
      ...(secretsToRedact.length > 0 ? { secretsToRedact } : {}),
    },
    provider,
  );

  if (!options.quiet) {
    if (options.outputPath) {
      console.log(
        `Triage classification: ${result.report.classification} (${result.report.confidence}) — wrote ${result.outputPath ?? options.outputPath}`,
      );
    } else {
      process.stdout.write(result.markdown);
    }
  }

  return result;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("mobile-test-automator")
    .description("AI-directed mobile test automation CLI (Maestro-based)");

  const init = program.command("init").description("Interactive setup wizards");
  init
    .command("login")
    .description("Configure the preflight login primitive (api or ui mode)")
    .option("-c, --config <path>", "Config file path", DEFAULT_CONFIG_PATH)
    .action(async (opts: { config: string }) => {
      await initLogin(opts.config);
    });

  program
    .command("run")
    .argument("<flowPath>", "Path to a Maestro flow file or directory")
    .option("-c, --config <path>", "Path to mobile-test-automator config file")
    .option("-s, --simulation <path>", "Path to Hoverfly simulation JSON file")
    .option("-p, --platform <platform>", "Target platform (android or ios)")
    .option("-d, --device <id>", "Target Android serial or iOS Simulator UDID")
    .option("--junit <path>", "Write JUnit XML report to path")
    .option("--debug-output <dir>", "Write Maestro debug logs and screenshots to dir")
    .option("--include-tags <tags>", "Comma-separated Maestro tags to include")
    .option("--exclude-tags <tags>", "Comma-separated Maestro tags to exclude")
    .option("--android-proxy", "Route Android emulator HTTP proxy through Hoverfly after preflight")
    .option("--no-hoverfly", "Skip starting Hoverfly proxy")
    .option("--no-preflight", "Skip preflight login step")
    .description("Run a Maestro flow with preflight login and Hoverfly Spy mocking")
    .action(
      async (
        flowPath: string,
        opts: {
          config?: string;
          simulation?: string;
          platform?: string;
          device?: string;
          junit?: string;
          debugOutput?: string;
          includeTags?: string;
          excludeTags?: string;
          androidProxy?: boolean;
          hoverfly: boolean;
          preflight: boolean;
        },
      ) => {
        if (opts.platform && opts.platform !== "android" && opts.platform !== "ios") {
          throw new Error(
            `Invalid platform "${opts.platform}", expected "android" or "ios"`,
          );
        }
        const { passed } = await run(flowPath, {
          configPath: opts.config,
          simulationPath: opts.simulation,
          platform: opts.platform as Platform | undefined,
          device: opts.device,
          junitOutput: opts.junit,
          debugOutput: opts.debugOutput,
          includeTags: splitTags(opts.includeTags),
          excludeTags: splitTags(opts.excludeTags),
          androidProxy: opts.androidProxy,
          skipHoverfly: !opts.hoverfly,
          skipPreflight: !opts.preflight,
        });
        process.exitCode = passed ? 0 : 1;
      },
    );

  const device = program
    .command("device")
    .description("Android emulator & iOS Simulator helpers (CA cert, proxy)");

  device
    .command("trust-cert")
    .requiredOption("-p, --platform <platform>", "Target platform (android or ios)")
    .requiredOption("--cert <path>", "Path to root CA PEM certificate (e.g. Hoverfly CA)")
    .option("-d, --device <id>", "Target Android serial or iOS Simulator UDID")
    .description("Install a proxy root CA certificate on an Android emulator or iOS Simulator")
    .action(async (opts: { platform: string; cert: string; device?: string }) => {
      if (opts.platform !== "android" && opts.platform !== "ios") {
        throw new Error(`Invalid platform "${opts.platform}", expected "android" or "ios"`);
      }
      const res = await trustCaCert({
        platform: opts.platform as Platform,
        certPath: opts.cert,
        device: opts.device,
      });
      console.log(`Installed root CA on ${res.platform} (${res.target})`);
    });

  device
    .command("proxy-set")
    .option("--host <host>", "Proxy host reachable from Android emulator", "10.0.2.2")
    .option("--port <port>", "Proxy port", "8500")
    .option("-d, --device <id>", "Target Android serial")
    .description("Configure global HTTP proxy on an Android emulator")
    .action(async (opts: { host: string; port: string; device?: string }) => {
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port "${opts.port}"`);
      }
      await setAndroidProxy({ host: opts.host, port, device: opts.device });
      console.log(`Configured Android HTTP proxy to ${opts.host}:${port}`);
    });

  device
    .command("proxy-clear")
    .option("-d, --device <id>", "Target Android serial")
    .description("Clear global HTTP proxy on an Android emulator")
    .action(async (opts: { device?: string }) => {
      await clearAndroidProxy({ device: opts.device });
      console.log("Cleared Android HTTP proxy");
    });

  program
    .command("generate")
    .requiredOption("--app-id <id>", "Target application ID (packageName or bundleId)")
    .requiredOption(
      "--story <textOrFile>",
      "User story or acceptance criteria (prefix with @ to read from file)",
    )
    .option("--screenshot <path>", "Path to screen screenshot (.png, .jpg, .jpeg, .webp, .gif)")
    .option("--hierarchy <path>", "Path to accessibility hierarchy dump")
    .option("--example <path>", "Path to reference Maestro YAML flow example")
    .option("--preflight-env <name>", "Environment variable name for preflight auth token")
    .option("-o, --out <path>", "Write generated Maestro YAML flow to path")
    .option("-c, --config <path>", "Path to mobile-test-automator config file")
    .option("--provider <provider>", "AI provider (anthropic or openai)")
    .option("--model <model>", "Override LLM model name")
    .option("--api-key-env <envVar>", "Override environment variable holding API key")
    .option("--base-url <url>", "Override LLM API base URL")
    .option("--max-attempts <n>", "Maximum generation + repair attempts (positive integer)")
    .description("Offline AI generation of a deterministic Maestro YAML flow for PR review")
    .action(
      async (opts: {
        appId: string;
        story: string;
        screenshot?: string;
        hierarchy?: string;
        example?: string;
        preflightEnv?: string;
        out?: string;
        config?: string;
        provider?: string;
        model?: string;
        apiKeyEnv?: string;
        baseUrl?: string;
        maxAttempts?: string;
      }) => {
        const maxAttempts =
          opts.maxAttempts !== undefined
            ? parsePositiveInt(opts.maxAttempts, "--max-attempts")
            : undefined;
        await generateCommand({
          appId: opts.appId,
          story: opts.story,
          screenshotPath: opts.screenshot,
          hierarchyPath: opts.hierarchy,
          exampleFlowPath: opts.example,
          preflightEnvVar: opts.preflightEnv,
          outputPath: opts.out,
          configPath: opts.config,
          provider: opts.provider as AiProviderName | undefined,
          model: opts.model,
          apiKeyEnv: opts.apiKeyEnv,
          baseUrl: opts.baseUrl,
          maxAttempts,
        });
      },
    );

  program
    .command("triage")
    .requiredOption("-f, --flow <flowPath>", "Path to failed Maestro YAML flow")
    .option("--debug-dir <dir>", "Path to Maestro --debug-output directory")
    .option("--before-screenshot <path>", "Path to pre-failure screenshot")
    .option("--after-screenshot <path>", "Path to post-failure screenshot")
    .option("--before-hierarchy <path>", "Path to pre-failure UI hierarchy dump")
    .option("--after-hierarchy <path>", "Path to post-failure UI hierarchy dump")
    .option("--junit <path>", "Path to JUnit XML report")
    .option("-o, --out <path>", "Write Markdown triage report to path")
    .option("--json-out <path>", "Write structured JSON triage report to path")
    .option("-c, --config <path>", "Path to mobile-test-automator config file")
    .option("--provider <provider>", "AI provider (anthropic or openai)")
    .option("--model <model>", "Override LLM model name")
    .option("--api-key-env <envVar>", "Override environment variable holding API key")
    .option("--base-url <url>", "Override LLM API base URL")
    .description("Async post-failure AI triage of a failed Maestro flow and debug artifacts")
    .action(
      async (opts: {
        flow: string;
        debugDir?: string;
        beforeScreenshot?: string;
        afterScreenshot?: string;
        beforeHierarchy?: string;
        afterHierarchy?: string;
        junit?: string;
        out?: string;
        jsonOut?: string;
        config?: string;
        provider?: string;
        model?: string;
        apiKeyEnv?: string;
        baseUrl?: string;
      }) => {
        await triageCommand({
          flowPath: opts.flow,
          debugDir: opts.debugDir,
          beforeScreenshotPath: opts.beforeScreenshot,
          afterScreenshotPath: opts.afterScreenshot,
          beforeHierarchyPath: opts.beforeHierarchy,
          afterHierarchyPath: opts.afterHierarchy,
          junitPath: opts.junit,
          outputPath: opts.out,
          jsonOutputPath: opts.jsonOut,
          configPath: opts.config,
          provider: opts.provider as AiProviderName | undefined,
          model: opts.model,
          apiKeyEnv: opts.apiKeyEnv,
          baseUrl: opts.baseUrl,
        });
      },
    );

  return program;
}

function isDirectExecution(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
}

// Only parse argv when run directly as the CLI, not when imported as a library (e.g. by action-entry.ts).
if (isDirectExecution()) {
  const program = buildProgram();
  program.parseAsync(process.argv);
}
