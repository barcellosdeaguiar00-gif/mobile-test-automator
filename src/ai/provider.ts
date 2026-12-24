import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { extname } from "node:path";

export type AiProviderName = "anthropic" | "openai";

export type LlmImageMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

export interface LlmImageContent {
  type: "image";
  mediaType: LlmImageMediaType;
  base64Data: string;
}

export interface LlmTextContent {
  type: "text";
  text: string;
}

export type LlmContentPart = LlmTextContent | LlmImageContent;

export interface LlmMessage {
  role: "user" | "assistant";
  content: string | LlmContentPart[];
}

export interface LlmCompletionRequest {
  system?: string;
  messages: LlmMessage[];
  maxTokens?: number;
}

export interface LlmCompletionResponse {
  text: string;
  model: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface LlmProvider {
  readonly name: AiProviderName;
  readonly model: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export interface ProviderClientOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CreateProviderOptions {
  provider?: AiProviderName;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 500;
// Current models think before answering, which can take minutes on several screenshots.
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-6";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_000;
const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com";

const EXTENSION_MEDIA_TYPE: Record<string, LlmImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Extracts a safe string message from an unknown thrown value.
 */
export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Validates and normalizes an HTTP(S) provider base URL, rejecting embedded
 * credentials, query strings, and hash fragments, and stripping trailing slashes.
 */
export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Invalid baseUrl: must be a non-empty http(s) URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl "${rawUrl}": must be a valid http(s) URL`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid baseUrl "${rawUrl}": protocol must be http: or https:`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `Invalid baseUrl "${rawUrl}": embedded credentials are not allowed`,
    );
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      `Invalid baseUrl "${rawUrl}": query strings and hash fragments are not allowed`,
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

function validateTimeoutMs(timeoutMs: number | undefined): number {
  const resolved = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved <= 0
  ) {
    throw new Error(
      `Invalid timeoutMs (${String(timeoutMs)}): must be a finite positive number`,
    );
  }
  return resolved;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

/** A cut-off or refused answer can still look like valid YAML/JSON, so it must not be used. */
function assertComplete(providerLabel: string, stopReason: unknown, incomplete: string[]): void {
  if (typeof stopReason === "string" && incomplete.includes(stopReason)) {
    throw new Error(`${providerLabel} returned an incomplete response (${stopReason})`);
  }
}

async function postJson<T extends Record<string, unknown>>(options: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  apiKey: string;
  providerLabel: string;
}): Promise<T> {
  let response: Response;
  try {
    response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (err) {
    const safeMessage = redactSecret(getErrorMessage(err), options.apiKey);
    throw new Error(`${options.providerLabel} request failed: ${safeMessage}`);
  }

  if (!response.ok) {
    const rawBody = await response.text().catch(() => "");
    const redactedBody = redactSecret(rawBody.trim(), options.apiKey);
    const safeBody =
      redactedBody.length > MAX_ERROR_BODY_CHARS
        ? `${redactedBody.slice(0, MAX_ERROR_BODY_CHARS - 3)}...`
        : redactedBody;
    const safeStatusText = redactSecret(
      response.statusText || "",
      options.apiKey,
    );
    const detail = safeBody || safeStatusText || "request failed";
    throw new Error(
      `${options.providerLabel} API error (${response.status}): ${detail}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (err) {
    const safeMessage = redactSecret(getErrorMessage(err), options.apiKey);
    throw new Error(
      `${options.providerLabel} returned invalid JSON: ${safeMessage}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(
      `${options.providerLabel} returned a non-object JSON response`,
    );
  }

  return parsed as T;
}

/**
 * Reads up to `maxBytes` UTF-8 bytes from a regular file using bounded file descriptor reads
 * so oversized files never exhaust memory.
 */
export function readBoundedUtf8Prefix(
  filePath: string,
  maxBytes: number,
  label: string,
): { text: string; fileSize: number; bytesRead: number } {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Path "${filePath}" is not a regular file`);
    }

    const targetBytes = Math.min(stat.size, Math.max(0, maxBytes));
    if (targetBytes === 0) {
      return { text: "", fileSize: stat.size, bytesRead: 0 };
    }

    const buffer = Buffer.allocUnsafe(targetBytes);
    let totalRead = 0;
    while (totalRead < targetBytes) {
      const chunk = readSync(fd, buffer, totalRead, targetBytes - totalRead, null);
      if (chunk === 0) {
        break;
      }
      totalRead += chunk;
    }

    return {
      text: buffer.subarray(0, totalRead).toString("utf-8"),
      fileSize: stat.size,
      bytesRead: totalRead,
    };
  } catch (err) {
    throw new Error(
      `Failed to read ${label} at "${filePath}": ${getErrorMessage(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read/error handling
      }
    }
  }
}

/**
 * Loads an image file from disk and encodes it as a base64 `LlmImageContent` part.
 * Enforces supported formats (.png, .jpg, .jpeg, .webp, .gif), non-empty size, and a 10 MiB cap.
 */
export function loadImageAsContentPart(filePath: string): LlmImageContent {
  let stat;
  try {
    stat = statSync(filePath);
  } catch (err) {
    throw new Error(
      `Failed to read image file at "${filePath}": ${getErrorMessage(err)}`,
    );
  }

  if (!stat.isFile()) {
    throw new Error(`Image path "${filePath}" is not a regular file`);
  }

  const ext = extname(filePath).toLowerCase();
  const mediaType = EXTENSION_MEDIA_TYPE[ext];
  if (!mediaType) {
    throw new Error(
      `Unsupported image extension "${ext || "(none)"}" for "${filePath}". Supported: .png, .jpg, .jpeg, .webp, .gif`,
    );
  }

  if (stat.size === 0) {
    throw new Error(`Image file "${filePath}" is empty (0 bytes)`);
  }

  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image file "${filePath}" exceeds 10 MiB limit (${stat.size} bytes)`,
    );
  }

  const base64Data = readFileSync(filePath).toString("base64");
  return {
    type: "image",
    mediaType,
    base64Data,
  };
}

type AnthropicResponseBody = Record<string, unknown> & {
  model?: unknown;
  content?: unknown;
  usage?: unknown;
};

/**
 * Creates a multimodal `LlmProvider` backed by the Anthropic Messages API.
 */
export function createAnthropicProvider(
  opts: ProviderClientOptions,
): LlmProvider {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error("Anthropic provider requires a non-empty apiKey");
  }

  const model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
  const baseUrl = normalizeBaseUrl(opts.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);

  return {
    name: "anthropic",
    model,
    async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const messages = request.messages.map((msg) => {
        if (typeof msg.content === "string") {
          return { role: msg.role, content: msg.content };
        }
        return {
          role: msg.role,
          content: msg.content.map((part) =>
            part.type === "text"
              ? { type: "text", text: part.text }
              : {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: part.mediaType,
                    data: part.base64Data,
                  },
                },
          ),
        };
      });

      const body: Record<string, unknown> = {
        model,
        max_tokens: request.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
        messages,
      };
      if (request.system) {
        body.system = request.system;
      }

      const data = await postJson<AnthropicResponseBody>({
        fetchImpl,
        url: `${baseUrl}/v1/messages`,
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body,
        timeoutMs,
        apiKey,
        providerLabel: "Anthropic",
      });
      assertComplete("Anthropic", data.stop_reason, [
        "max_tokens",
        "model_context_window_exceeded",
        "refusal",
      ]);

      const blocks = Array.isArray(data?.content) ? data.content : [];
      const text = blocks
        .filter(
          (block): block is { type: "text"; text: string } =>
            isPlainObject(block) &&
            block.type === "text" &&
            typeof block.text === "string",
        )
        .map((block) => block.text)
        .join("");

      if (!text.trim()) {
        throw new Error(
          "Anthropic API returned an empty response with no text content blocks",
        );
      }

      const rawUsage = isPlainObject(data?.usage) ? data.usage : undefined;
      const usage = rawUsage
        ? {
            ...(typeof rawUsage.input_tokens === "number"
              ? { inputTokens: rawUsage.input_tokens }
              : {}),
            ...(typeof rawUsage.output_tokens === "number"
              ? { outputTokens: rawUsage.output_tokens }
              : {}),
          }
        : undefined;

      return {
        text,
        model:
          typeof data?.model === "string" && data.model.trim()
            ? data.model
            : model,
        ...(usage ? { usage } : {}),
      };
    },
  };
}

type OpenAiResponseBody = Record<string, unknown> & {
  model?: unknown;
  choices?: unknown;
  usage?: unknown;
};

/**
 * Creates a multimodal `LlmProvider` backed by the OpenAI Chat Completions API.
 */
export function createOpenAiProvider(opts: ProviderClientOptions): LlmProvider {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error("OpenAI provider requires a non-empty apiKey");
  }

  const model = opts.model ?? DEFAULT_OPENAI_MODEL;
  const baseUrl = normalizeBaseUrl(opts.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);

  return {
    name: "openai",
    model,
    async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const messages: Array<Record<string, unknown>> = [];
      if (request.system) {
        messages.push({ role: "system", content: request.system });
      }
      for (const msg of request.messages) {
        if (typeof msg.content === "string") {
          messages.push({ role: msg.role, content: msg.content });
          continue;
        }
        messages.push({
          role: msg.role,
          content: msg.content.map((part) =>
            part.type === "text"
              ? { type: "text", text: part.text }
              : {
                  type: "image_url",
                  image_url: {
                    url: `data:${part.mediaType};base64,${part.base64Data}`,
                  },
                },
          ),
        });
      }

      const body: Record<string, unknown> = {
        model,
        messages,
      };
      if (request.maxTokens !== undefined) {
        body.max_tokens = request.maxTokens;
      }

      const data = await postJson<OpenAiResponseBody>({
        fetchImpl,
        url: `${baseUrl}/v1/chat/completions`,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body,
        timeoutMs,
        apiKey,
        providerLabel: "OpenAI",
      });

      const firstChoice = Array.isArray(data?.choices)
        ? data.choices[0]
        : undefined;
      if (isPlainObject(firstChoice)) {
        assertComplete("OpenAI", firstChoice.finish_reason, ["length", "content_filter"]);
      }
      const messageObj =
        isPlainObject(firstChoice) && isPlainObject(firstChoice.message)
          ? firstChoice.message
          : undefined;
      const content = messageObj?.content;
      if (typeof content !== "string" || !content.trim()) {
        throw new Error(
          "OpenAI API returned an empty response with no choice message content",
        );
      }

      const rawUsage = isPlainObject(data?.usage) ? data.usage : undefined;
      const usage = rawUsage
        ? {
            ...(typeof rawUsage.prompt_tokens === "number"
              ? { inputTokens: rawUsage.prompt_tokens }
              : {}),
            ...(typeof rawUsage.completion_tokens === "number"
              ? { outputTokens: rawUsage.completion_tokens }
              : {}),
          }
        : undefined;

      return {
        text: content,
        model:
          typeof data?.model === "string" && data.model.trim()
            ? data.model
            : model,
        ...(usage ? { usage } : {}),
      };
    },
  };
}

/**
 * Resolves the configured LLM provider and API key from environment variables.
 */
export function createProviderFromConfig(
  options?: CreateProviderOptions,
): LlmProvider {
  const provider: AiProviderName = options?.provider ?? "anthropic";
  const defaultEnv =
    provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const apiKeyEnv = options?.apiKeyEnv ?? defaultEnv;
  const env = options?.env ?? process.env;
  const apiKey = env[apiKeyEnv]?.trim();

  if (!apiKey) {
    throw new Error(
      `Missing API key: environment variable "${apiKeyEnv}" is not set or empty`,
    );
  }

  const clientOpts: ProviderClientOptions = {
    apiKey,
    model: options?.model,
    baseUrl: options?.baseUrl,
    fetchImpl: options?.fetchImpl,
    timeoutMs: options?.timeoutMs,
  };

  if (provider === "anthropic") {
    return createAnthropicProvider(clientOpts);
  }
  if (provider === "openai") {
    return createOpenAiProvider(clientOpts);
  }
  throw new Error(`Unsupported AI provider "${String(provider)}"`);
}
