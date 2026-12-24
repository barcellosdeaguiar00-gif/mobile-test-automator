import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  compactJson,
  getErrorMessage,
  loadImageAsContentPart,
  readBoundedUtf8,
  type AiProviderName,
  type LlmContentPart,
  type LlmMessage,
  type LlmProvider,
} from "./provider.js";

const MAX_HIERARCHY_CHARS = 40_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const MIN_ATTEMPTS = 1;
const MAX_ATTEMPTS = 3;

export interface GenerateFlowOptions {
  /** Target application ID (`packageName` on Android, `bundleId` on iOS). */
  appId: string;
  /** User story or acceptance criteria, or `@path/to/story.md` to read from disk. */
  story: string;
  /** Optional path to a screen screenshot (.png, .jpg, .jpeg, .webp, .gif). */
  screenshotPath?: string;
  /** Optional path to an accessibility tree dump (XML/JSON/text), capped at 40,000 chars. */
  hierarchyPath?: string;
  /** Optional path to an existing Maestro YAML flow used as a few-shot style example. */
  exampleFlowPath?: string;
  /** Environment variable name holding a real pre-flight token (e.g. `PREFLIGHT_TOKEN`). */
  preflightEnvVar?: string;
  /** Optional output path where the validated Maestro flow YAML will be written. */
  outputPath?: string;
  /** Maximum generation + repair attempts (default 2, clamped to 1..3). */
  maxAttempts?: number;
}

export interface GenerateFlowResult {
  yaml: string;
  attempts: number;
  model: string;
  provider: AiProviderName;
  outputPath?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface MaestroYamlValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Extracts YAML from a fenced markdown block (```yaml, ```yml, or ```) if present,
 * otherwise returns the trimmed raw text.
 */
export function extractYamlBlock(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const fenceMatch = normalized.match(
    /```(?:ya?ml)?[ \t]*\n([\s\S]*?)```/i,
  );
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return normalized.trim();
}

function unquoteYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if (first === '"' || first === "'") {
      const closingIdx = trimmed.indexOf(first, 1);
      if (closingIdx !== -1) {
        return trimmed.slice(1, closingIdx).trim();
      }
    }
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/**
 * Deterministically validates the structural requirements of a Maestro YAML flow
 * without external YAML parser dependencies.
 */
export function validateMaestroFlowYaml(
  yaml: string,
  expectedAppId?: string,
): MaestroYamlValidationResult {
  const normalized = yaml.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) {
    return {
      valid: false,
      errors: ["Maestro YAML output is empty"],
    };
  }

  const errors: string[] = [];

  if (/^[ ]*\t/m.test(normalized)) {
    errors.push(
      "YAML must not use tab characters for indentation; use spaces instead",
    );
  }

  if (/^[ \t]*```/m.test(normalized)) {
    errors.push("YAML must not contain markdown code fences (```)");
  }

  const lines = normalized.split("\n");
  const separatorIndex = lines.findIndex((line) => line.trim() === "---");

  if (separatorIndex === -1) {
    errors.push(
      "Missing '---' document separator line between header and steps",
    );
    return { valid: false, errors };
  }

  const headerLines = lines.slice(0, separatorIndex);
  const stepLines = lines.slice(separatorIndex + 1);

  const appIdLine = headerLines.find((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith("#") && /^appId\s*:/.test(trimmed);
  });

  if (!appIdLine) {
    errors.push("Header must contain 'appId: <appId>' before '---'");
  } else {
    const rawValue = appIdLine.replace(/^\s*appId\s*:/, "");
    const appIdValue = unquoteYamlScalar(rawValue);
    if (!appIdValue) {
      errors.push("Header 'appId' must have a non-empty value");
    } else if (expectedAppId !== undefined && appIdValue !== expectedAppId) {
      errors.push(
        `Header 'appId' ("${appIdValue}") does not match expected appId ("${expectedAppId}")`,
      );
    }
  }

