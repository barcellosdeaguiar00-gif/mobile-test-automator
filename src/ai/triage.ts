import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { redactSecrets } from "../preflight.js";
import {
  compactJson,
  getErrorMessage,
  loadImageAsContentPart,
  readBoundedUtf8,
  type AiProviderName,
  type LlmContentPart,
  type LlmProvider,
} from "./provider.js";

const JWT_PATTERN = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const MAX_DEBUG_WALK_ENTRIES = 5_000;
const MAX_DEBUG_IMAGES = 3;
const MAX_DEBUG_TEXT_FILES = 10;
const MAX_TEXT_ARTIFACT_CHARS = 16_000;
const MAX_HIERARCHY_CHARS = 40_000;
const MAX_FLOW_FOLDER_CHARS = 40_000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const TEXT_EXTENSIONS = new Set([".log", ".txt", ".json", ".xml", ".yaml", ".yml"]);

function optionalNullable<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (val) => (val === null ? undefined : val),
    schema.optional(),
  );
}

export const triageClassificationSchema = z.enum([
  "broken_selector",
  "real_regression",
  "environment_flaky",
  "unknown",
]);

export const triageConfidenceSchema = z.enum(["high", "medium", "low"]);

export const selectorFixSchema = z.object({
  oldSelector: z.string().min(1),
  suggestedSelector: z.string().min(1),
  reason: z.string().min(1),
  patchedFlowYaml: optionalNullable(z.string().min(1)),
});

export const triageReportSchema = z.object({
  classification: triageClassificationSchema,
  confidence: triageConfidenceSchema,
  summary: z.string().min(1),
  rootCause: z.string().min(1),
  failedStep: optionalNullable(z.string().min(1)),
  selectorFix: optionalNullable(selectorFixSchema),
  recommendedActions: optionalNullable(z.array(z.string().min(1))),
});

export type TriageClassification = z.infer<typeof triageClassificationSchema>;
export type TriageConfidence = z.infer<typeof triageConfidenceSchema>;
export type SelectorFix = z.infer<typeof selectorFixSchema>;
export type TriageReport = z.infer<typeof triageReportSchema>;

export interface CollectedTextArtifact {
  path: string;
  content: string;
  truncated: boolean;
}

export interface CollectedDebugArtifacts {
  images: string[];
  textFiles: CollectedTextArtifact[];
}

export interface TriageOptions {
  flowPath: string;
  debugDir?: string;
  /** Ignore files in `debugDir` last modified before this time, such as those of earlier runs. */
  debugSinceMs?: number;
  beforeScreenshotPath?: string;
  afterScreenshotPath?: string;
  beforeHierarchyPath?: string;
  afterHierarchyPath?: string;
  junitPath?: string;
  outputPath?: string;
  jsonOutputPath?: string;
  secretsToRedact?: string[];
}

