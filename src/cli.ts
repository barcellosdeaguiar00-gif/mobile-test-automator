#!/usr/bin/env node
import { constants } from "node:os";
import { Command } from "commander";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { loadConfig, writeConfig, type Config, type LoginConfig } from "./config.js";
import {
  createProviderFromConfig,
  getErrorMessage,
  type AiProviderName,
  type LlmProvider,
} from "./ai/provider.js";
import { generateMaestroFlow, type GenerateFlowResult } from "./ai/generate.js";
import {
  collectDebugArtifacts,
  triageFailure,
  type TriageResult,
} from "./ai/triage.js";
import {
  captureDeviceLogs,
  clearAndroidProxy,
  clearMacProxy,
  setAndroidProxy,
  setMacProxy,
  type MacProxyState,
  trustCaCert,
  type Platform,
} from "./device.js";
import {
  formatDoctorReport,
  runDoctor,
  type DoctorOptions,
  type DoctorReport,
} from "./doctor.js";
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
import {
  createTailExcerpt,
  executionReportSchema,
  readJunitReport,
  redactArtifactFiles,
  redactExecutionReport,
  writeExecutionReport,
  type ExecutionReport,
  type JunitTestSummary,
} from "./report.js";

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
  iosProxy?: boolean;
  iosNetworkService?: string;
  hoverflyCertPath?: string;
  hoverflyKeyPath?: string;
  reportPath?: string;
  reportJsonPath?: string;
  triageOnFailure?: boolean;
  captureDeviceLogs?: boolean;
  stepSummaryPath?: string;
  aiProvider?: AiProviderName;
  aiModel?: string;
  aiApiKeyEnv?: string;
  aiBaseUrl?: string;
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
  setMacProxyFn?: (
    ...args: Parameters<typeof setMacProxy>
  ) => Promise<MacProxyState | void>;
  clearMacProxyFn?: typeof clearMacProxy;
  captureDeviceLogsFn?: typeof captureDeviceLogs;
  createProvider?: typeof createProviderFromConfig;
  triageFn?: typeof triageFailure;
  env?: NodeJS.ProcessEnv;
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
    env?: NodeJS.ProcessEnv;
  },
  config: Config,
  createProvider: typeof createProviderFromConfig = createProviderFromConfig,
): LlmProvider {
  const providerOverride = parseAiProvider(options.provider);
  return createProvider({
    provider: providerOverride ?? config.ai?.provider,
    model: options.model ?? config.ai?.model,
    apiKeyEnv: options.apiKeyEnv ?? config.ai?.apiKeyEnv,
    baseUrl: options.baseUrl,
    ...(options.env !== undefined ? { env: options.env } : {}),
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

function resolveDeviceLogPath(options: RunOptions): string {
  if (options.debugOutput) {
    return join(options.debugOutput, "device.log");
  }
  if (options.reportPath) {
    return join(dirname(options.reportPath), "device.log");
  }
  if (options.reportJsonPath) {
    return join(dirname(options.reportJsonPath), "device.log");
  }
  return "device.log";
}

export async function run(
  flowPath: string,
  configPathOrOptions?: string | RunOptions,
  deps: RunDependencies = {},
): Promise<{ passed: boolean; report?: ExecutionReport }> {
  const options: RunOptions =
    typeof configPathOrOptions === "string"
      ? { configPath: configPathOrOptions }
      : (configPathOrOptions ?? {});

  const startedAt = Date.now();
  // File timestamps can lag Date.now(), and a skipped file would keep its secrets.
  const artifactsSince = startedAt - 1_000;
  const warnings: string[] = [];
  const secretsToRedact: string[] = [];
  const hasExplicitEnv =
    deps.env !== undefined || deps.preflightDeps?.env !== undefined;
  const envSource: NodeJS.ProcessEnv = hasExplicitEnv
    ? { ...deps.preflightDeps?.env, ...deps.env }
    : process.env;

  secretsToRedact.push(
    ...collectConfiguredSecrets({}, envSource, [
      options.aiApiKeyEnv,
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
    ]),
    // Set by scripts/load-e2e-env.sh. Maestro copies MAESTRO_* variables into its debug files.
    // Values under 4 characters are flags, and redacting "1" everywhere would corrupt the reports.
    ...collectConfiguredSecrets(
      {},
      envSource,
      envSource.MTA_SECRET_ENV_NAMES?.split(" "),
    ).filter((value) => value.length >= 4),
  );

  let config: Config = {};
  let preflightStatus: "skipped" | "passed" | "failed" = "skipped";
  let preflightMode: "api" | "ui" | undefined;
  let preflightError: string | undefined;
  let hoverflyEnabled = !options.skipHoverfly;
  let simulationPath = options.simulationPath;
  let manageAndroidProxy = hoverflyEnabled && (options.androidProxy ?? false);
  let manageMacProxy =
    hoverflyEnabled && options.platform === "ios" && (options.iosProxy ?? false);
  let maestroResult: MaestroResult | undefined;
  let capturedDeviceLogPath: string | undefined;
  let orchestrationError: unknown;
  const interrupt = new AbortController();

  try {
    config = loadOptionalConfig(options.configPath);
    secretsToRedact.push(
      ...collectConfiguredSecrets(config, envSource, [
        options.aiApiKeyEnv,
        config.ai?.apiKeyEnv,
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
      ]),
    );
    hoverflyEnabled =
      !options.skipHoverfly && config.hoverfly?.enabled !== false;
    simulationPath = options.simulationPath ?? config.hoverfly?.simulationPath;
    manageAndroidProxy =
      hoverflyEnabled &&
      (options.androidProxy ?? config.hoverfly?.androidProxy ?? false);
    manageMacProxy =
      hoverflyEnabled &&
      options.platform === "ios" &&
      (options.iosProxy ?? config.hoverfly?.iosProxy ?? false);

    // 1. Pre-flight runs BEFORE Hoverfly starts so auth always hits the real backend directly.
    let preflightEnv: Record<string, string> = {};
    if (!options.skipPreflight && config.preflight) {
      preflightMode = config.preflight.login.mode;
      const runPreflightFn = deps.runPreflightFn ?? runPreflight;
      try {
        const preflightResult = await runPreflightFn(config.preflight, {
          device: options.device,
          platform: options.platform,
          ...deps.preflightDeps,
        });
        preflightStatus = "passed";
        preflightMode = preflightResult.mode ?? preflightMode;
        preflightEnv = preflightResult.env;
        if (preflightResult.token) {
          secretsToRedact.push(preflightResult.token);
        }
        secretsToRedact.push(...Object.values(preflightEnv));
      } catch (err) {
        preflightStatus = "failed";
        preflightError = redactSecrets(getErrorMessage(err), secretsToRedact);
        throw err;
      }
    }

    // 2. Start Hoverfly in Spy mode (unless explicitly disabled) and load simulation if configured.
    let hoverfly:
      | Pick<HoverflyController, "start" | "stop" | "loadSimulationFile" | "proxyPort">
      | undefined;
    let proxyConfigured: "android" | "mac" | undefined;
    let previousMacProxy: MacProxyState | undefined;

    // Warn instead of throwing so Hoverfly still stops.
    const warnProxyLeftOn = (platform: Platform, err: unknown): void => {
      const message = `Failed to clear the ${platform === "ios" ? "macOS" : "Android"} proxy; run "mobile-test-automator device proxy-clear --platform ${platform}": ${getErrorMessage(err)}`;
      warnings.push(message);
      if (!options.quiet) process.stderr.write(`Warning: ${message}\n`);
    };

    const cleanup = async (): Promise<void> => {
      if (proxyConfigured === "android") {
        const clearProxyFn = deps.clearAndroidProxyFn ?? clearAndroidProxy;
        try {
          await clearProxyFn({ device: options.device });
        } catch (err) {
          warnProxyLeftOn("android", err);
        }
      } else if (proxyConfigured === "mac") {
        const clearProxyFn = deps.clearMacProxyFn ?? clearMacProxy;
        try {
          await clearProxyFn({
            networkService: options.iosNetworkService ?? config.hoverfly?.iosNetworkService,
            ...(previousMacProxy ? { previous: previousMacProxy } : {}),
          });
        } catch (err) {
          warnProxyLeftOn("ios", err);
        }
      }
      if (hoverfly) {
        await hoverfly.stop();
      }
    };

    // Stops Maestro first: without its mocks it would keep testing the real backend.
    const onSignal = (signal: NodeJS.Signals): void => {
      process.exitCode = 128 + constants.signals[signal];
      interrupt.abort(new Error(`Interrupted by ${signal}`));
    };
    // `on`, not `once`: a second Ctrl-C must not kill the process mid-cleanup.
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const signal of signals) process.on(signal, onSignal);

    try {
      if (hoverflyEnabled) {
        const createHoverfly =
          deps.createHoverfly ?? ((opts: HoverflyOptions) => new HoverflyController(opts));
        hoverfly = createHoverfly({
          proxyPort: config.hoverfly?.proxyPort,
          adminPort: config.hoverfly?.adminPort,
          caCertPath: options.hoverflyCertPath ?? config.hoverfly?.caCertPath,
          caKeyPath: options.hoverflyKeyPath ?? config.hoverfly?.caKeyPath,
        });
        await hoverfly.start();
      }

      if (hoverfly && simulationPath) {
        await hoverfly.loadSimulationFile(simulationPath);
      }

      if (hoverfly && manageAndroidProxy) {
        const setProxyFn = deps.setAndroidProxyFn ?? setAndroidProxy;
        proxyConfigured = "android";
        await setProxyFn({ port: hoverfly.proxyPort, device: options.device });
      } else if (hoverfly && manageMacProxy) {
        const setProxyFn = deps.setMacProxyFn ?? setMacProxy;
        // setMacProxy rolls itself back on failure, so it only needs cleanup once it succeeds.
        previousMacProxy = (await setProxyFn({
          port: hoverfly.proxyPort,
          networkService: options.iosNetworkService ?? config.hoverfly?.iosNetworkService,
        })) ?? undefined;
        proxyConfigured = "mac";
      }

      interrupt.signal.throwIfAborted();
      const runMaestroFn = deps.runMaestroFn ?? runMaestroFlow;
      maestroResult = await runMaestroFn(flowPath, {
        env: Object.keys(preflightEnv).length > 0 ? preflightEnv : undefined,
        platform: options.platform,
        device: options.device,
        junitOutput: options.junitOutput,
        debugOutput: options.debugOutput,
        includeTags: options.includeTags,
        excludeTags: options.excludeTags,
        signal: interrupt.signal,
      });

      if (!maestroResult.passed && options.captureDeviceLogs) {
        if (options.platform) {
          const captureLogsFn = deps.captureDeviceLogsFn ?? captureDeviceLogs;
          const deviceLogPath = resolveDeviceLogPath(options);
          const activeSecrets = [
            ...new Set(secretsToRedact.filter((s) => s.length > 0)),
          ];
          try {
            const captureRes = await captureLogsFn({
              platform: options.platform,
              device: options.device,
              outputPath: deviceLogPath,
              ...(activeSecrets.length > 0
                ? { secretsToRedact: activeSecrets }
                : {}),
            });
            capturedDeviceLogPath = captureRes.outputPath;
          } catch (err) {
            warnings.push(
              `Failed to capture ${options.platform} device logs: ${redactSecrets(getErrorMessage(err), activeSecrets)}`,
            );
          }
        } else {
          warnings.push(
            "Skipped native device log capture: --platform android|ios is required for --capture-device-logs.",
          );
        }
      }

      if (!options.quiet) {
        if (maestroResult.stdout) {
          process.stdout.write(redactSecrets(maestroResult.stdout, secretsToRedact));
        }
        if (maestroResult.stderr) {
          process.stderr.write(redactSecrets(maestroResult.stderr, secretsToRedact));
        }
        console.log(maestroResult.passed ? "PASS" : "FAIL");
      }
      interrupt.signal.throwIfAborted();
    } finally {
      await cleanup();
      for (const signal of signals) process.off(signal, onSignal);
    }
  } catch (err) {
    orchestrationError = interrupt.signal.aborted ? interrupt.signal.reason : err;
  }

  // 3. Post-run reporting & async triage phase (runs AFTER deterministic run & Hoverfly cleanup).
  const dedupedSecrets = [...new Set(secretsToRedact.filter((s) => s.length > 0))];
  const passed = orchestrationError === undefined && maestroResult?.passed === true;

  const existingJunitPath =
    options.junitOutput && existsSync(options.junitOutput)
      ? options.junitOutput
      : undefined;
  const existingDebugDir =
    options.debugOutput && existsSync(options.debugOutput)
      ? options.debugOutput
      : undefined;
  try {
    redactArtifactFiles(
      [existingJunitPath, existingDebugDir].filter((p) => p !== undefined),
      dedupedSecrets,
      artifactsSince,
    );
  } catch (err) {
    warnings.push(
      `Failed to redact test artifacts; review them before sharing: ${redactSecrets(getErrorMessage(err), dedupedSecrets)}`,
    );
  }

  let junit: JunitTestSummary | undefined;
  if (existingJunitPath) {
    try {
      junit = readJunitReport(existingJunitPath);
    } catch (err) {
      warnings.push(
        `Failed to parse JUnit XML at "${existingJunitPath}": ${redactSecrets(getErrorMessage(err), dedupedSecrets)}`,
      );
    }
  }

  let screenshots: string[] = [];
  let textLogs: string[] = [];
  if (existingDebugDir) {
    try {
      const collected = collectDebugArtifacts(existingDebugDir, undefined, artifactsSince);
      screenshots = collected.images;
      textLogs = collected.textFiles.map((f) => f.path);
    } catch (err) {
      warnings.push(
        `Failed to collect debug artifacts from "${existingDebugDir}": ${redactSecrets(getErrorMessage(err), dedupedSecrets)}`,
      );
    }
  }

  let aiTriage: ExecutionReport["aiTriage"];
  if (!passed && orchestrationError === undefined && options.triageOnFailure) {
    try {
      const provider = createConfiguredAiProvider(
        {
          provider: options.aiProvider,
          model: options.aiModel,
          apiKeyEnv: options.aiApiKeyEnv,
          baseUrl: options.aiBaseUrl,
          ...(hasExplicitEnv ? { env: envSource } : {}),
        },
        config,
        deps.createProvider,
      );
      const triageFn = deps.triageFn ?? triageFailure;
      const triageRes = await triageFn(
        {
          flowPath,
          ...(existingDebugDir !== undefined
            ? { debugDir: existingDebugDir, debugSinceMs: artifactsSince }
            : {}),
          ...(existingJunitPath !== undefined ? { junitPath: existingJunitPath } : {}),
          ...(dedupedSecrets.length > 0 ? { secretsToRedact: dedupedSecrets } : {}),
        },
        provider,
      );
      aiTriage = {
        status: "completed",
        provider: triageRes.provider,
        model: triageRes.model,
        report: triageRes.report,
      };
    } catch (err) {
      const redactedErr = redactSecrets(getErrorMessage(err), dedupedSecrets);
      aiTriage = {
        status: "failed",
        error: redactedErr,
      };
      warnings.push(`Post-failure AI triage failed: ${redactedErr}`);
    }
  }

  let maestroReport: ExecutionReport["maestro"];
  if (maestroResult) {
    const stdoutExcerpt = createTailExcerpt(
      redactSecrets(maestroResult.stdout, dedupedSecrets),
    );
    const stderrExcerpt = createTailExcerpt(
      redactSecrets(maestroResult.stderr, dedupedSecrets),
    );
    maestroReport = {
      exitCode: maestroResult.exitCode,
      ...(stdoutExcerpt !== undefined ? { stdoutExcerpt } : {}),
      ...(stderrExcerpt !== undefined ? { stderrExcerpt } : {}),
    };
  }

  const rawReport: ExecutionReport = {
    schemaVersion: "1.0",
    generatedAt: new Date().toISOString(),
    status:
      orchestrationError !== undefined ? "error" : passed ? "passed" : "failed",
    durationMs: Math.max(0, Date.now() - startedAt),
    flowPath,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.device !== undefined ? { device: options.device } : {}),
    preflight: {
      status: preflightStatus,
      ...(preflightMode !== undefined ? { mode: preflightMode } : {}),
      ...(preflightError !== undefined ? { error: preflightError } : {}),
    },
    hoverfly: {
      enabled: hoverflyEnabled,
      ...(simulationPath !== undefined ? { simulationPath } : {}),
      ...(hoverflyEnabled &&
      (manageAndroidProxy ||
        options.androidProxy !== undefined ||
        config.hoverfly?.androidProxy !== undefined)
        ? { androidProxy: manageAndroidProxy }
        : {}),
      ...(hoverflyEnabled &&
      (manageMacProxy ||
        options.iosProxy !== undefined ||
        config.hoverfly?.iosProxy !== undefined)
        ? { iosProxy: manageMacProxy }
        : {}),
    },
    ...(maestroReport !== undefined ? { maestro: maestroReport } : {}),
    ...(junit !== undefined ? { junit } : {}),
    artifacts: {
      ...(existingJunitPath !== undefined ? { junitPath: existingJunitPath } : {}),
      ...(existingDebugDir !== undefined ? { debugDir: existingDebugDir } : {}),
      ...(capturedDeviceLogPath !== undefined
        ? { deviceLogPath: capturedDeviceLogPath }
        : {}),
      screenshots,
      textLogs,
    },
    ...(aiTriage !== undefined ? { aiTriage } : {}),
    ...(orchestrationError !== undefined
      ? {
          error: redactSecrets(
            getErrorMessage(orchestrationError),
            dedupedSecrets,
          ),
        }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  let finalReport: ExecutionReport | undefined;
  if (options.reportPath || options.reportJsonPath || options.stepSummaryPath) {
    try {
      const written = writeExecutionReport(rawReport, {
        reportPath: options.reportPath,
        jsonReportPath: options.reportJsonPath,
        stepSummaryPath: options.stepSummaryPath,
        secretsToRedact: dedupedSecrets,
      });
      finalReport = written.report;
    } catch (reportErr) {
      if (orchestrationError === undefined) {
        throw reportErr;
      }
      if (!options.quiet) {
        const safeReportErr = redactSecrets(
          getErrorMessage(reportErr),
          dedupedSecrets,
        );
        process.stderr.write(
          `Warning: failed to write execution report: ${safeReportErr}\n`,
        );
      }
    }
  } else {
    finalReport = executionReportSchema.parse(
      redactExecutionReport(rawReport, dedupedSecrets),
    );
  }

  if (orchestrationError !== undefined) {
    const msg = getErrorMessage(orchestrationError);
    const redactedMsg = redactSecrets(msg, dedupedSecrets);
    if (redactedMsg !== msg) {
      throw new Error(redactedMsg);
    }
    throw orchestrationError;
  }

  return { passed, report: finalReport };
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

export function collectConfiguredSecrets(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
  extraEnvVarNames: Array<string | undefined> = [],
): string[] {
  const secretValues = new Set<string>();
  const envVarNames = new Set<string>();

  if (config.preflight?.login.mode === "api") {
    envVarNames.add(config.preflight.login.envVar ?? "PREFLIGHT_TOKEN");
    const serialized = JSON.stringify({
      endpoint: config.preflight.login.endpoint,
      headers: config.preflight.login.headers,
      body: config.preflight.login.body,
      ...(config.preflight.login.inject?.method === "deeplink"
        ? { urlTemplate: config.preflight.login.inject.urlTemplate }
        : {}),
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

  for (const extra of extraEnvVarNames) {
    if (extra && extra.trim().length > 0) {
      envVarNames.add(extra.trim());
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
      ...collectConfiguredSecrets(config, deps.env, [
        options.apiKeyEnv,
        config.ai?.apiKeyEnv,
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
      ]),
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

export interface DoctorCommandOptions {
  platform?: Platform;
  configPath?: string;
  checkAi?: boolean;
  skipHoverfly?: boolean;
  json?: boolean;
  quiet?: boolean;
}

export interface DoctorCommandDependencies {
  runDoctorFn?: typeof runDoctor;
  exec?: DoctorOptions["exec"];
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
}

export async function doctorCommand(
  options: DoctorCommandOptions = {},
  deps: DoctorCommandDependencies = {},
): Promise<DoctorReport> {
  const runDoctorFn = deps.runDoctorFn ?? runDoctor;
  const report = await runDoctorFn({
    platform: options.platform,
    configPath: options.configPath,
    checkAi: options.checkAi,
    skipHoverfly: options.skipHoverfly,
    exec: deps.exec,
    env: deps.env,
    nodeVersion: deps.nodeVersion,
  });

  if (!options.quiet) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatDoctorReport(report)}\n`);
    }
  }

  return report;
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
    .option("--ios-proxy", "Route the host macOS proxy (used by the iOS Simulator) through Hoverfly after preflight")
    .option("--ios-network-service <name>", "macOS network service to configure for --ios-proxy (default: Wi-Fi)")
    .option("--hoverfly-cert <path>", "CA certificate (PEM) Hoverfly uses to sign intercepted HTTPS")
    .option("--hoverfly-key <path>", "Private key for --hoverfly-cert")
    .option("--no-hoverfly", "Skip starting Hoverfly proxy")
    .option("--no-preflight", "Skip preflight login step")
    .option("--report <path>", "Write Markdown execution report (generated on pass, fail, and error)")
    .option("--report-json <path>", "Write AI-consumable JSON execution report (generated on pass, fail, and error)")
    .option("--triage-on-failure", "Run async post-failure AI triage after deterministic run and embed root cause in report")
    .option("--capture-device-logs", "Capture native device logs (adb logcat / simctl log) on failure")
    .option("--step-summary", "Append Markdown report to $GITHUB_STEP_SUMMARY when set")
    .option("--ai-provider <provider>", "Override AI provider for --triage-on-failure (anthropic or openai)")
    .option("--ai-model <model>", "Override LLM model for --triage-on-failure")
    .option("--ai-api-key-env <envVar>", "Override API key env var for --triage-on-failure")
    .option("--ai-base-url <url>", "Override LLM API base URL for --triage-on-failure")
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
          iosProxy?: boolean;
          iosNetworkService?: string;
          hoverflyCert?: string;
          hoverflyKey?: string;
          hoverfly: boolean;
          preflight: boolean;
          report?: string;
          reportJson?: string;
          triageOnFailure?: boolean;
          captureDeviceLogs?: boolean;
          stepSummary?: boolean;
          aiProvider?: string;
          aiModel?: string;
          aiApiKeyEnv?: string;
          aiBaseUrl?: string;
        },
      ) => {
        if (opts.platform && opts.platform !== "android" && opts.platform !== "ios") {
          throw new Error(
            `Invalid platform "${opts.platform}", expected "android" or "ios"`,
          );
        }
        const aiProvider = parseAiProvider(opts.aiProvider);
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
          iosProxy: opts.iosProxy,
          iosNetworkService: opts.iosNetworkService,
          hoverflyCertPath: opts.hoverflyCert,
          hoverflyKeyPath: opts.hoverflyKey,
          skipHoverfly: !opts.hoverfly,
          skipPreflight: !opts.preflight,
          reportPath: opts.report,
          reportJsonPath: opts.reportJson,
          triageOnFailure: opts.triageOnFailure,
          captureDeviceLogs: opts.captureDeviceLogs,
          stepSummaryPath: opts.stepSummary
            ? process.env.GITHUB_STEP_SUMMARY || undefined
            : undefined,
          aiProvider,
          aiModel: opts.aiModel,
          aiApiKeyEnv: opts.aiApiKeyEnv,
          aiBaseUrl: opts.aiBaseUrl,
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
    .option("-p, --platform <platform>", "Target platform (android or ios)", "android")
    .option("--host <host>", "Proxy host reachable from the device/simulator", "10.0.2.2")
    .option("--port <port>", "Proxy port", "8500")
    .option("-d, --device <id>", "Target Android serial")
    .option("--network-service <name>", "macOS network service for --platform ios (default: Wi-Fi)")
    .description(
      "Configure a global HTTP proxy on an Android emulator, or the host macOS proxy used by the iOS Simulator",
    )
    .action(
      async (opts: {
        platform: string;
        host: string;
        port: string;
        device?: string;
        networkService?: string;
      }) => {
        if (opts.platform !== "android" && opts.platform !== "ios") {
          throw new Error(`Invalid platform "${opts.platform}", expected "android" or "ios"`);
        }
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port "${opts.port}"`);
        }
        if (opts.platform === "ios") {
          await setMacProxy({ host: opts.host === "10.0.2.2" ? "127.0.0.1" : opts.host, port, networkService: opts.networkService });
          console.log(`Configured macOS HTTP proxy to ${opts.host === "10.0.2.2" ? "127.0.0.1" : opts.host}:${port}`);
        } else {
          await setAndroidProxy({ host: opts.host, port, device: opts.device });
          console.log(`Configured Android HTTP proxy to ${opts.host}:${port}`);
        }
      },
    );

  device
    .command("proxy-clear")
    .option("-p, --platform <platform>", "Target platform (android or ios)", "android")
    .option("-d, --device <id>", "Target Android serial")
    .option("--network-service <name>", "macOS network service for --platform ios (default: Wi-Fi)")
    .description("Clear the global HTTP proxy on an Android emulator or the host macOS proxy")
    .action(async (opts: { platform: string; device?: string; networkService?: string }) => {
      if (opts.platform !== "android" && opts.platform !== "ios") {
        throw new Error(`Invalid platform "${opts.platform}", expected "android" or "ios"`);
      }
      if (opts.platform === "ios") {
        await clearMacProxy({ networkService: opts.networkService });
        console.log("Cleared macOS HTTP proxy");
      } else {
        await clearAndroidProxy({ device: opts.device });
        console.log("Cleared Android HTTP proxy");
      }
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

  program
    .command("doctor")
    .option("-p, --platform <platform>", "Scope device checks to a platform (android or ios)")
    .option("-c, --config <path>", "Path to mobile-test-automator config file")
    .option("--ai", "Require AI provider API key (fails instead of warning if unset)")
    .option("--no-hoverfly", "Skip checking for the Hoverfly binary")
    .option("--json", "Output diagnostic report as JSON")
    .description("Check local prerequisites (Node, Maestro, Hoverfly, adb/simctl, config, env vars)")
    .action(
      async (opts: {
        platform?: string;
        config?: string;
        ai?: boolean;
        hoverfly: boolean;
        json?: boolean;
      }) => {
        if (opts.platform && opts.platform !== "android" && opts.platform !== "ios") {
          throw new Error(
            `Invalid platform "${opts.platform}", expected "android" or "ios"`,
          );
        }
        const report = await doctorCommand({
          platform: opts.platform as Platform | undefined,
          configPath: opts.config,
          checkAi: opts.ai,
          skipHoverfly: !opts.hoverfly,
          json: opts.json,
        });
        process.exitCode = report.ok ? 0 : 1;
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
  buildProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(`Error: ${getErrorMessage(err)}`);
      process.exitCode ||= 1;
    });
}
