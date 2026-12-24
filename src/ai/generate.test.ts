import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmContentPart,
  LlmProvider,
} from "./provider.js";
import {
  extractYamlBlock,
  generateMaestroFlow,
  validateMaestroFlowYaml,
} from "./generate.js";

function makeTempDir(): string {
  const dir = join(tmpdir(), `mta-gen-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createFakeProvider(
  responses: Array<string | LlmCompletionResponse>,
  capturedRequests: LlmCompletionRequest[] = [],
): LlmProvider {
  let index = 0;
  return {
    name: "anthropic",
    model: "claude-sonnet-4-20250514",
    async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      capturedRequests.push(structuredClone(request));
      const next = responses[Math.min(index, responses.length - 1)];
      index++;
      if (typeof next === "string") {
        return {
          text: next,
          model: "claude-sonnet-4-20250514",
        };
      }
      return next;
    },
  };
}

test("extractYamlBlock extracts fenced yaml/yml/bare blocks and unfenced YAML", () => {
  assert.equal(
    extractYamlBlock("```yaml\nappId: com.example\n---\n- launchApp\n```"),
    "appId: com.example\n---\n- launchApp",
  );

  assert.equal(
    extractYamlBlock("```yml\r\nappId: com.example\r\n---\r\n- launchApp\r\n```"),
    "appId: com.example\n---\n- launchApp",
  );

  assert.equal(
    extractYamlBlock(
      "Here is your flow:\n\n```\nappId: com.example\n---\n- tapOn:\n    id: \"login_button\"\n```\n\nReview before merging.",
    ),
    "appId: com.example\n---\n- tapOn:\n    id: \"login_button\"",
  );

  assert.equal(
    extractYamlBlock("  appId: com.example\n---\n- launchApp  \n"),
    "appId: com.example\n---\n- launchApp",
  );
});

test("validateMaestroFlowYaml validates structure, appId, steps, fences, and tabs", () => {
  const valid = validateMaestroFlowYaml(
    'appId: "com.example.app"\ntags:\n  - smoke\n---\n- launchApp\n- tapOn:\n    id: "login_button"',
    "com.example.app",
  );
  assert.deepEqual(valid, { valid: true, errors: [] });

  const empty = validateMaestroFlowYaml("   \n  ");
  assert.equal(empty.valid, false);
  assert.match(empty.errors[0], /empty/i);

  const missingSeparator = validateMaestroFlowYaml(
    "appId: com.example.app\n- launchApp",
    "com.example.app",
  );
  assert.equal(missingSeparator.valid, false);
  assert.ok(missingSeparator.errors.some((e) => e.includes("---")));

  const missingAppId = validateMaestroFlowYaml("tags:\n  - smoke\n---\n- launchApp");
  assert.equal(missingAppId.valid, false);
  assert.ok(missingAppId.errors.some((e) => /appId/i.test(e)));

  const emptyAppId = validateMaestroFlowYaml("appId:   \n---\n- launchApp");
  assert.equal(emptyAppId.valid, false);
  assert.ok(emptyAppId.errors.some((e) => /non-empty/i.test(e)));

  const mismatchedAppId = validateMaestroFlowYaml(
    "appId: com.other.app\n---\n- launchApp",
    "com.example.app",
  );
  assert.equal(mismatchedAppId.valid, false);
  assert.ok(
    mismatchedAppId.errors.some(
      (e) => e.includes("com.other.app") && e.includes("com.example.app"),
    ),
  );

  const noSteps = validateMaestroFlowYaml(
    "appId: com.example.app\n---\n# only comments here\n",
    "com.example.app",
  );
  assert.equal(noSteps.valid, false);
  assert.ok(noSteps.errors.some((e) => /step/i.test(e)));

  const withTabs = validateMaestroFlowYaml(
    "appId: com.example.app\n---\n\t- launchApp",
    "com.example.app",
  );
  assert.equal(withTabs.valid, false);
  assert.ok(withTabs.errors.some((e) => /tab/i.test(e)));

  const withFence = validateMaestroFlowYaml(
    "```yaml\nappId: com.example.app\n---\n- launchApp\n```",
    "com.example.app",
  );
  assert.equal(withFence.valid, false);
  assert.ok(withFence.errors.some((e) => /fence/i.test(e)));
});