export interface TriageResult {
  report: TriageReport;
  markdown: string;
  model: string;
  provider: AiProviderName;
  artifactsCollected: {
    images: string[];
    textFiles: string[];
  };
  outputPath?: string;
  jsonOutputPath?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

interface DiscoveredFile {
  path: string;
  ext: string;
  mtimeMs: number;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isScreenshotPath(filePath: string): boolean {
  return /screenshot/i.test(filePath);
}

function isHierarchyPath(filePath: string): boolean {
  return /hierarchy/i.test(join(basename(dirname(filePath)), basename(filePath)));
}

/**
 * Reads a text file up to `maxChars` characters using bounded fd reads (at most `maxChars * 4` bytes)
 * so huge logs never exhaust memory, adding a truncation notice where text was cut.
 * `keep` selects which end of an oversized file survives.
 */
export function readBoundedTextFile(
  filePath: string,
  maxChars: number,
  label: string,
  redact: (text: string) => string = (text) => text,
  keep: "start" | "end" = "start",
): { content: string; truncated: boolean } {
  const safeMaxChars = Math.max(0, Math.trunc(maxChars));
  const raw = readBoundedUtf8(filePath, safeMaxChars * 4, label, keep);
  const { fileSize, bytesRead } = raw;
  // Redact before truncating so a secret cut at the boundary cannot survive in part.
  const redacted = redact(raw.text);
  const text =
    extname(filePath).toLowerCase() === ".json" ? compactJson(redacted) : redacted;

  if (fileSize <= bytesRead && text.length <= safeMaxChars) {
    return { content: text, truncated: false };
  }

  const sizeInfo =
    fileSize > bytesRead
      ? `original size ${fileSize} bytes`
      : `original length ${text.length} chars`;
  if (keep === "end") {
    const notice = `[truncated to last ${safeMaxChars} chars; ${sizeInfo}]...\n`;
    const keepChars = Math.max(0, safeMaxChars - notice.length);
    return {
      content: notice + text.slice(Math.max(0, text.length - keepChars)),
      truncated: true,
    };
  }

  const notice = `\n...[truncated to ${safeMaxChars} chars; ${sizeInfo}]`;
  const keepChars = Math.max(0, safeMaxChars - notice.length);
  return {
    content: text.slice(0, keepChars) + notice,
    truncated: true,
  };
}

function isParsableJsonObject(candidate: string): boolean {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function findBalancedJsonObjectFrom(
  text: string,
  start: number,
): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return undefined;
}

function findFirstValidJsonObject(text: string): string | undefined {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf("{", searchFrom);
    if (start === -1) {
      return undefined;
    }
    const balanced = findBalancedJsonObjectFrom(text, start);
    if (balanced && isParsableJsonObject(balanced)) {
      return balanced;
    }
    searchFrom = start + 1;
  }
  return undefined;
}

function tryExtractJsonFromFenceContent(content: string): string | undefined {
  const trimmed = content.trim();
  if (trimmed && isParsableJsonObject(trimmed)) {
    return trimmed;
  }
  return findFirstValidJsonObject(content);
}

/**
 * Extracts a valid JSON object string from ```json / ``` code fences or surrounding prose.
 * Preceding non-JSON code fences or placeholders like `${PREFLIGHT_TOKEN}` are safely skipped.
 */
export function extractJsonBlock(rawText: string): string {
  const jsonFences: string[] = [];
  const bareFences: string[] = [];
  const fenceRegex = /```([A-Za-z0-9_-]*)[ \t]*\r?\n?([\s\S]*?)```/g;

  for (const match of rawText.matchAll(fenceRegex)) {
    const lang = (match[1] ?? "").toLowerCase();
    const content = match[2] ?? "";
    if (lang === "json") {
      jsonFences.push(content);
    } else if (lang === "") {
      bareFences.push(content);
    }
  }

  for (const content of [...jsonFences, ...bareFences]) {
    const extracted = tryExtractJsonFromFenceContent(content);
    if (extracted) {
      return extracted;
    }
  }

  const fallback = findFirstValidJsonObject(rawText);
  if (fallback) {
    return fallback;
  }

  return rawText.trim();
}

/**
 * Recursively collects bounded screenshot and log/text artifacts from a Maestro `--debug-output` directory,
 * newest first, skipping files last modified before `sinceMs`.
 */
export function collectDebugArtifacts(
  debugDir: string,
  redact?: (text: string) => string,
  sinceMs = 0,
): CollectedDebugArtifacts {
  let rootStat;
  try {
    rootStat = statSync(debugDir);
  } catch (err) {
    throw new Error(
      `Debug directory "${debugDir}" does not exist or cannot be read: ${getErrorMessage(err)}`,
    );
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Debug path "${debugDir}" is not a directory`);
  }

  const discovered: DiscoveredFile[] = [];
  const queue: string[] = [debugDir];
  let entriesWalked = 0;

  while (queue.length > 0 && entriesWalked < MAX_DEBUG_WALK_ENTRIES) {
    const currentDir = queue.shift()!;
    let rawEntries;
    try {
      rawEntries = readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (currentDir === debugDir) {
        throw new Error(
          `Debug directory "${debugDir}" does not exist or cannot be read: ${getErrorMessage(err)}`,
        );
      }
      continue;
    }

    const entries = rawEntries.sort((a, b) => compareStrings(a.name, b.name));

    for (const entry of entries) {
      if (entriesWalked >= MAX_DEBUG_WALK_ENTRIES) {
        break;
      }
      entriesWalked++;
      const fullPath = join(currentDir, entry.name);

      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext) && !TEXT_EXTENSIONS.has(ext)) {
        continue;
      }

      let fileStat;
      try {
        fileStat = statSync(fullPath);
      } catch {
        continue;
      }
      if (!fileStat.isFile() || fileStat.mtimeMs < sinceMs) {
        continue;
      }

      discovered.push({
        path: fullPath,
        ext,
        mtimeMs: fileStat.mtimeMs,
      });
    }
  }

  const images = discovered
    .filter((f) => IMAGE_EXTENSIONS.has(f.ext))
    .sort((a, b) => {
      const screenshotDiff =
        Number(isScreenshotPath(b.path)) - Number(isScreenshotPath(a.path));
      if (screenshotDiff !== 0) return screenshotDiff;
      const mtimeDiff = b.mtimeMs - a.mtimeMs;
      if (mtimeDiff !== 0) return mtimeDiff;
      return compareStrings(a.path, b.path);
    })
    .slice(0, MAX_DEBUG_IMAGES)
    .map((f) => f.path);

  const textFiles: CollectedTextArtifact[] = [];
  // Maestro writes `<flow>/screen-hierarchy/` only for flows that failed, so their logs come first.
  const failedFlowDirs = discovered
    .filter((f) => isHierarchyPath(f.path))
    .map((f) => dirname(dirname(f.path)) + sep);
  const isFromFailedFlow = (f: DiscoveredFile): boolean =>
    failedFlowDirs.some((dir) => f.path.startsWith(dir));
  const candidateTextFiles = discovered
    .filter((f) => TEXT_EXTENSIONS.has(f.ext))
    .sort((a, b) => {
      const failedDiff = Number(isFromFailedFlow(b)) - Number(isFromFailedFlow(a));
      if (failedDiff !== 0) return failedDiff;
      const mtimeDiff = b.mtimeMs - a.mtimeMs;
      if (mtimeDiff !== 0) return mtimeDiff;
      return compareStrings(a.path, b.path);
    })
    .slice(0, MAX_DEBUG_TEXT_FILES);

  for (const f of candidateTextFiles) {
    try {
      const { content, truncated } = readBoundedTextFile(
        f.path,
        isHierarchyPath(f.path) ? MAX_HIERARCHY_CHARS : MAX_TEXT_ARTIFACT_CHARS,
        "debug artifact",
        redact,
        // Logs and command lists are chronological, so the failure is at the end.
        isHierarchyPath(f.path) ? "start" : "end",
      );
      textFiles.push({
        path: f.path,
        content,
        truncated,
      });
    } catch {
      // Skip unreadable text entry without aborting artifact collection
    }
  }

  return { images, textFiles };
}

const CLASSIFICATION_LABELS: Record<TriageClassification, string> = {
  broken_selector: "Broken Selector",
  real_regression: "Real Regression",
  environment_flaky: "Environment / Flaky",
  unknown: "Unknown",
};

/**
 * Formats a validated `TriageReport` into GitHub-flavored Markdown for PR comments or `$GITHUB_STEP_SUMMARY`.
 */
export function formatTriageMarkdown(
  report: TriageReport,
  meta?: { flowPath?: string; model?: string; provider?: string },
): string {
  const lines: string[] = [];
  const label = CLASSIFICATION_LABELS[report.classification];

  lines.push("## AI Failure Triage Report");
  lines.push("");
  lines.push(
    `**Classification:** \`${report.classification}\` (${label}) | **Confidence:** \`${report.confidence}\``,
  );

  if (meta?.flowPath || meta?.provider || meta?.model) {
    const metaParts: string[] = [];
    if (meta.flowPath) {
      metaParts.push(`**Flow:** \`${meta.flowPath}\``);
    }
    if (meta.provider || meta.model) {
      const modelLabel = [meta.provider, meta.model].filter(Boolean).join("/");
      metaParts.push(`**Model:** \`${modelLabel}\``);
    }
    lines.push(metaParts.join(" | "));
  }

  lines.push("");
  lines.push("### Summary");
  lines.push("");
  lines.push(report.summary);

  lines.push("");
  lines.push("### Root Cause");
  lines.push("");
  lines.push(report.rootCause);

  if (report.failedStep) {
    lines.push("");
    lines.push("### Failed Step");
    lines.push("");
    lines.push(`\`${report.failedStep}\``);
  }

  if (report.selectorFix) {
    lines.push("");
    lines.push("### Suggested Selector Fix");
    lines.push("");
    lines.push(
      "> **Note:** This is a **suggested PR fix** for human review — it is never applied silently at runtime.",
    );
    lines.push("");
    lines.push(`- **Old Selector:** \`${report.selectorFix.oldSelector}\``);
    lines.push(`- **Suggested Selector:** \`${report.selectorFix.suggestedSelector}\``);
    lines.push(`- **Reason:** ${report.selectorFix.reason}`);

    if (report.selectorFix.patchedFlowYaml) {
      lines.push("");
      lines.push("**Suggested Patched Flow YAML:**");
      lines.push("");
      lines.push("```yaml");
      lines.push(report.selectorFix.patchedFlowYaml.trimEnd());
      lines.push("```");
    }
  }

  if (report.recommendedActions && report.recommendedActions.length > 0) {
    lines.push("");
    lines.push("### Recommended Actions");
    lines.push("");
    for (const action of report.recommendedActions) {
      lines.push(`- ${action}`);
    }
  }

  return lines.join("\n") + "\n";
}

function readRequiredTextFile(filePath: string, label: string): string {
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `Failed to read ${label} at "${filePath}": ${getErrorMessage(err)}`,
    );
  }
}

