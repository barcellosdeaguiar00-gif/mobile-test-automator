import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectDebugArtifacts, extractJsonBlock, formatTriageMarkdown, readBoundedTextFile, triageFailure, triageReportSchema, } from "./triage.js";
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "triage-test-"));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}
function createFakeProvider(handler, overrides) {
    const requests = [];
    const provider = {
        name: overrides?.name ?? "anthropic",
        model: overrides?.model ?? "claude-sonnet-4-20250514",
        async complete(request) {
            requests.push(request);
            return handler(request);
        },
    };
    return { provider, requests };
}
test("extractJsonBlock handles json fences, plain fences, and prose with nested braces", () => {
    assert.equal(extractJsonBlock('Here is the result:\n```json\n{"classification":"unknown"}\n```\nThanks!'), '{"classification":"unknown"}');
    assert.equal(extractJsonBlock('```\n{"classification":"real_regression","nested":{"a":1}}\n```'), '{"classification":"real_regression","nested":{"a":1}}');
    assert.equal(extractJsonBlock('Analysis complete: {"classification":"broken_selector","summary":"Failed at {step 2}","rootCause":"Renamed"} end of text.'), '{"classification":"broken_selector","summary":"Failed at {step 2}","rootCause":"Renamed"}');
});
test("collectDebugArtifacts validates directory and collects nested screenshots and logs with caps", async () => {
    await withTempDir((dir) => {
        assert.throws(() => collectDebugArtifacts(join(dir, "missing")), /does not exist/);
        const notADir = join(dir, "file.txt");
        writeFileSync(notADir, "hello");
        assert.throws(() => collectDebugArtifacts(notADir), /not a directory/);
        const debugDir = join(dir, "debug");
        const nestedDir = join(debugDir, "nested");
        mkdirSync(nestedDir, { recursive: true });
        // Create 5 images: 2 non-screenshots + 3 screenshots (plus 1 older screenshot)
        const oldImg = join(debugDir, "other-a.png");
        const newNonScreenshot = join(debugDir, "banner.webp");
        const shotOld = join(nestedDir, "screenshot-1.png");
        const shotMid = join(nestedDir, "screenshot-2.jpg");
        const shotNew = join(debugDir, "screenshot-3.jpeg");
        writeFileSync(oldImg, FAKE_PNG);
        writeFileSync(newNonScreenshot, FAKE_PNG);
        writeFileSync(shotOld, FAKE_PNG);
        writeFileSync(shotMid, FAKE_PNG);
        writeFileSync(shotNew, FAKE_PNG);
        utimesSync(oldImg, new Date(1_700_000_001_000), new Date(1_700_000_001_000));
        utimesSync(shotOld, new Date(1_700_000_002_000), new Date(1_700_000_002_000));
        utimesSync(shotMid, new Date(1_700_000_003_000), new Date(1_700_000_003_000));
        utimesSync(shotNew, new Date(1_700_000_004_000), new Date(1_700_000_004_000));
        utimesSync(newNonScreenshot, new Date(1_700_000_005_000), new Date(1_700_000_005_000));
        // Create 12 text artifacts; one exceeds 16,000 chars
        for (let i = 1; i <= 12; i++) {
            const p = join(i % 2 === 0 ? nestedDir : debugDir, `artifact-${String(i).padStart(2, "0")}.log`);
            const content = i === 12 ? "X".repeat(20_000) : `log line ${i}`;
            writeFileSync(p, content);
            const ts = new Date(1_700_000_000_000 + i * 1_000);
            utimesSync(p, ts, ts);
        }
        // Unsupported extension should be ignored
        writeFileSync(join(debugDir, "binary.bin"), "ignored");
        const collected = collectDebugArtifacts(debugDir);
        assert.equal(collected.images.length, 3);
        assert.deepEqual(collected.images, [shotNew, shotMid, shotOld]);
        assert.equal(collected.textFiles.length, 10);
        // Most recent (12) is first and truncated cleanly within 16,000 chars
        assert.equal(collected.textFiles[0].path, join(nestedDir, "artifact-12.log"));
        assert.equal(collected.textFiles[0].truncated, true);
        assert.ok(collected.textFiles[0].content.length <= 16_000);
        assert.match(collected.textFiles[0].content, /truncated/);
        assert.equal(collected.textFiles[1].truncated, false);
    });
});
test("collectDebugArtifacts reaches the newest run in a debug directory full of older runs", async () => {
    await withTempDir((dir) => {
        const runStartedAt = 1_700_000_100_000;
        for (let i = 0; i < 40; i++) {
            const runDir = join(dir, `run-${String(i).padStart(2, "0")}`);
            mkdirSync(runDir);
            for (const name of ["screenshot.png", "maestro.log", "commands.json"]) {
                const path = join(runDir, name);
                writeFileSync(path, name === "screenshot.png" ? FAKE_PNG : "[]");
                const mtime = new Date(i === 39 ? runStartedAt : runStartedAt - 1_000);
                utimesSync(path, mtime, mtime);
            }
        }
        const newest = join(dir, "run-39");
        assert.equal(collectDebugArtifacts(dir).images[0], join(newest, "screenshot.png"));
        const currentRun = collectDebugArtifacts(dir, undefined, runStartedAt);
        assert.deepEqual(currentRun.images, [join(newest, "screenshot.png")]);
        assert.deepEqual(currentRun.textFiles.map((f) => f.path), [join(newest, "commands.json"), join(newest, "maestro.log")]);
    });
});
test("triageFailure on a folder of flows sends every flow and the failed flow's evidence first", async () => {
    await withTempDir(async (dir) => {
        const flowsDir = join(dir, "suite");
        mkdirSync(flowsDir);
        const debugDir = join(dir, "debug");
        const names = ["a_ok", "b_fail", "c_ok", "d_ok", "e_ok"];
        names.forEach((name, i) => {
            writeFileSync(join(flowsDir, `${name}.yaml`), `appId: com.app\n---\n- tapOn: ${name}\n`);
            const files = ["commands.json", "manifest.json", "maestro.log"];
            if (name === "b_fail")
                files.push("screen-hierarchy/step-004.json");
            for (const file of files) {
                const path = join(debugDir, name, file);
                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, "{}");
                // Maestro ran the failing flow first, so its files are the oldest.
                const mtime = name === "b_fail" ? 1_700_000_000 : 1_700_000_100 + i;
                utimesSync(path, mtime, mtime);
            }
        });
        mkdirSync(join(flowsDir, "k8s"));
        writeFileSync(join(flowsDir, "k8s", "secret.yaml"), "kind: Secret\npassword: hunter2\n");
        mkdirSync(join(flowsDir, "folder.yaml"));
        let prompt = "";
        const result = await triageFailure({ flowPath: flowsDir, debugDir }, {
            name: "anthropic",
            model: "stub",
            complete: async (request) => {
                prompt = JSON.stringify(request.messages);
                return {
                    text: JSON.stringify({
                        classification: "unknown",
                        confidence: "low",
                        summary: "s",
                        rootCause: "r",
                    }),
                    model: "stub",
                };
            },
        });
        for (const name of names)
            assert.ok(prompt.includes(`- tapOn: ${name}`));
        assert.ok(!prompt.includes("hunter2"));
        assert.deepEqual(result.artifactsCollected.textFiles.slice(0, 4).sort(), ["commands.json", "maestro.log", "manifest.json", "screen-hierarchy/step-004.json"].map((file) => join(debugDir, "b_fail", file)));
    });
});
test("collectDebugArtifacts keeps the device log and the start of crash reports when many flows fail", async () => {
    await withTempDir((dir) => {
        const deviceLog = join(dir, "device.log");
        writeFileSync(deviceLog, "app log");
        for (const flow of ["a", "b", "c"]) {
            mkdirSync(join(dir, flow, "screen-hierarchy"), { recursive: true });
            writeFileSync(join(dir, flow, "screen-hierarchy", "step-001.json"), "{}");
            for (const name of ["commands.json", "manifest.json", "maestro.log", "crash-report.txt"]) {
                writeFileSync(join(dir, flow, name), `EXC_CRASH\n${"frame\n".repeat(5_000)}`);
            }
        }
        // Newer than everything else, as `run` captures it after Maestro.
        const later = new Date(Date.now() + 1_000);
        utimesSync(deviceLog, later, later);
        const { textFiles } = collectDebugArtifacts(dir);
        assert.equal(textFiles[0].path, deviceLog);
        const crash = textFiles.find((f) => f.path.endsWith("crash-report.txt"));
        assert.match(crash?.content ?? "", /^EXC_CRASH/);
    });
});
test("collectDebugArtifacts keeps the end of logs and the whole of a pretty-printed hierarchy", async () => {
    await withTempDir((dir) => {
        writeFileSync(join(dir, "device-logcat.txt"), `boot\n${"noise\n".repeat(50_000)}FATAL EXCEPTION: main`);
        const hierarchy = {
            children: Array.from({ length: 400 }, (_, i) => ({
                attributes: { text: `row ${i}`, enabled: "true" },
            })),
        };
        mkdirSync(join(dir, "screen-hierarchy"));
        writeFileSync(join(dir, "screen-hierarchy", "step-005.json"), JSON.stringify(hierarchy, null, 2));
        const { textFiles } = collectDebugArtifacts(dir);
        const log = textFiles.find((f) => f.path.endsWith("device-logcat.txt"));
        assert.equal(log.truncated, true);
        assert.ok(log.content.length <= 16_000);
        assert.match(log.content, /^\[truncated to last 16000 chars/);
        assert.match(log.content, /FATAL EXCEPTION: main$/);
        const screen = textFiles.find((f) => f.path.endsWith("step-005.json"));
        assert.equal(screen.truncated, false);
        assert.deepEqual(JSON.parse(screen.content), hierarchy);
    });
});
test("readBoundedTextFile does not leak part of a secret cut at the start of a kept tail", async () => {
    await withTempDir((dir) => {
        const path = join(dir, "device.log");
        const secret = "s3cr3t-token-value";
        // The kept tail would begin inside the secret if text were cut before redaction.
        writeFileSync(path, `${"x".repeat(300)}${secret}${"y".repeat(130)}`);
        const { content } = readBoundedTextFile(path, 200, "log", (text) => text.replaceAll(secret, "[REDACTED]"), "end");
        assert.doesNotMatch(content, /token|value/);
        assert.match(content, /y{130}$/);
    });
});
test("triageFailure classifies broken_selector, sends multimodal parts, writes outputs, and leaves flowPath untouched", async () => {
    await withTempDir(async (dir) => {
        const originalFlow = "appId: com.example.app\n---\n- launchApp\n- tapOn:\n    id: old_submit_btn\n";
        const flowPath = join(dir, "flows", "checkout.yaml");
        mkdirSync(join(dir, "flows"), { recursive: true });
        writeFileSync(flowPath, originalFlow, "utf-8");
        const debugDir = join(dir, "debug");
        mkdirSync(debugDir, { recursive: true });
        const screenshotPath = join(debugDir, "screenshot-failure.png");
        const logPath = join(debugDir, "maestro.log");
        writeFileSync(screenshotPath, FAKE_PNG);
        writeFileSync(logPath, "Element not found: id=old_submit_btn");
        const expectedReport = {
            classification: "broken_selector",
            confidence: "high",
            summary: "Submit button testTag was renamed from old_submit_btn to confirm_order_btn.",
            rootCause: "Screenshot and view hierarchy show Confirm Order button with id confirm_order_btn.",
            failedStep: "tapOn: { id: old_submit_btn }",
            selectorFix: {
                oldSelector: "id: old_submit_btn",
                suggestedSelector: "id: confirm_order_btn",
                reason: "Updated Compose testTag observed on the primary CTA button.",
                patchedFlowYaml: "appId: com.example.app\n---\n- launchApp\n- tapOn:\n    id: confirm_order_btn\n",
            },
            recommendedActions: [
                "Review and apply the suggested selector patch in a PR.",
                "Re-run checkout flow on Android and iOS.",
            ],
        };
        const { provider, requests } = createFakeProvider(async () => ({
            text: "```json\n" + JSON.stringify(expectedReport) + "\n```",
            model: "claude-sonnet-4-20250514",
            usage: { inputTokens: 1200, outputTokens: 250 },
        }));
        const outputPath = join(dir, "reports", "nested", "triage.md");
        const jsonOutputPath = join(dir, "reports", "nested", "triage.json");
        const result = await triageFailure({
            flowPath,
            debugDir,
            outputPath,
            jsonOutputPath,
        }, provider);
        assert.deepEqual(result.report, expectedReport);
        assert.equal(result.provider, "anthropic");
        assert.equal(result.model, "claude-sonnet-4-20250514");
        assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 250 });
        assert.deepEqual(result.artifactsCollected, {
            images: [screenshotPath],
            textFiles: [logPath],
        });
        assert.equal(result.outputPath, outputPath);
        assert.equal(result.jsonOutputPath, jsonOutputPath);
        // Verify multimodal parts sent to provider
        assert.equal(requests.length, 1);
        const req = requests[0];
        assert.match(req.system ?? "", /ONLY a single valid JSON object/);
        const parts = req.messages[0].content;
        assert.ok(Array.isArray(parts));
        assert.ok(parts.some((p) => p.type === "text" && p.text.includes("old_submit_btn")));
        assert.ok(parts.some((p) => p.type === "text" && p.text.includes("Element not found")));
        assert.ok(parts.some((p) => p.type === "image" &&
            p.mediaType === "image/png" &&
            p.base64Data === FAKE_PNG.toString("base64")));
        // Verify written Markdown & JSON outputs
        assert.equal(readFileSync(outputPath, "utf-8"), result.markdown);
        assert.match(result.markdown, /broken_selector/);
        assert.match(result.markdown, /suggested PR fix/);
        assert.match(result.markdown, /confirm_order_btn/);
        assert.deepEqual(triageReportSchema.parse(JSON.parse(readFileSync(jsonOutputPath, "utf-8"))), expectedReport);
        // Original flowPath must remain strictly untouched
        assert.equal(readFileSync(flowPath, "utf-8"), originalFlow);
    });
});
test("triageFailure classifies real_regression from JUnit and before/after artifacts", async () => {
    await withTempDir(async (dir) => {
        const flowPath = join(dir, "login.yaml");
        const junitPath = join(dir, "junit.xml");
        const beforeShot = join(dir, "before.png");
        const afterShot = join(dir, "after.jpg");
        const beforeHierarchy = join(dir, "before.json");
        const afterHierarchy = join(dir, "after.json");
        writeFileSync(flowPath, "appId: com.example.app\n---\n- assertVisible: Welcome\n");
        writeFileSync(junitPath, '<testsuite failures="1"><testcase name="login"><failure>Timed out waiting for Welcome</failure></testcase></testsuite>');
        writeFileSync(beforeShot, FAKE_PNG);
        writeFileSync(afterShot, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
        writeFileSync(beforeHierarchy, '{"screen":"login"}');
        writeFileSync(afterHierarchy, '{"screen":"error_banner","text":"500 Internal Server Error"}');
        const regressionReport = {
            classification: "real_regression",
            confidence: "high",
            summary: "Login screen displays a 500 Internal Server Error banner instead of Welcome.",
            rootCause: "After screenshot and UI hierarchy show HTTP 500 error state after valid login submission.",
            failedStep: "assertVisible: Welcome",
            recommendedActions: ["Check auth backend logs for 500 responses."],
        };
        const { provider, requests } = createFakeProvider(async () => ({
            text: JSON.stringify(regressionReport),
            model: "gpt-4o",
        }), { name: "openai", model: "gpt-4o" });
        const result = await triageFailure({
            flowPath,
            junitPath,
            beforeScreenshotPath: beforeShot,
            afterScreenshotPath: afterShot,
            beforeHierarchyPath: beforeHierarchy,
            afterHierarchyPath: afterHierarchy,
        }, provider);
        assert.equal(result.report.classification, "real_regression");
        assert.equal(result.provider, "openai");
        assert.equal(result.model, "gpt-4o");
        assert.deepEqual(result.artifactsCollected, {
            images: [beforeShot, afterShot],
            textFiles: [junitPath, beforeHierarchy, afterHierarchy],
        });
        const parts = requests[0].messages[0].content;
        const images = parts.filter((p) => p.type === "image");
        assert.equal(images.length, 2);
        assert.equal(images[0].mediaType, "image/png");
        assert.equal(images[1].mediaType, "image/jpeg");
        assert.ok(parts.some((p) => p.type === "text" && p.text.includes("500 Internal Server Error")));
        assert.ok(parts.some((p) => p.type === "text" && p.text.includes("Timed out waiting for Welcome")));
    });
});
test("triageFailure rejects invalid JSON and schema mismatch without writing output files", async () => {
    await withTempDir(async (dir) => {
        const flowPath = join(dir, "flow.yaml");
        writeFileSync(flowPath, "appId: com.example.app\n---\n- launchApp\n");
        const mdOut = join(dir, "out", "report.md");
        const jsonOut = join(dir, "out", "report.json");
        const badJsonProvider = createFakeProvider(async () => ({
            text: "Sorry, I could not format JSON properly {not valid}",
            model: "claude-sonnet-4-20250514",
        })).provider;
        await assert.rejects(() => triageFailure({ flowPath, outputPath: mdOut, jsonOutputPath: jsonOut }, badJsonProvider), /Invalid JSON in triage LLM response/);
        assert.equal(existsSync(mdOut), false);
        assert.equal(existsSync(jsonOut), false);
        const badSchemaProvider = createFakeProvider(async () => ({
            text: JSON.stringify({
                classification: "not_a_valid_enum",
                confidence: "high",
                summary: "x",
                rootCause: "y",
            }),
            model: "claude-sonnet-4-20250514",
        })).provider;
        await assert.rejects(() => triageFailure({ flowPath, outputPath: mdOut, jsonOutputPath: jsonOut }, badSchemaProvider), /Invalid triage report schema from LLM/);
        assert.equal(existsSync(mdOut), false);
        assert.equal(existsSync(jsonOut), false);
    });
});
test("formatTriageMarkdown renders all triage sections cleanly", () => {
    const md = formatTriageMarkdown({
        classification: "broken_selector",
        confidence: "medium",
        summary: "Button label changed.",
        rootCause: "UI copy updated from Sign In to Continue.",
        failedStep: "tapOn: Sign In",
        selectorFix: {
            oldSelector: "Sign In",
            suggestedSelector: "Continue",
            reason: "New CTA copy visible in failure screenshot.",
            patchedFlowYaml: "- tapOn: Continue\n",
        },
        recommendedActions: ["Update selector in PR", "Verify iOS localization"],
    }, {
        flowPath: "flows/login.yaml",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
    });
    assert.match(md, /^## AI Failure Triage Report/m);
    assert.match(md, /\*\*Classification:\*\* `broken_selector` \(Broken Selector\) \| \*\*Confidence:\*\* `medium`/);
    assert.match(md, /\*\*Flow:\*\* `flows\/login\.yaml` \| \*\*Model:\*\* `anthropic\/claude-sonnet-4-20250514`/);
    assert.match(md, /### Summary\n\nButton label changed\./);
    assert.match(md, /### Root Cause\n\nUI copy updated from Sign In to Continue\./);
    assert.match(md, /### Failed Step\n\n`tapOn: Sign In`/);
    assert.match(md, /### Suggested Selector Fix/);
    assert.match(md, /suggested PR fix/);
    assert.match(md, /- \*\*Old Selector:\*\* `Sign In`/);
    assert.match(md, /- \*\*Suggested Selector:\*\* `Continue`/);
    assert.match(md, /```yaml\n- tapOn: Continue\n```/);
    assert.match(md, /### Recommended Actions\n\n- Update selector in PR\n- Verify iOS localization/);
});
test("extractJsonBlock ignores preceding YAML fences and ${PREFLIGHT_TOKEN} placeholders", () => {
    const withPrecedingYaml = [
        "Here is the context flow:",
        "```yaml",
        "- openLink: myapp://auth?token=${PREFLIGHT_TOKEN}",
        "- tapOn:",
        "    id: submit",
        "```",
        "And here is the structured report:",
        "```json",
        '{"classification":"broken_selector","confidence":"high","summary":"Moved button","rootCause":"Renamed"}',
        "```",
    ].join("\n");
    assert.equal(extractJsonBlock(withPrecedingYaml), '{"classification":"broken_selector","confidence":"high","summary":"Moved button","rootCause":"Renamed"}');
    const proseWithPlaceholder = 'Note: ${PREFLIGHT_TOKEN} and {invalid} precede {"classification":"unknown","confidence":"low","summary":"s","rootCause":"r"}';
    assert.equal(extractJsonBlock(proseWithPlaceholder), '{"classification":"unknown","confidence":"low","summary":"s","rootCause":"r"}');
    const bareAfterInvalidFence = [
        "```yaml",
        "- openLink: myapp://auth?token=${PREFLIGHT_TOKEN}",
        "```",
        "```",
        '{"classification":"real_regression","confidence":"medium","summary":"Crash","rootCause":"NPE"}',
        "```",
    ].join("\n");
    assert.equal(extractJsonBlock(bareAfterInvalidFence), '{"classification":"real_regression","confidence":"medium","summary":"Crash","rootCause":"NPE"}');
});
test("triageFailure normalizes null optional fields in LLM JSON to undefined", async () => {
    await withTempDir(async (dir) => {
        const flowPath = join(dir, "flow.yaml");
        writeFileSync(flowPath, "appId: com.example.app\n---\n- launchApp\n");
        const { provider } = createFakeProvider(async () => ({
            text: JSON.stringify({
                classification: "environment_flaky",
                confidence: "low",
                summary: "Emulator timed out booting.",
                rootCause: "Transient CI cold boot delay.",
                failedStep: null,
                selectorFix: null,
                recommendedActions: null,
            }),
            model: "claude-sonnet-4-20250514",
        }));
        const result = await triageFailure({ flowPath }, provider);
        assert.equal(result.report.failedStep, undefined);
        assert.equal(result.report.selectorFix, undefined);
        assert.equal(result.report.recommendedActions, undefined);
        const parsedWithNullPatchedYaml = triageReportSchema.parse({
            classification: "broken_selector",
            confidence: "high",
            summary: "Selector changed",
            rootCause: "Renamed tag",
            selectorFix: {
                oldSelector: "old_id",
                suggestedSelector: "new_id",
                reason: "Updated tag",
                patchedFlowYaml: null,
            },
        });
        assert.equal(parsedWithNullPatchedYaml.selectorFix?.patchedFlowYaml, undefined);
    });
});
test("triageFailure redacts secretsToRedact from logs, artifacts, and written outputs", async () => {
    await withTempDir(async (dir) => {
        const secret = "tok_live_super_secret_999";
        const flowPath = join(dir, "flow.yaml");
        const debugDir = join(dir, "debug");
        const junitPath = join(dir, "junit.xml");
        const outputPath = join(dir, "out", "triage.md");
        const jsonOutputPath = join(dir, "out", "triage.json");
        mkdirSync(debugDir, { recursive: true });
        writeFileSync(flowPath, `appId: com.example\n---\n- openLink: myapp://cb?t=${secret}\n`);
        writeFileSync(junitPath, `<failure>Auth failed for token=${encodeURIComponent(secret)}</failure>`);
        writeFileSync(join(debugDir, "http.log"), `Authorization: Bearer ${secret}\n`);
        const { provider, requests } = createFakeProvider(async () => ({
            text: JSON.stringify({
                classification: "real_regression",
                confidence: "high",
                summary: `Request rejected for ${secret}`,
                rootCause: `Server returned 500 on ${secret}`,
                failedStep: `openLink ${secret}`,
                recommendedActions: [`Rotate ${secret}`],
            }),
            model: "claude-sonnet-4-20250514",
        }));
        const result = await triageFailure({
            flowPath,
            debugDir,
            junitPath,
            outputPath,
            jsonOutputPath,
            secretsToRedact: [secret],
        }, provider);
        const sentText = requests[0].messages[0].content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n");
        assert.ok(!sentText.includes(secret), "secret must not be sent to LLM");
        assert.ok(!sentText.includes(encodeURIComponent(secret)), "encoded secret must not be sent to LLM");
        assert.match(sentText, /\[REDACTED\]/);
        assert.ok(!result.markdown.includes(secret));
        assert.ok(!readFileSync(outputPath, "utf-8").includes(secret));
        assert.ok(!readFileSync(jsonOutputPath, "utf-8").includes(secret));
        assert.equal(result.report.summary, "Request rejected for [REDACTED]");
    });
});
test("readBoundedTextFile and collectDebugArtifacts bound large files, support .gif, and skip broken entries", async () => {
    await withTempDir((dir) => {
        const hugeLogPath = join(dir, "huge.log");
        // 100 KB > 16_000 * 4 bytes (64 KB)
        writeFileSync(hugeLogPath, "L".repeat(100 * 1024), "utf-8");
        const bounded = readBoundedTextFile(hugeLogPath, 500, "huge log");
        assert.equal(bounded.truncated, true);
        assert.ok(bounded.content.length <= 500);
        assert.match(bounded.content, /truncated to 500 chars/);
        assert.match(bounded.content, /original size 102400 bytes/);
        // Multi-byte UTF-8 file larger than maxChars
        const utf8Path = join(dir, "utf8.log");
        writeFileSync(utf8Path, "é".repeat(600), "utf-8");
        const boundedUtf8 = readBoundedTextFile(utf8Path, 300, "utf8 log");
        assert.equal(boundedUtf8.truncated, true);
        assert.ok(boundedUtf8.content.length <= 300);
        const debugDir = join(dir, "debug");
        mkdirSync(debugDir, { recursive: true });
        writeFileSync(join(debugDir, "big-debug.log"), "D".repeat(90 * 1024), "utf-8");
        writeFileSync(join(debugDir, "screenshot-anim.gif"), Buffer.from("GIF89a"));
        // Broken symlink whose statSync fails should not abort collection
        symlinkSync(join(dir, "does-not-exist.log"), join(debugDir, "broken.log"));
        const collected = collectDebugArtifacts(debugDir);
        assert.deepEqual(collected.images, [join(debugDir, "screenshot-anim.gif")]);
        assert.equal(collected.textFiles.length, 1);
        assert.equal(collected.textFiles[0].truncated, true);
        assert.ok(collected.textFiles[0].content.length <= 16_000);
    });
});