  const hasStep = stepLines.some((line) => line.trimStart().startsWith("- "));
  if (!hasStep) {
    errors.push(
      "Steps section after '---' must contain at least one YAML sequence step (line starting with '- ')",
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

function resolveStoryText(story: string): string {
  if (story.startsWith("@")) {
    const storyPath = story.slice(1).trim();
    if (!storyPath) {
      throw new Error("Story file reference '@' must be followed by a file path");
    }
    let raw: string;
    try {
      raw = readFileSync(storyPath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read story file at "${storyPath}": ${getErrorMessage(err)}`,
      );
    }
    const content = raw.trim();
    if (!content) {
      throw new Error(`Story file "${storyPath}" is empty`);
    }
    return content;
  }

  const trimmed = story.trim();
  if (!trimmed) {
    throw new Error("Story must be a non-empty string");
  }
  return trimmed;
}

function readHierarchyWithCap(hierarchyPath: string): string {
  const { text: raw, fileSize, bytesRead } = readBoundedUtf8(
    hierarchyPath,
    MAX_HIERARCHY_CHARS * 4,
    "accessibility hierarchy",
  );
  const text = compactJson(raw);
  if (fileSize <= bytesRead && text.length <= MAX_HIERARCHY_CHARS) {
    return text;
  }
  const sizeDetail =
    fileSize > bytesRead
      ? `original size: ${fileSize} bytes`
      : `original length: ${text.length}`;
  const truncated = text.slice(0, MAX_HIERARCHY_CHARS);
  return `${truncated}\n... [TRUNCATED: accessibility hierarchy exceeded ${MAX_HIERARCHY_CHARS} characters (${sizeDetail})]`;
}

function readExampleFlow(exampleFlowPath: string): string {
  try {
    return readFileSync(exampleFlowPath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read example flow at "${exampleFlowPath}": ${getErrorMessage(err)}`,
    );
  }
}

function clampMaxAttempts(maxAttempts: number | undefined): number {
  if (maxAttempts === undefined) {
    return DEFAULT_MAX_ATTEMPTS;
  }
  if (!Number.isFinite(maxAttempts)) {
    throw new Error(`Invalid maxAttempts value: ${String(maxAttempts)}`);
  }
  return Math.min(MAX_ATTEMPTS, Math.max(MIN_ATTEMPTS, Math.trunc(maxAttempts)));
}

function buildSystemPrompt(
  appId: string,
  preflightEnvVar: string | undefined,
): string {
  const tokenVar = preflightEnvVar?.trim() || "PREFLIGHT_TOKEN";
  return [
    "You are an expert mobile E2E test author generating deterministic Maestro YAML flows for human PR review.",
    "",
    "Strict output & architectural rules:",
    `1. Output ONLY valid Maestro YAML starting with 'appId: ${appId}', followed by a '---' separator line, followed by YAML sequence steps ('- ...'). Do not include prose, explanations, or commentary.`,
    "2. Use spaces only for YAML indentation — never use tab characters.",
    "3. Prefer stable element identifiers (`id: \"...\"` matching Jetpack Compose `Modifier.testTag` on Android or SwiftUI `.accessibilityIdentifier` on iOS) over visible text whenever identifiers are available in the accessibility hierarchy.",
    `4. Never fabricate, hardcode, or invent authentication tokens, session cookies, or passwords. When referencing an authenticated pre-flight session, always reference the environment variable placeholder \`\${${tokenVar}}\`.`,
    "5. Keep flows 100% deterministic, concise, and ready for human PR review (use explicit `assertVisible` checks rather than arbitrary sleeps).",
  ].join("\n");
}

function buildInitialUserParts(options: {
  appId: string;
  storyText: string;
  screenshotPath?: string;
  hierarchyText?: string;
  exampleFlowText?: string;
  preflightEnvVar?: string;
}): LlmContentPart[] {
  const parts: LlmContentPart[] = [];

  if (options.screenshotPath) {
    parts.push(loadImageAsContentPart(options.screenshotPath));
  }

  const sections: string[] = [
    `Target appId: ${options.appId}`,
    "",
    "User story / acceptance criteria:",
    options.storyText,
  ];

  if (options.preflightEnvVar?.trim()) {
    sections.push(
      "",
      `Pre-flight authentication variable: use \`\${${options.preflightEnvVar.trim()}}\` if the flow needs the pre-authenticated session token/deep-link parameter. Never hardcode credentials or synthetic tokens.`,
    );
  }

  if (options.hierarchyText !== undefined) {
    sections.push(
      "",
      "Accessibility hierarchy:",
      "```",
      options.hierarchyText,
      "```",
    );
  }

  if (options.exampleFlowText !== undefined) {
    sections.push(
      "",
      "Reference Maestro flow example from the repository (match conventions and formatting):",
      "```yaml",
      options.exampleFlowText.trim(),
      "```",
    );
  }

  sections.push(
    "",
    "Generate the complete Maestro YAML flow now.",
  );

  parts.push({
    type: "text",
    text: sections.join("\n"),
  });

  return parts;
}

function buildRepairMessage(errors: string[], appId: string): string {
  const errorList = errors.map((err) => `- ${err}`).join("\n");
  return [
    "The previous output failed Maestro YAML structural validation:",
    errorList,
    "",
    `Please fix all issues and return ONLY valid Maestro YAML with 'appId: ${appId}', a '---' separator line, and at least one '- ' step using spaces (no tabs).`,
  ].join("\n");
}

function accumulateUsage(
  current: GenerateFlowResult["usage"],
  next: GenerateFlowResult["usage"],
): GenerateFlowResult["usage"] {
  if (!next) return current;
  const inputTokens =
    (current?.inputTokens ?? 0) + (next.inputTokens ?? 0);
  const outputTokens =
    (current?.outputTokens ?? 0) + (next.outputTokens ?? 0);
  const hasInput =
    current?.inputTokens !== undefined || next.inputTokens !== undefined;
  const hasOutput =
    current?.outputTokens !== undefined || next.outputTokens !== undefined;

  if (!hasInput && !hasOutput) {
    return current;
  }

  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
  };
}

/**
 * Generates a deterministic Maestro YAML test flow offline using a multimodal LLM provider,
 * validates its structure, retries with repair feedback if needed, and optionally writes it to disk.
 */
export async function generateMaestroFlow(
  options: GenerateFlowOptions,
  provider: LlmProvider,
): Promise<GenerateFlowResult> {
  const appId = options.appId.trim();
  if (!appId) {
    throw new Error("appId must be a non-empty string");
  }

  const maxAttempts = clampMaxAttempts(options.maxAttempts);
  const storyText = resolveStoryText(options.story);
  const hierarchyText = options.hierarchyPath
    ? readHierarchyWithCap(options.hierarchyPath)
    : undefined;
  const exampleFlowText = options.exampleFlowPath
    ? readExampleFlow(options.exampleFlowPath)
    : undefined;

  const system = buildSystemPrompt(appId, options.preflightEnvVar);
  const messages: LlmMessage[] = [
    {
      role: "user",
      content: buildInitialUserParts({
        appId,
        storyText,
        screenshotPath: options.screenshotPath,
        hierarchyText,
        exampleFlowText,
        preflightEnvVar: options.preflightEnvVar,
      }),
    },
  ];

  let totalUsage: GenerateFlowResult["usage"];
  let lastErrors: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await provider.complete({
      system,
      messages,
      temperature: 0,
    });

    totalUsage = accumulateUsage(totalUsage, response.usage);

    const yaml = extractYamlBlock(response.text);
    const validation = validateMaestroFlowYaml(yaml, appId);

    if (validation.valid) {
      if (options.outputPath) {
        mkdirSync(dirname(options.outputPath), { recursive: true });
        writeFileSync(options.outputPath, `${yaml.trimEnd()}\n`, "utf8");
      }

      return {
        yaml,
        attempts: attempt,
        model: response.model,
        provider: provider.name,
        ...(options.outputPath ? { outputPath: options.outputPath } : {}),
        ...(totalUsage ? { usage: totalUsage } : {}),
      };
    }

    lastErrors = validation.errors;
    if (attempt < maxAttempts) {
      messages.push({
        role: "assistant",
        content: response.text,
      });
      messages.push({
        role: "user",
        content: buildRepairMessage(validation.errors, appId),
      });
    }
  }

  throw new Error(
    `Generated Maestro YAML failed validation after ${maxAttempts} attempt(s): ${lastErrors.join("; ")}`,
  );
}