/** Reads the flow, or every flow file when `flowPath` is a folder of flows. */
function readFlowSource(flowPath: string, redact: (text: string) => string): string {
  if (!statSync(flowPath, { throwIfNoEntry: false })?.isDirectory()) {
    return redact(readRequiredTextFile(flowPath, "Maestro flow"));
  }
  // shortcut: a suite over the cap loses its last files, read only the failed ones from JUnit then.
  return redact(
    readdirSync(flowPath, { recursive: true, encoding: "utf-8" })
      .filter((name) => /\.ya?ml$/i.test(name))
      .sort(compareStrings)
      .map((name) => `# ${name}\n${readRequiredTextFile(join(flowPath, name), "Maestro flow")}`)
      .join("\n"),
  ).slice(0, MAX_FLOW_FOLDER_CHARS);
}

function redactReport(report: TriageReport, secrets: string[]): TriageReport {
  if (secrets.length === 0) {
    return report;
  }

  return {
    ...report,
    summary: redactSecrets(report.summary, secrets),
    rootCause: redactSecrets(report.rootCause, secrets),
    ...(report.failedStep !== undefined
      ? { failedStep: redactSecrets(report.failedStep, secrets) }
      : {}),
    ...(report.selectorFix !== undefined
      ? {
          selectorFix: {
            ...report.selectorFix,
            oldSelector: redactSecrets(report.selectorFix.oldSelector, secrets),
            suggestedSelector: redactSecrets(
              report.selectorFix.suggestedSelector,
              secrets,
            ),
            reason: redactSecrets(report.selectorFix.reason, secrets),
            ...(report.selectorFix.patchedFlowYaml !== undefined
              ? {
                  patchedFlowYaml: redactSecrets(
                    report.selectorFix.patchedFlowYaml,
                    secrets,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(report.recommendedActions !== undefined
      ? {
          recommendedActions: report.recommendedActions.map((action) =>
            redactSecrets(action, secrets),
          ),
        }
      : {}),
  };
}

function buildSystemPrompt(): string {
  return [
    "You are an expert mobile E2E test failure triage engineer analyzing failed Maestro YAML test runs (Android Jetpack Compose and iOS SwiftUI).",
    "Classify the failure objectively based ONLY on the provided flow YAML, screenshots, UI hierarchies, JUnit output, and debug logs.",
    "",
    "Classifications:",
    '- "broken_selector": The app behaves normally, but a Maestro selector (id, text, etc.) no longer matches the UI shown in screenshots/hierarchy. Include "selectorFix" when evidence shows a clear replacement selector.',
    '- "real_regression": The app exhibits a genuine bug, crash, error state, wrong data, or broken user flow despite valid test expectations.',
    '- "environment_flaky": Transient emulator/simulator, network timeout, or timing flake unrelated to app behavior or selector changes.',
    '- "unknown": Evidence is insufficient or ambiguous.',
    "",
    "Respond with ONLY a single valid JSON object (no surrounding prose) matching this exact schema:",
    "{",
    '  "classification": "broken_selector" | "real_regression" | "environment_flaky" | "unknown",',
    '  "confidence": "high" | "medium" | "low",',
    '  "summary": "non-empty concise summary",',
    '  "rootCause": "non-empty explanation of root cause grounded in the artifacts",',
    '  "failedStep": "optional failing Maestro step",',
    '  "selectorFix": {',
    '    "oldSelector": "selector that failed",',
    '    "suggestedSelector": "replacement selector observed in artifacts",',
    '    "reason": "why the replacement matches the UI",',
    '    "patchedFlowYaml": "optional full or relevant patched YAML snippet"',
    "  },",
    '  "recommendedActions": ["optional list of next steps"]',
    "}",
    "",
    "Omit optional fields if not applicable. Never fabricate tokens, credentials, or unseen UI elements.",
  ].join("\n");
}

/**
 * Runs asynchronous post-failure AI triage on a failed Maestro flow and its artifacts.
 * Strictly read-only on `options.flowPath`.
 */
export async function triageFailure(
  options: TriageOptions,
  provider: LlmProvider,
): Promise<TriageResult> {
  const secrets = (options.secretsToRedact ?? []).filter(
    (secret) => secret.length > 0,
  );
  // Standalone triage never sees the preflight token, so JWTs are matched by shape.
  const redact = (text: string): string =>
    redactSecrets(text, secrets).replace(JWT_PATTERN, "[REDACTED]");

  const flowYaml = readFlowSource(options.flowPath, redact);
  const parts: LlmContentPart[] = [
    {
      type: "text",
      text: `Failed Maestro flow (${options.flowPath}):\n\`\`\`yaml\n${flowYaml}\n\`\`\``,
    },
  ];

  const collectedImagePaths: string[] = [];
  const collectedTextPaths: string[] = [];
  const loadedImageResolvedPaths = new Set<string>();

  const appendTextArtifact = (
    filePath: string,
    heading: string,
    maxChars: number,
  ): void => {
    const { content } = readBoundedTextFile(
      filePath,
      maxChars,
      heading,
      redact,
    );
    collectedTextPaths.push(filePath);
    parts.push({
      type: "text",
      text: `${heading} (${filePath}):\n\`\`\`\n${redact(content)}\n\`\`\``,
    });
  };

  const appendImageArtifact = (filePath: string, label: string): void => {
    const resolved = resolve(filePath);
    if (loadedImageResolvedPaths.has(resolved)) {
      return;
    }
    const imagePart = loadImageAsContentPart(filePath);
    loadedImageResolvedPaths.add(resolved);
    collectedImagePaths.push(filePath);
    parts.push({ type: "text", text: `${label} (${filePath}):` });
    parts.push(imagePart);
  };

  if (options.junitPath) {
    appendTextArtifact(
      options.junitPath,
      "JUnit XML report",
      MAX_TEXT_ARTIFACT_CHARS,
    );
  }
  if (options.beforeHierarchyPath) {
    appendTextArtifact(
      options.beforeHierarchyPath,
      "Before UI hierarchy",
      MAX_HIERARCHY_CHARS,
    );
  }
  if (options.afterHierarchyPath) {
    appendTextArtifact(
      options.afterHierarchyPath,
      "After UI hierarchy",
      MAX_HIERARCHY_CHARS,
    );
  }

  if (options.beforeScreenshotPath) {
    appendImageArtifact(options.beforeScreenshotPath, "Before screenshot");
  }
  if (options.afterScreenshotPath) {
    appendImageArtifact(options.afterScreenshotPath, "After screenshot");
  }

  if (options.debugDir) {
    const debugArtifacts = collectDebugArtifacts(
      options.debugDir,
      redact,
      options.debugSinceMs,
    );
    for (const textArtifact of debugArtifacts.textFiles) {
      collectedTextPaths.push(textArtifact.path);
      parts.push({
        type: "text",
        text: `Debug artifact (${textArtifact.path}):\n\`\`\`\n${redact(textArtifact.content)}\n\`\`\``,
      });
    }
    for (const imagePath of debugArtifacts.images) {
      appendImageArtifact(imagePath, "Debug screenshot");
    }
  }

  const response = await provider.complete({
    system: buildSystemPrompt(),
    messages: [{ role: "user", content: parts }],
    temperature: 0,
  });

  const jsonText = extractJsonBlock(response.text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in triage LLM response: ${getErrorMessage(err)}`,
    );
  }

  const validation = triageReportSchema.safeParse(parsed);
  if (!validation.success) {
    throw new Error(
      `Invalid triage report schema from LLM: ${validation.error.message}`,
    );
  }

  const report = redactReport(validation.data, secrets);
  const markdown = redact(
    formatTriageMarkdown(report, {
      flowPath: options.flowPath,
      model: response.model,
      provider: provider.name,
    }),
  );

  if (options.outputPath) {
    mkdirSync(dirname(options.outputPath), { recursive: true });
    writeFileSync(options.outputPath, markdown, "utf-8");
  }
  if (options.jsonOutputPath) {
    mkdirSync(dirname(options.jsonOutputPath), { recursive: true });
    writeFileSync(
      options.jsonOutputPath,
      JSON.stringify(report, null, 2),
      "utf-8",
    );
  }

  return {
    report,
    markdown,
    model: response.model,
    provider: provider.name,
    artifactsCollected: {
      images: collectedImagePaths,
      textFiles: collectedTextPaths,
    },
    ...(options.outputPath ? { outputPath: options.outputPath } : {}),
    ...(options.jsonOutputPath ? { jsonOutputPath: options.jsonOutputPath } : {}),
    ...(response.usage ? { usage: response.usage } : {}),
  };
}
