import { z } from "zod";
import { readFileSync, writeFileSync } from "node:fs";

const loginSchema = z
  .discriminatedUnion("mode", [
    z.object({
      mode: z.literal("api"),
      endpoint: z.string(),
      tokenPath: z.string(),
    }),
    z.object({
      mode: z.literal("ui"),
      flowPath: z.string(),
    }),
  ]);

export const configSchema = z.object({
  preflight: z.object({
    login: loginSchema,
  }),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(path = "mobile-test-automator.config.json"): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    throw new Error(`Failed to read config file at "${path}": ${(err as Error).message}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse config file at "${path}" as JSON: ${(err as Error).message}`);
  }

  const result = configSchema.safeParse(json);
  if (!result.success) {
    throw new Error(`Invalid config file at "${path}": ${result.error.message}`);
  }

  return result.data;
}

export function writeConfig(config: Config, path = "mobile-test-automator.config.json"): void {
  const result = configSchema.safeParse(config);
  if (!result.success) {
    throw new Error(`Invalid config: ${result.error.message}`);
  }

  writeFileSync(path, JSON.stringify(result.data, null, 2));
}