test("generateMaestroFlow handles screenshot, capped hierarchy, @story file, example flow, preflightEnvVar, and outputPath", async () => {
  const dir = makeTempDir();
  try {
    const storyPath = join(dir, "story.md");
    const screenshotPath = join(dir, "screen.png");
    const hierarchyPath = join(dir, "hierarchy.xml");
    const exampleFlowPath = join(dir, "example.yaml");
    const outputPath = join(dir, "nested", "flows", "checkout.yaml");

    writeFileSync(
      storyPath,
      "User opens cart and taps checkout button when authenticated.",
    );
    writeFileSync(
      screenshotPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    );
    // Exceed 40,000 chars to verify capping + truncation notice
    writeFileSync(
      hierarchyPath,
      `<node id="checkout_button">${"A".repeat(42_500)}</node>`,
    );
    writeFileSync(
      exampleFlowPath,
      'appId: com.example.app\n---\n- launchApp\n- assertVisible:\n    id: "home_title"\n',
    );

    const expectedYaml = [
      "appId: com.example.app",
      "---",
      "- launchApp",
      "- openLink: myapp://login?token=${PREFLIGHT_TOKEN}",
      "- tapOn:",
      '    id: "checkout_button"',
      "- assertVisible:",
      '    id: "order_summary"',
    ].join("\n");

    const requests: LlmCompletionRequest[] = [];
    const provider = createFakeProvider(
      [
        {
          text: `\`\`\`yaml\n${expectedYaml}\n\`\`\``,
          model: "claude-sonnet-4-20250514",
          usage: { inputTokens: 320, outputTokens: 64 },
        },
      ],
      requests,
    );

    const result = await generateMaestroFlow(
      {
        appId: "com.example.app",
        story: `@${storyPath}`,
        screenshotPath,
        hierarchyPath,
        exampleFlowPath,
        preflightEnvVar: "PREFLIGHT_TOKEN",
        outputPath,
      },
      provider,
    );

    assert.equal(result.yaml, expectedYaml);
    assert.equal(result.attempts, 1);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-sonnet-4-20250514");
    assert.equal(result.outputPath, outputPath);
    assert.deepEqual(result.usage, { inputTokens: 320, outputTokens: 64 });

    assert.equal(readFileSync(outputPath, "utf8"), `${expectedYaml}\n`);

    assert.equal(requests.length, 1);
    const req = requests[0];
    assert.equal(req.temperature, 0);
    assert.match(req.system ?? "", /testTag/);
    assert.match(req.system ?? "", /accessibilityIdentifier/);
    assert.match(req.system ?? "", /\$\{PREFLIGHT_TOKEN\}/);
    assert.match(req.system ?? "", /appId: com\.example\.app/);

    const userContent = req.messages[0].content as LlmContentPart[];
    assert.equal(userContent[0].type, "image");
    assert.equal(userContent[1].type, "text");

    const promptText = (userContent[1] as { type: "text"; text: string }).text;
    assert.match(
      promptText,
      /User opens cart and taps checkout button when authenticated\./,
    );
    assert.match(promptText, /TRUNCATED: accessibility hierarchy exceeded 40000/);
    assert.match(promptText, /home_title/);
    assert.match(promptText, /\$\{PREFLIGHT_TOKEN\}/);
    assert.ok(!promptText.includes("A".repeat(41_000)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateMaestroFlow repairs invalid YAML on retry and accumulates usage", async () => {
  const requests: LlmCompletionRequest[] = [];
  const validYaml = "appId: com.example.app\n---\n- launchApp\n- tapOn:\n    id: \"pay_btn\"";

  const provider = createFakeProvider(
    [
      {
        text: "appId: com.wrong.app\n- launchApp",
        model: "claude-sonnet-4-20250514",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      {
        text: `\`\`\`yaml\n${validYaml}\n\`\`\``,
        model: "claude-sonnet-4-20250514",
        usage: { inputTokens: 140, outputTokens: 35 },
      },
    ],
    requests,
  );

  const result = await generateMaestroFlow(
    {
      appId: "com.example.app",
      story: "Tap the pay button after launch.",
      maxAttempts: 2,
    },
    provider,
  );

  assert.equal(result.attempts, 2);
  assert.equal(result.yaml, validYaml);
  assert.deepEqual(result.usage, { inputTokens: 240, outputTokens: 55 });

  assert.equal(requests.length, 2);
  const retryMessages = requests[1].messages;
  assert.equal(retryMessages.length, 3);
  assert.equal(retryMessages[1].role, "assistant");
  assert.equal(retryMessages[1].content, "appId: com.wrong.app\n- launchApp");
  assert.equal(retryMessages[2].role, "user");
  assert.match(String(retryMessages[2].content), /---/);
});

test("generateMaestroFlow throws without writing outputPath when all attempts fail validation", async () => {
  const dir = makeTempDir();
  try {
    const outputPath = join(dir, "should-not-exist", "flow.yaml");
    const requests: LlmCompletionRequest[] = [];
    const provider = createFakeProvider(
      [
        "appId: com.wrong.app\n---\n\t- launchApp",
        "appId: com.still.wrong\n---\n# no steps",
      ],
      requests,
    );

    await assert.rejects(
      () =>
        generateMaestroFlow(
          {
            appId: "com.example.app",
            story: "Verify home screen loads.",
            outputPath,
            maxAttempts: 2,
          },
          provider,
        ),
      (err: Error) => {
        assert.match(err.message, /failed validation after 2 attempt\(s\)/i);
        assert.match(err.message, /com\.still\.wrong/);
        assert.match(err.message, /step/i);
        return true;
      },
    );

    assert.equal(requests.length, 2);
    assert.equal(existsSync(outputPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateMaestroFlowYaml handles appId with inline YAML comments", () => {
  const validWithComment = validateMaestroFlowYaml(
    "appId: com.example.app # android\n---\n- launchApp",
    "com.example.app",
  );
  assert.deepEqual(validWithComment, { valid: true, errors: [] });

  const mismatchWithComment = validateMaestroFlowYaml(
    "appId: com.other.app # android\n---\n- launchApp",
    "com.example.app",
  );
  assert.equal(mismatchWithComment.valid, false);
  assert.ok(
    mismatchWithComment.errors.some(
      (e) => e.includes("com.other.app") && e.includes("com.example.app"),
    ),
  );
});

test("generateMaestroFlow clamps maxAttempts to 1..3 and rejects NaN or non-finite values", async () => {
  const providerLow = createFakeProvider([
    "appId: com.wrong\n---\n- launchApp",
    "appId: com.example.app\n---\n- launchApp",
  ]);
  await assert.rejects(
    () =>
      generateMaestroFlow(
        {
          appId: "com.example.app",
          story: "Launch app.",
          maxAttempts: 0,
        },
        providerLow,
      ),
    /failed validation after 1 attempt\(s\)/i,
  );

  const requestsHigh: LlmCompletionRequest[] = [];
  const providerHigh = createFakeProvider(
    [
      "bad 1",
      "bad 2",
      "appId: com.example.app\n---\n- launchApp",
      "appId: com.example.app\n---\n- launchApp",
    ],
    requestsHigh,
  );
  const clampedHigh = await generateMaestroFlow(
    {
      appId: "com.example.app",
      story: "Launch app.",
      maxAttempts: 10,
    },
    providerHigh,
  );
  assert.equal(clampedHigh.attempts, 3);
  assert.equal(requestsHigh.length, 3);

  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(
      () =>
        generateMaestroFlow(
          {
            appId: "com.example.app",
            story: "Launch app.",
            maxAttempts: invalid,
          },
          providerLow,
        ),
      /Invalid maxAttempts/,
    );
  }
});

test("generateMaestroFlow reports contextual errors for missing @story, hierarchy, and example files and bounds huge hierarchies", async () => {
  const dir = makeTempDir();
  try {
    const provider = createFakeProvider(["appId: com.example.app\n---\n- launchApp"]);

    await assert.rejects(
      () =>
        generateMaestroFlow(
          {
            appId: "com.example.app",
            story: `@${join(dir, "missing-story.md")}`,
          },
          provider,
        ),
      /Failed to read story file at/,
    );

    await assert.rejects(
      () =>
        generateMaestroFlow(
          {
            appId: "com.example.app",
            story: "Verify screen",
            hierarchyPath: join(dir, "missing-hierarchy.xml"),
          },
          provider,
        ),
      /Failed to read accessibility hierarchy at/,
    );

    await assert.rejects(
      () =>
        generateMaestroFlow(
          {
            appId: "com.example.app",
            story: "Verify screen",
            exampleFlowPath: join(dir, "missing-example.yaml"),
          },
          provider,
        ),
      /Failed to read example flow at/,
    );

    // Hierarchy larger than 40,000 * 4 bytes (200 KB) should be bounded and truncated
    const hugeHierarchyPath = join(dir, "huge-hierarchy.xml");
    writeFileSync(hugeHierarchyPath, "H".repeat(200 * 1024), "utf8");
    const captured: LlmCompletionRequest[] = [];
    const hugeProvider = createFakeProvider(
      ["appId: com.example.app\n---\n- launchApp"],
      captured,
    );
    await generateMaestroFlow(
      {
        appId: "com.example.app",
        story: "Verify huge hierarchy handling.",
        hierarchyPath: hugeHierarchyPath,
      },
      hugeProvider,
    );
    const promptText = (
      (captured[0].messages[0].content as LlmContentPart[]).find(
        (p): p is { type: "text"; text: string } => p.type === "text",
      )
    )?.text ?? "";
    assert.match(promptText, /TRUNCATED: accessibility hierarchy exceeded 40000/);
    assert.match(promptText, /original size: 204800 bytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateMaestroFlow sends every element of a pretty-printed Maestro hierarchy", async () => {
  const dir = makeTempDir();
  try {
    const hierarchyPath = join(dir, "hierarchy.json");
    const children = Array.from({ length: 500 }, (_, i) => ({ attributes: { text: `row-${i}` } }));
    const pretty = JSON.stringify({ children }, null, 4);
    assert.ok(pretty.length > 40_000);
    writeFileSync(hierarchyPath, pretty);

    const requests: LlmCompletionRequest[] = [];
    await generateMaestroFlow(
      { appId: "com.app", story: "Open the last row.", hierarchyPath },
      createFakeProvider(["```yaml\nappId: com.app\n---\n- launchApp\n```"], requests),
    );
    const prompt = JSON.stringify(requests[0].messages);
    assert.ok(prompt.includes("row-499"));
    assert.doesNotMatch(prompt, /TRUNCATED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
