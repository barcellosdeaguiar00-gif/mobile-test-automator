import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTailExcerpt, executionReportSchema, formatExecutionReportMarkdown, junitTestSummarySchema, parseJunitXml, readJunitReport, redactExecutionReport, writeExecutionReport, } from "./report.js";
function withTempDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), "report-test-"));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}
test("parseJunitXml parses passed, failed, error, skipped, CDATA, entities, and self-closing testcases", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Maestro JUnit Output -->
<testsuites name="Mobile Suite" time="14.5">
  <testsuite name="Auth &amp; Checkout" tests="4" failures="1" errors="1" skipped="1" time="14.5">
    <testcase name="login_success &quot;fast&quot;" classname="com.app.AuthTest" time="2.25"/>
    <testcase name="submit_order &gt; tap" classname="com.app.CheckoutTest" time="6.5">
      <failure message="Assertion &amp;lt;failed&amp;gt;: &apos;Pay&apos; missing" type="AssertionError"><![CDATA[at step 4 (<Button text="Pay" &amp; literal>)
  expected element to be visible]]></failure>
    </testcase>
    <testcase name="crash_on_resume" classname="com.app.CheckoutTest" time="4.75">
      <error message="Unhandled crash" type="RuntimeException">java.lang.IllegalStateException: Boom&#10;&#x09;at Screen.kt:42&#x27;</error>
    </testcase>
    <testcase name="biometric_prompt" classname="com.app.AuthTest" time="1.0">
      <skipped message="Emulator lacks biometrics"/>
    </testcase>
  </testsuite>
</testsuites>`;
    const summary = parseJunitXml(xml);
    assert.doesNotThrow(() => junitTestSummarySchema.parse(summary));
    assert.equal(summary.suiteName, "Auth & Checkout");
    assert.equal(summary.total, 4);
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 2);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.durationSeconds, 14.5);
    assert.equal(summary.cases.length, 4);
    assert.deepEqual(summary.cases[0], {
        name: 'login_success "fast"',
        classname: "com.app.AuthTest",
        status: "passed",
        durationSeconds: 2.25,
    });
    assert.deepEqual(summary.cases[1], {
        name: "submit_order > tap",
        classname: "com.app.CheckoutTest",
        status: "failed",
        durationSeconds: 6.5,
        failureMessage: "Assertion &lt;failed&gt;: 'Pay' missing",
        failureType: "AssertionError",
        stacktrace: 'at step 4 (<Button text="Pay" &amp; literal>)\n  expected element to be visible',
    });
    assert.deepEqual(summary.cases[2], {
        name: "crash_on_resume",
        classname: "com.app.CheckoutTest",
        status: "failed",
        durationSeconds: 4.75,
        failureMessage: "Unhandled crash",
        failureType: "RuntimeException",
        stacktrace: "java.lang.IllegalStateException: Boom\n\tat Screen.kt:42'",
    });
    assert.deepEqual(summary.cases[3], {
        name: "biometric_prompt",
        classname: "com.app.AuthTest",
        status: "skipped",
        durationSeconds: 1.0,
    });
});
test("parseJunitXml truncates oversized stacktraces cleanly at 8000 chars", () => {
    const hugeTrace = "A".repeat(12_500);
    const xml = `
<testsuite name="LongTraceSuite" tests="1" failures="1">
  <testcase name="long_failure" time="1.2">
    <failure message="Too long" type="Error"><![CDATA[${hugeTrace}]]></failure>
  </testcase>
</testsuite>`;
    const summary = parseJunitXml(xml);
    assert.equal(summary.cases.length, 1);
    const trace = summary.cases[0]?.stacktrace;
    assert.ok(trace);
    assert.ok(trace.length <= 8_000, `Expected <= 8000, got ${trace.length}`);
    assert.match(trace, /truncated to 8000 chars; original length 12500 chars/);
});
test("parseJunitXml handles empty XML, literal <init>/<View> in stacktraces, '>' in attributes, and multiple testsuites", () => {
    const empty = parseJunitXml("");
    assert.deepEqual(empty, {
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        cases: [],
    });
    const multiXml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="Mobile Suite" time="5.5">
  <testsuite name="AuthSuite" tests="1" failures="1" time="2.0">
    <testcase name="a > b" classname="com.app.AuthTest" time="2.0">
      <failure message="Crash > expected" type="IllegalStateException">at com.app.LoginScreen.<init>(LoginScreen.kt:12)
at com.app.<View>.render(View.kt:44)</failure>
    </testcase>
  </testsuite>
  <testsuite name="CheckoutSuite" tests="1" failures="0" time="3.5">
    <testcase name="checkout_ok" classname="com.app.CheckoutTest" time="3.5"/>
  </testsuite>
</testsuites>`;
    const multiSummary = parseJunitXml(multiXml);
    assert.equal(multiSummary.suiteName, "Mobile Suite");
    assert.equal(multiSummary.total, 2);
    assert.equal(multiSummary.passed, 1);
    assert.equal(multiSummary.failed, 1);
    assert.equal(multiSummary.skipped, 0);
    assert.equal(multiSummary.durationSeconds, 5.5);
    assert.equal(multiSummary.cases[0]?.name, "a > b");
    assert.equal(multiSummary.cases[0]?.failureMessage, "Crash > expected");
    assert.equal(multiSummary.cases[0]?.stacktrace, "at com.app.LoginScreen.<init>(LoginScreen.kt:12)\nat com.app.<View>.render(View.kt:44)");
    const unnamedRootMultiXml = `
<testsuites>
  <testsuite name="SuiteA" tests="1" time="1.0">
    <testcase name="t1" time="1.0"/>
  </testsuite>
  <testsuite name="SuiteB" tests="1" time="2.0">
    <testcase name="t2" time="2.0"/>
  </testsuite>
</testsuites>`;
    const joinedSummary = parseJunitXml(unnamedRootMultiXml);
    assert.equal(joinedSummary.suiteName, "SuiteA, SuiteB");
});
test("readJunitReport reads bounded XML from disk cleanly", async () => {
    await withTempDir((dir) => {
        const filePath = join(dir, "junit.xml");
        writeFileSync(filePath, `<testsuite name="DiskSuite" tests="1" time="0.5"><testcase name="smoke" time="0.5"/></testsuite>`, "utf-8");
        const parsed = readJunitReport(filePath);
        assert.equal(parsed.suiteName, "DiskSuite");
        assert.equal(parsed.total, 1);
        assert.equal(parsed.passed, 1);
        assert.equal(parsed.cases[0]?.name, "smoke");
    });
});
test("createTailExcerpt returns undefined for whitespace and preserves trailing lines with header", () => {
    assert.equal(createTailExcerpt("   \n\t  "), undefined);
    assert.equal(createTailExcerpt("short output\n"), "short output");
    const longLog = `${"prefix line\n".repeat(40)}FATAL: Element not found at final step`;
    const excerpt = createTailExcerpt(longLog, 140);
    assert.ok(excerpt);
    assert.ok(excerpt.length <= 140);
    assert.match(excerpt, /\.\.\.\[truncated to last 140 chars; original length/);
    assert.ok(excerpt.endsWith("FATAL: Element not found at final step"));
});
test("redactExecutionReport removes raw and URL-encoded secrets across all report fields", () => {
    const rawSecret = "sec/tok+123=";
    const encodedSecret = encodeURIComponent(rawSecret);
    const report = {
        schemaVersion: "1.0",
        generatedAt: "2026-11-28T14:00:00.000Z",
        status: "failed",
        durationMs: 3200,
        flowPath: `flows/login-${rawSecret}.yaml`,
        platform: "android",
        device: `emulator-${rawSecret}`,
        preflight: {
            status: "failed",
            mode: "api",
            error: `Auth failed with token ${rawSecret} and url param ${encodedSecret}`,
        },
        hoverfly: {
            enabled: true,
            simulationPath: `mocks/${rawSecret}.json`,
            androidProxy: true,
        },
        maestro: {
            exitCode: 1,
            stdoutExcerpt: `Bearer ${rawSecret}`,
            stderrExcerpt: `callback=https://app.test/?t=${encodedSecret}`,
        },
        junit: {
            suiteName: `Suite ${rawSecret}`,
            total: 1,
            passed: 0,
            failed: 1,
            skipped: 0,
            durationSeconds: 2.1,
            cases: [
                {
                    name: `case_${rawSecret}`,
                    classname: `pkg.${rawSecret}`,
                    status: "failed",
                    durationSeconds: 2.1,
                    failureMessage: `Invalid token ${rawSecret}`,
                    failureType: `AuthError_${rawSecret}`,
                    stacktrace: `Header: ${rawSecret}\nQuery: ${encodedSecret}`,
                },
            ],
        },
        artifacts: {
            junitPath: `out/${rawSecret}/junit.xml`,
            debugDir: `out/${rawSecret}/debug`,
            deviceLogPath: `out/${rawSecret}/logcat.txt`,
            screenshots: [`out/${rawSecret}/fail.png`],
            textLogs: [`out/${rawSecret}/maestro.log`],
        },
        aiTriage: {
            status: "completed",
            provider: `anthropic-${rawSecret}`,
            model: `claude-${rawSecret}`,
            error: `note ${rawSecret}`,
            report: {
                classification: "real_regression",
                confidence: "high",
                summary: `Rejected ${rawSecret}`,
                rootCause: `Server logged ${encodedSecret}`,
                failedStep: `openLink: myapp://auth?token=${encodedSecret}`,
                selectorFix: {
                    oldSelector: `btn_${rawSecret}`,
                    suggestedSelector: `btn_safe_${rawSecret}`,
                    reason: `Contains ${rawSecret}`,
                    patchedFlowYaml: `- tapOn: "${rawSecret}"`,
                },
                recommendedActions: [`Rotate ${rawSecret}`],
            },
        },
        error: `Top-level failure with ${rawSecret}`,
        warnings: [`Warn ${encodedSecret}`],
    };
    const redacted = redactExecutionReport(report, [rawSecret, ""]);
    const serialized = JSON.stringify(redacted);
    assert.equal(serialized.includes(rawSecret), false);
    assert.equal(serialized.includes(encodedSecret), false);
    assert.ok(serialized.includes("[REDACTED]"));
    assert.doesNotThrow(() => executionReportSchema.parse(redacted));
});
test("formatExecutionReportMarkdown formats concise passing report", () => {
    const passingReport = {
        schemaVersion: "1.0",
        generatedAt: "2026-11-28T14:00:00.000Z",
        status: "passed",
        durationMs: 4250,
        flowPath: "flows/login.yaml",
        platform: "ios",
        device: "iPhone 16",
        preflight: {
            status: "passed",
            mode: "api",
        },
        hoverfly: {
            enabled: true,
            simulationPath: "mocks/home.json",
        },
        maestro: {
            exitCode: 0,
            stdoutExcerpt: "Flow passed cleanly",
        },
        junit: {
            suiteName: "LoginSuite",
            total: 1,
            passed: 1,
            failed: 0,
            skipped: 0,
            durationSeconds: 3.8,
            cases: [
                {
                    name: "login",
                    classname: "com.app.LoginTest",
                    status: "passed",
                    durationSeconds: 3.8,
                },
            ],
        },
        artifacts: {
            junitPath: "artifacts/junit.xml",
            screenshots: [],
            textLogs: [],
        },
    };
    const md = formatExecutionReportMarkdown(passingReport);
    assert.match(md, /## Mobile E2E Execution Report — PASS/);
    assert.match(md, /flows\/login\.yaml/);
    assert.match(md, /iPhone 16/);
    assert.match(md, /\| Preflight \| `passed` — mode: `api` \|/);
    assert.match(md, /\| PASS \| `com\.app\.LoginTest › login` \| 3\.80s \|/);
    assert.equal(md.includes("### Maestro Output Excerpt"), false);
    assert.equal(md.includes("### Failures & Stacktraces"), false);
    assert.equal(md.includes("### AI Root-Cause Analysis & Learning"), false);
});
test("formatExecutionReportMarkdown formats failing report with stacktrace, Maestro excerpt, AI triage, and warnings", () => {
    const failingReport = {
        schemaVersion: "1.0",
        generatedAt: "2026-11-28T14:05:00.000Z",
        status: "failed",
        durationMs: 950,
        flowPath: "flows/checkout.yaml",
        platform: "android",
        device: "emulator-5554",
        preflight: {
            status: "passed",
            mode: "ui",
        },
        hoverfly: {
            enabled: true,
            simulationPath: "mocks/checkout.json",
            androidProxy: true,
        },
        maestro: {
            exitCode: 1,
            stderrExcerpt: "Element not found: Pay Now",
            stdoutExcerpt: "Running step 3...",
        },
        junit: {
            suiteName: "CheckoutSuite",
            total: 2,
            passed: 1,
            failed: 1,
            skipped: 0,
            durationSeconds: 0.9,
            cases: [
                {
                    name: "open_cart",
                    status: "passed",
                    durationSeconds: 0.3,
                },
                {
                    name: "tap_pay",
                    classname: "com.app.CheckoutTest",
                    status: "failed",
                    durationSeconds: 0.6,
                    failureType: "AssertionError",
                    failureMessage: "Pay Now button missing",
                    stacktrace: "at CheckoutFlow.yaml:12\n  visible=false",
                },
            ],
        },
        artifacts: {
            junitPath: "artifacts/junit.xml",
            debugDir: "artifacts/debug",
            deviceLogPath: "artifacts/logcat.txt",
            screenshots: ["artifacts/debug/after.png"],
            textLogs: ["artifacts/debug/hierarchy.json"],
        },
        aiTriage: {
            status: "completed",
            provider: "anthropic",
            model: "claude-sonnet-4-20250514",
            report: {
                classification: "broken_selector",
                confidence: "high",
                summary: "Button label changed from Pay Now to Complete Order.",
                rootCause: "UI copy update renamed the primary checkout CTA.",
                failedStep: 'tapOn: "Pay Now"',
                selectorFix: {
                    oldSelector: '"Pay Now"',
                    suggestedSelector: '"Complete Order"',
                    reason: "Screenshot shows Complete Order button in primary slot.",
                    patchedFlowYaml: '- tapOn: "Complete Order"',
                },
                recommendedActions: [
                    "Prefer stable testTag/accessibilityIdentifier over copy text.",
                ],
            },
        },
        error: "Maestro exited with code 1",
        warnings: ["Screenshot retention capped at 3 files."],
    };
    const md = formatExecutionReportMarkdown(failingReport, {
        jsonReportPath: "artifacts/e2e-report.json",
    });
    assert.match(md, /## Mobile E2E Execution Report — FAIL/);
    assert.match(md, /### Error/);
    assert.match(md, /Maestro exited with code 1/);
    assert.match(md, /### Failures & Stacktraces/);
    assert.match(md, /at CheckoutFlow\.yaml:12/);
    assert.match(md, /### Maestro Output Excerpt/);
    assert.match(md, /Element not found: Pay Now/);
    assert.match(md, /### AI Root-Cause Analysis & Learning/);
    assert.match(md, /broken_selector/);
    assert.match(md, /human PR review — it is never silently applied at runtime/);
    assert.match(md, /- tapOn: "Complete Order"/);
    assert.match(md, /### Evidence & AI-Consumable Artifacts/);
    assert.match(md, /artifacts\/logcat\.txt/);
    assert.match(md, /artifacts\/e2e-report\.json/);
    assert.match(md, /### Warnings/);
    const failedTriageReport = {
        ...failingReport,
        aiTriage: {
            status: "failed",
            error: "API rate limit 429",
        },
    };
    const failedTriageMd = formatExecutionReportMarkdown(failedTriageReport);
    assert.match(failedTriageMd, /\*\*Warning \(non-blocking\):\*\* AI triage did not complete: API rate limit 429/);
});
test("writeExecutionReport redacts secrets, writes MD + JSON, and appends cleanly to step summary", async () => {
    await withTempDir((dir) => {
        const secret = "super-secret-jwt-token";
        const reportPath = join(dir, "nested", "e2e-report.md");
        const jsonReportPath = join(dir, "nested", "e2e-report.json");
        const stepSummaryPath = join(dir, "step-summary.md");
        const newNestedStepSummaryPath = join(dir, "new-summary", "step-summary.md");
        writeFileSync(stepSummaryPath, "# Previous Step Summary", "utf-8");
        const report = {
            schemaVersion: "1.0",
            generatedAt: "2026-11-28T14:10:00.000Z",
            status: "error",
            durationMs: 500,
            flowPath: "flows/smoke.yaml",
            preflight: {
                status: "failed",
                mode: "api",
                error: `Login failed for token ${secret}`,
            },
            hoverfly: {
                enabled: false,
            },
            artifacts: {
                screenshots: [],
                textLogs: [],
            },
            error: `Aborted preflight with ${secret}`,
        };
        const result = writeExecutionReport(report, {
            reportPath,
            jsonReportPath,
            stepSummaryPath,
            secretsToRedact: [secret],
        });
        assert.equal(result.stepSummaryWritten, true);
        assert.equal(result.reportPath, reportPath);
        assert.equal(result.jsonReportPath, jsonReportPath);
        assert.equal(result.markdown.includes(secret), false);
        assert.match(result.markdown, /\[REDACTED\]/);
        const diskMd = readFileSync(reportPath, "utf-8");
        assert.equal(diskMd, result.markdown);
        assert.equal(diskMd.includes(secret), false);
        const diskJsonRaw = readFileSync(jsonReportPath, "utf-8");
        assert.ok(diskJsonRaw.endsWith("\n"));
        assert.equal(diskJsonRaw.includes(secret), false);
        const parsedJson = executionReportSchema.parse(JSON.parse(diskJsonRaw));
        assert.equal(parsedJson.preflight.error, "Login failed for token [REDACTED]");
        const summaryContent = readFileSync(stepSummaryPath, "utf-8");
        assert.ok(summaryContent.startsWith("# Previous Step Summary\n\n## Mobile E2E Execution Report — ERROR"));
        assert.equal(summaryContent.includes(secret), false);
        const newSummaryResult = writeExecutionReport(report, {
            stepSummaryPath: newNestedStepSummaryPath,
            secretsToRedact: [secret],
        });
        assert.equal(newSummaryResult.stepSummaryWritten, true);
        const createdSummary = readFileSync(newNestedStepSummaryPath, "utf-8");
        assert.ok(createdSummary.startsWith("## Mobile E2E Execution Report — ERROR"));
        assert.equal(createdSummary.includes(secret), false);
    });
});
