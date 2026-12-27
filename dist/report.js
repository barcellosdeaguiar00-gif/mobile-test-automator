import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync, } from "node:fs";
import { dirname, extname, join } from "node:path";
import { z } from "zod";
import { readBoundedUtf8 } from "./ai/provider.js";
import { TEXT_EXTENSIONS, triageReportSchema } from "./ai/triage.js";
import { redactSecrets } from "./preflight.js";
const MAX_JUNIT_FILE_BYTES = 512 * 1024;
const MAX_JUNIT_STACKTRACE_CHARS = 8_000;
const DEFAULT_TAIL_EXCERPT_CHARS = 6_000;
const NAMED_XML_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
};
/**
 * Redacts secrets in place from text artifacts Maestro wrote (JUnit XML, debug logs).
 * Only files modified since `sinceMs` are touched, so pre-existing files in a shared
 * directory are never rewritten.
 */
export function redactArtifactFiles(paths, secrets, sinceMs) {
    for (const path of paths) {
        const stat = lstatSync(path);
        if (stat.isDirectory()) {
            redactArtifactFiles(readdirSync(path).map((name) => join(path, name)), secrets, sinceMs);
        }
        else if (stat.isFile() &&
            stat.mtimeMs >= sinceMs &&
            TEXT_EXTENSIONS.has(extname(path).toLowerCase())) {
            const original = readFileSync(path, "utf-8");
            const redacted = redactSecrets(original, secrets);
            if (redacted !== original)
                writeFileSync(path, redacted);
        }
    }
}
export const junitTestCaseSchema = z.object({
    name: z.string(),
    classname: z.string().optional(),
    status: z.enum(["passed", "failed", "skipped"]),
    durationSeconds: z.number().nonnegative().optional(),
    failureMessage: z.string().optional(),
    failureType: z.string().optional(),
    stacktrace: z.string().optional(),
});
export const junitTestSummarySchema = z.object({
    suiteName: z.string().optional(),
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    durationSeconds: z.number().nonnegative().optional(),
    cases: z.array(junitTestCaseSchema),
});
export const executionReportSchema = z.object({
    schemaVersion: z.literal("1.0"),
    generatedAt: z.string().min(1),
    status: z.enum(["passed", "failed", "error"]),
    durationMs: z.number().nonnegative(),
    flowPath: z.string().min(1),
    platform: z.enum(["android", "ios"]).optional(),
    device: z.string().min(1).optional(),
    preflight: z.object({
        status: z.enum(["skipped", "passed", "failed"]),
        mode: z.enum(["api", "ui"]).optional(),
        error: z.string().optional(),
    }),
    hoverfly: z.object({
        enabled: z.boolean(),
        simulationPath: z.string().optional(),
        androidProxy: z.boolean().optional(),
        iosProxy: z.boolean().optional(),
    }),
    maestro: z
        .object({
        exitCode: z.number().int(),
        stdoutExcerpt: z.string().optional(),
        stderrExcerpt: z.string().optional(),
    })
        .optional(),
    junit: junitTestSummarySchema.optional(),
    artifacts: z.object({
        junitPath: z.string().optional(),
        debugDir: z.string().optional(),
        deviceLogPath: z.string().optional(),
        screenshots: z.array(z.string()),
        textLogs: z.array(z.string()),
    }),
    aiTriage: z
        .object({
        status: z.enum(["completed", "skipped", "failed"]),
        provider: z.string().optional(),
        model: z.string().optional(),
        report: triageReportSchema.optional(),
        error: z.string().optional(),
    })
        .optional(),
    error: z.string().optional(),
    warnings: z.array(z.string()).optional(),
});
function decodeXmlEntities(input) {
    return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity) => {
        if (entity.startsWith("#x")) {
            const code = Number.parseInt(entity.slice(2), 16);
            if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
                return String.fromCodePoint(code);
            }
            return full;
        }
        if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
                return String.fromCodePoint(code);
            }
            return full;
        }
        return NAMED_XML_ENTITIES[entity] ?? full;
    });
}
function parseXmlAttributes(rawAttrs) {
    const attrs = {};
    let i = 0;
    while (i < rawAttrs.length) {
        while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) {
            i++;
        }
        if (i >= rawAttrs.length) {
            break;
        }
        const nameStart = i;
        while (i < rawAttrs.length && !/[\s=/>]/.test(rawAttrs[i])) {
            i++;
        }
        const name = rawAttrs.slice(nameStart, i);
        if (!name) {
            i++;
            continue;
        }
        while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) {
            i++;
        }
        if (rawAttrs[i] !== "=") {
            continue;
        }
        i++;
        while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) {
            i++;
        }
        const quote = rawAttrs[i];
        if (quote !== '"' && quote !== "'") {
            const valueStart = i;
            while (i < rawAttrs.length && !/[\s>]/.test(rawAttrs[i])) {
                i++;
            }
            attrs[name] = decodeXmlEntities(rawAttrs.slice(valueStart, i));
            continue;
        }
        i++;
        const valueStart = i;
        while (i < rawAttrs.length && rawAttrs[i] !== quote) {
            i++;
        }
        attrs[name] = decodeXmlEntities(rawAttrs.slice(valueStart, i));
        if (rawAttrs[i] === quote) {
            i++;
        }
    }
    return attrs;
}
function parseNonNegativeFloat(raw) {
    if (!raw) {
        return undefined;
    }
    const num = Number(raw.trim());
    if (!Number.isFinite(num) || num < 0) {
        return undefined;
    }
    return num;
}
function parseNonNegativeInt(raw) {
    if (!raw) {
        return undefined;
    }
    const num = Number(raw.trim());
    if (!Number.isInteger(num) || num < 0) {
        return undefined;
    }
    return num;
}
function findTagEndOutsideQuotes(xml, start) {
    let quote = null;
    for (let i = start; i < xml.length; i++) {
        const ch = xml[i];
        if (quote !== null) {
            if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
        }
        else if (ch === ">") {
            return i;
        }
    }
    return -1;
}
function normalizeTagName(rawName) {
    const colonIdx = rawName.indexOf(":");
    const local = colonIdx === -1 ? rawName : rawName.slice(colonIdx + 1);
    return local.toLowerCase();
}
function truncateStacktrace(stacktrace, maxChars = MAX_JUNIT_STACKTRACE_CHARS) {
    if (stacktrace.length <= maxChars) {
        return stacktrace;
    }
    const notice = `\n...[truncated to ${maxChars} chars; original length ${stacktrace.length} chars]`;
    if (maxChars <= notice.length) {
        return stacktrace.slice(0, maxChars);
    }
    const keepChars = maxChars - notice.length;
    return stacktrace.slice(0, keepChars) + notice;
}
/**
 * Deterministic zero-dependency JUnit XML parser supporting `<testsuite>`,
 * `<testcase>` (self-closing and paired), `<failure>`, `<error>`, `<skipped>`,
 * `<![CDATA[...]]>`, XML entities, and bounded stacktraces.
 */
export function parseJunitXml(xml) {
    const cases = [];
    const suiteNames = [];
    const suiteTimes = [];
    let rootSuitesName;
    let rootSuitesTime;
    let suiteCount = 0;
    let attrTotal = 0;
    let attrFailed = 0;
    let attrSkipped = 0;
    let hasSuiteAttrs = false;
    let currentCase;
    let activeChildTag;
    let activeChildTextChunks = [];
    const finalizeActiveChild = () => {
        if (currentCase &&
            (activeChildTag === "failure" || activeChildTag === "error")) {
            const trace = activeChildTextChunks.join("").trim();
            if (trace.length > 0 && currentCase.stacktrace === undefined) {
                currentCase.stacktrace = truncateStacktrace(trace);
            }
        }
        activeChildTag = undefined;
        activeChildTextChunks = [];
    };
    const finalizeCurrentCase = () => {
        if (!currentCase) {
            return;
        }
        finalizeActiveChild();
        cases.push(currentCase);
        currentCase = undefined;
    };
    let pos = 0;
    while (pos < xml.length) {
        const lt = xml.indexOf("<", pos);
        const textEnd = lt === -1 ? xml.length : lt;
        if (textEnd > pos &&
            (activeChildTag === "failure" || activeChildTag === "error")) {
            activeChildTextChunks.push(decodeXmlEntities(xml.slice(pos, textEnd)));
        }
        if (lt === -1) {
            break;
        }
        if (xml.startsWith("<![CDATA[", lt)) {
            const cdataStart = lt + 9;
            const cdataEnd = xml.indexOf("]]>", cdataStart);
            const rawCdata = cdataEnd === -1
                ? xml.slice(cdataStart)
                : xml.slice(cdataStart, cdataEnd);
            if (activeChildTag === "failure" || activeChildTag === "error") {
                // CDATA content is literal in XML and must not be entity-decoded.
                activeChildTextChunks.push(rawCdata);
            }
            pos = cdataEnd === -1 ? xml.length : cdataEnd + 3;
            continue;
        }
        if (activeChildTag === "failure" || activeChildTag === "error") {
            if (xml.startsWith("</", lt)) {
                const closeEnd = xml.indexOf(">", lt + 2);
                if (closeEnd !== -1) {
                    const closeName = normalizeTagName(xml.slice(lt + 2, closeEnd).trim());
                    if (closeName === "failure" || closeName === "error") {
                        finalizeActiveChild();
                        pos = closeEnd + 1;
                        continue;
                    }
                }
            }
            // Preserve literal angle-bracket tokens like <init> or <View> in stacktraces.
            activeChildTextChunks.push("<");
            pos = lt + 1;
            continue;
        }
        if (xml.startsWith("<!--", lt)) {
            const commentEnd = xml.indexOf("-->", lt + 4);
            pos = commentEnd === -1 ? xml.length : commentEnd + 3;
            continue;
        }
        if (xml.startsWith("<?", lt)) {
            const piEnd = xml.indexOf("?>", lt + 2);
            pos = piEnd === -1 ? xml.length : piEnd + 2;
            continue;
        }
        if (xml.startsWith("<!", lt)) {
            const declEnd = xml.indexOf(">", lt + 2);
            pos = declEnd === -1 ? xml.length : declEnd + 1;
            continue;
        }
        const tagEnd = findTagEndOutsideQuotes(xml, lt + 1);
        if (tagEnd === -1) {
            break;
        }
        const rawTag = xml.slice(lt + 1, tagEnd).trim();
        pos = tagEnd + 1;
        if (!rawTag) {
            continue;
        }
        if (rawTag.startsWith("/")) {
            const closeName = normalizeTagName(rawTag.slice(1).trim());
            if (closeName === activeChildTag) {
                finalizeActiveChild();
            }
            else if (closeName === "testcase") {
                finalizeCurrentCase();
            }
            continue;
        }
        const selfClosing = rawTag.endsWith("/");
        const tagContent = (selfClosing ? rawTag.slice(0, -1) : rawTag).trim();
        const spaceMatch = /\s/.exec(tagContent);
        const rawName = spaceMatch
            ? tagContent.slice(0, spaceMatch.index)
            : tagContent;
        const rawAttrs = spaceMatch ? tagContent.slice(spaceMatch.index + 1) : "";
        const tagName = normalizeTagName(rawName);
        const attrs = rawAttrs ? parseXmlAttributes(rawAttrs) : {};
        if (tagName === "testsuites") {
            if (attrs.name && attrs.name.trim().length > 0 && !rootSuitesName) {
                rootSuitesName = attrs.name;
            }
            const time = parseNonNegativeFloat(attrs.time);
            if (time !== undefined && rootSuitesTime === undefined) {
                rootSuitesTime = time;
            }
            continue;
        }
        if (tagName === "testsuite") {
            suiteCount += 1;
            if (attrs.name && attrs.name.trim().length > 0) {
                suiteNames.push(attrs.name);
            }
            const time = parseNonNegativeFloat(attrs.time);
            if (time !== undefined) {
                suiteTimes.push(time);
            }
            const testsAttr = parseNonNegativeInt(attrs.tests);
            const failuresAttr = parseNonNegativeInt(attrs.failures) ?? 0;
            const errorsAttr = parseNonNegativeInt(attrs.errors) ?? 0;
            const skippedAttr = parseNonNegativeInt(attrs.skipped) ?? 0;
            if (testsAttr !== undefined) {
                hasSuiteAttrs = true;
                attrTotal += testsAttr;
                attrFailed += failuresAttr + errorsAttr;
                attrSkipped += skippedAttr;
            }
            continue;
        }
        if (tagName === "testcase") {
            finalizeCurrentCase();
            const name = attrs.name && attrs.name.trim().length > 0 ? attrs.name : "(unnamed)";
            const durationSeconds = parseNonNegativeFloat(attrs.time);
            currentCase = {
                name,
                ...(attrs.classname && attrs.classname.length > 0
                    ? { classname: attrs.classname }
                    : {}),
                status: "passed",
                ...(durationSeconds !== undefined ? { durationSeconds } : {}),
            };
            if (selfClosing) {
                finalizeCurrentCase();
            }
            continue;
        }
        if (!currentCase) {
            continue;
        }
        if (tagName === "failure" || tagName === "error") {
            currentCase.status = "failed";
            if (currentCase.failureMessage === undefined &&
                attrs.message !== undefined &&
                attrs.message.length > 0) {
                currentCase.failureMessage = attrs.message;
            }
            if (currentCase.failureType === undefined &&
                attrs.type !== undefined &&
                attrs.type.length > 0) {
                currentCase.failureType = attrs.type;
            }
            if (!selfClosing) {
                activeChildTag = tagName;
                activeChildTextChunks = [];
            }
            continue;
        }
        if (tagName === "skipped") {
            if (currentCase.status !== "failed") {
                currentCase.status = "skipped";
            }
            if (!selfClosing) {
                activeChildTag = "skipped";
                activeChildTextChunks = [];
            }
        }
    }
    finalizeCurrentCase();
    let total = cases.length;
    let passed = cases.filter((c) => c.status === "passed").length;
    let failed = cases.filter((c) => c.status === "failed").length;
    let skipped = cases.filter((c) => c.status === "skipped").length;
    if (total === 0 && hasSuiteAttrs) {
        total = attrTotal;
        failed = attrFailed;
        skipped = attrSkipped;
        passed = Math.max(0, total - failed - skipped);
    }
    const suiteName = suiteCount > 1
        ? (rootSuitesName ??
            (suiteNames.length > 0 ? suiteNames.join(", ") : undefined))
        : (suiteNames[0] ?? rootSuitesName);
    let durationSeconds;
    if (suiteTimes.length > 0) {
        durationSeconds = suiteTimes.reduce((sum, val) => sum + val, 0);
    }
    else if (rootSuitesTime !== undefined) {
        durationSeconds = rootSuitesTime;
    }
    else {
        const caseDurations = cases
            .map((c) => c.durationSeconds)
            .filter((d) => d !== undefined);
        if (caseDurations.length > 0) {
            durationSeconds = caseDurations.reduce((sum, val) => sum + val, 0);
        }
    }
    return {
        ...(suiteName !== undefined ? { suiteName } : {}),
        total,
        passed,
        failed,
        skipped,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        cases,
    };
}
/**
 * Reads up to 512 KiB of a JUnit XML file using bounded fd reads and parses it.
 */
export function readJunitReport(filePath) {
    const { text } = readBoundedUtf8(filePath, MAX_JUNIT_FILE_BYTES, "JUnit XML report");
    return parseJunitXml(text);
}
/**
 * Keeps the tail of long stdout/stderr output so trailing error lines and
 * stacktraces remain intact, returning `undefined` for empty/whitespace text.
 */
export function createTailExcerpt(text, maxChars = DEFAULT_TAIL_EXCERPT_CHARS) {
    if (text.trim().length === 0) {
        return undefined;
    }
    const safeMaxChars = Math.max(0, Math.trunc(maxChars));
    const normalized = text.trimEnd();
    if (safeMaxChars === 0) {
        return "";
    }
    if (normalized.length <= safeMaxChars) {
        return normalized;
    }
    const header = `...[truncated to last ${safeMaxChars} chars; original length ${normalized.length} chars]\n`;
    if (safeMaxChars <= header.length) {
        return normalized.slice(-safeMaxChars);
    }
    const keepChars = safeMaxChars - header.length;
    return header + normalized.slice(-keepChars);
}
function redactOptional(value, secrets) {
    return value === undefined ? undefined : redactSecrets(value, secrets);
}
function redactTriageReport(report, secrets) {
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
                    suggestedSelector: redactSecrets(report.selectorFix.suggestedSelector, secrets),
                    reason: redactSecrets(report.selectorFix.reason, secrets),
                    ...(report.selectorFix.patchedFlowYaml !== undefined
                        ? {
                            patchedFlowYaml: redactSecrets(report.selectorFix.patchedFlowYaml, secrets),
                        }
                        : {}),
                },
            }
            : {}),
        ...(report.recommendedActions !== undefined
            ? {
                recommendedActions: report.recommendedActions.map((action) => redactSecrets(action, secrets)),
            }
            : {}),
    };
}
/**
 * Redacts secret strings (and URL-encoded variants) across all string fields
 * in an `ExecutionReport`.
 */
export function redactExecutionReport(report, secrets) {
    const activeSecrets = secrets.filter((s) => s.length > 0);
    if (activeSecrets.length === 0) {
        return report;
    }
    return {
        ...report,
        flowPath: redactSecrets(report.flowPath, activeSecrets),
        ...(report.device !== undefined
            ? { device: redactSecrets(report.device, activeSecrets) }
            : {}),
        preflight: {
            ...report.preflight,
            ...(report.preflight.error !== undefined
                ? { error: redactSecrets(report.preflight.error, activeSecrets) }
                : {}),
        },
        hoverfly: {
            ...report.hoverfly,
            ...(report.hoverfly.simulationPath !== undefined
                ? {
                    simulationPath: redactSecrets(report.hoverfly.simulationPath, activeSecrets),
                }
                : {}),
        },
        ...(report.maestro !== undefined
            ? {
                maestro: {
                    ...report.maestro,
                    ...(report.maestro.stdoutExcerpt !== undefined
                        ? {
                            stdoutExcerpt: redactSecrets(report.maestro.stdoutExcerpt, activeSecrets),
                        }
                        : {}),
                    ...(report.maestro.stderrExcerpt !== undefined
                        ? {
                            stderrExcerpt: redactSecrets(report.maestro.stderrExcerpt, activeSecrets),
                        }
                        : {}),
                },
            }
            : {}),
        ...(report.junit !== undefined
            ? {
                junit: {
                    ...report.junit,
                    ...(report.junit.suiteName !== undefined
                        ? {
                            suiteName: redactSecrets(report.junit.suiteName, activeSecrets),
                        }
                        : {}),
                    cases: report.junit.cases.map((tc) => ({
                        ...tc,
                        name: redactSecrets(tc.name, activeSecrets),
                        ...(tc.classname !== undefined
                            ? { classname: redactSecrets(tc.classname, activeSecrets) }
                            : {}),
                        ...(tc.failureMessage !== undefined
                            ? {
                                failureMessage: redactSecrets(tc.failureMessage, activeSecrets),
                            }
                            : {}),
                        ...(tc.failureType !== undefined
                            ? {
                                failureType: redactSecrets(tc.failureType, activeSecrets),
                            }
                            : {}),
                        ...(tc.stacktrace !== undefined
                            ? { stacktrace: redactSecrets(tc.stacktrace, activeSecrets) }
                            : {}),
                    })),
                },
            }
            : {}),
        artifacts: {
            ...(report.artifacts.junitPath !== undefined
                ? {
                    junitPath: redactSecrets(report.artifacts.junitPath, activeSecrets),
                }
                : {}),
            ...(report.artifacts.debugDir !== undefined
                ? {
                    debugDir: redactSecrets(report.artifacts.debugDir, activeSecrets),
                }
                : {}),
            ...(report.artifacts.deviceLogPath !== undefined
                ? {
                    deviceLogPath: redactSecrets(report.artifacts.deviceLogPath, activeSecrets),
                }
                : {}),
            screenshots: report.artifacts.screenshots.map((p) => redactSecrets(p, activeSecrets)),
            textLogs: report.artifacts.textLogs.map((p) => redactSecrets(p, activeSecrets)),
        },
        ...(report.aiTriage !== undefined
            ? {
                aiTriage: {
                    ...report.aiTriage,
                    ...(report.aiTriage.provider !== undefined
                        ? {
                            provider: redactSecrets(report.aiTriage.provider, activeSecrets),
                        }
                        : {}),
                    ...(report.aiTriage.model !== undefined
                        ? { model: redactSecrets(report.aiTriage.model, activeSecrets) }
                        : {}),
                    ...(report.aiTriage.error !== undefined
                        ? { error: redactSecrets(report.aiTriage.error, activeSecrets) }
                        : {}),
                    ...(report.aiTriage.report !== undefined
                        ? {
                            report: redactTriageReport(report.aiTriage.report, activeSecrets),
                        }
                        : {}),
                },
            }
            : {}),
        ...(report.error !== undefined
            ? { error: redactOptional(report.error, activeSecrets) }
            : {}),
        ...(report.warnings !== undefined
            ? {
                warnings: report.warnings.map((w) => redactSecrets(w, activeSecrets)),
            }
            : {}),
    };
}
const STATUS_BADGES = {
    passed: "PASS",
    failed: "FAIL",
    error: "ERROR",
};
const CASE_STATUS_BADGES = {
    passed: "PASS",
    failed: "FAIL",
    skipped: "SKIP",
};
function formatDurationMs(durationMs) {
    if (durationMs < 1_000) {
        return `${Math.round(durationMs)} ms`;
    }
    return `${(durationMs / 1_000).toFixed(2)}s (${Math.round(durationMs)} ms)`;
}
function escapeTableCell(value) {
    return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}
function formatFencedBlock(content, lang = "") {
    let maxRun = 2;
    for (const match of content.matchAll(/`+/g)) {
        if (match[0].length > maxRun) {
            maxRun = match[0].length;
        }
    }
    const fence = "`".repeat(maxRun + 1);
    return `${fence}${lang}\n${content.trimEnd()}\n${fence}`;
}
function formatCaseTitle(tc) {
    return tc.classname ? `${tc.classname} › ${tc.name}` : tc.name;
}
/**
 * Formats an `ExecutionReport` as GitHub-flavored Markdown suitable for
 * `$GITHUB_STEP_SUMMARY` and standalone `e2e-report.md` files.
 */
export function formatExecutionReportMarkdown(report, options) {
    const lines = [];
    const statusBadge = STATUS_BADGES[report.status];
    lines.push(`## Mobile E2E Execution Report — ${statusBadge}`);
    lines.push("");
    lines.push(`- **Status:** \`${statusBadge}\``);
    lines.push(`- **Flow:** \`${report.flowPath}\``);
    if (report.platform) {
        lines.push(`- **Platform:** \`${report.platform}\``);
    }
    if (report.device) {
        lines.push(`- **Device:** \`${report.device}\``);
    }
    lines.push(`- **Duration:** \`${formatDurationMs(report.durationMs)}\``);
    lines.push(`- **Generated At:** \`${report.generatedAt}\``);
    lines.push("");
    lines.push("### Run Summary");
    lines.push("");
    lines.push("| Component | Details |");
    lines.push("| --- | --- |");
    const preflightParts = [`\`${report.preflight.status}\``];
    if (report.preflight.mode) {
        preflightParts.push(`mode: \`${report.preflight.mode}\``);
    }
    lines.push(`| Preflight | ${preflightParts.join(" — ")} |`);
    const hoverflyParts = [
        report.hoverfly.enabled ? "`enabled (Spy)`" : "`disabled`",
    ];
    if (report.hoverfly.simulationPath) {
        hoverflyParts.push(`simulation: \`${escapeTableCell(report.hoverfly.simulationPath)}\``);
    }
    if (report.hoverfly.androidProxy !== undefined) {
        hoverflyParts.push(`androidProxy: \`${String(report.hoverfly.androidProxy)}\``);
    }
    if (report.hoverfly.iosProxy !== undefined) {
        hoverflyParts.push(`iosProxy: \`${String(report.hoverfly.iosProxy)}\``);
    }
    lines.push(`| Hoverfly | ${hoverflyParts.join(", ")} |`);
    if (report.maestro) {
        lines.push(`| Maestro | exit code \`${report.maestro.exitCode}\` |`);
    }
    if (report.junit) {
        const durationPart = report.junit.durationSeconds !== undefined
            ? `, ${report.junit.durationSeconds.toFixed(2)}s`
            : "";
        const suitePart = report.junit.suiteName
            ? ` — \`${escapeTableCell(report.junit.suiteName)}\``
            : "";
        lines.push(`| JUnit | ${report.junit.passed} passed, ${report.junit.failed} failed, ${report.junit.skipped} skipped (${report.junit.total} total${durationPart})${suitePart} |`);
    }
    if (report.error || report.preflight.error) {
        lines.push("");
        lines.push("### Error");
        lines.push("");
        if (report.error) {
            lines.push(`- **Execution Error:** ${report.error}`);
        }
        if (report.preflight.error) {
            lines.push(`- **Preflight Error:** ${report.preflight.error}`);
        }
    }
    if (report.junit && report.junit.cases.length > 0) {
        lines.push("");
        lines.push("### Test Cases");
        lines.push("");
        lines.push("| Status | Test | Duration |");
        lines.push("| --- | --- | --- |");
        for (const tc of report.junit.cases) {
            const badge = CASE_STATUS_BADGES[tc.status];
            const title = escapeTableCell(formatCaseTitle(tc));
            const duration = tc.durationSeconds !== undefined
                ? `${tc.durationSeconds.toFixed(2)}s`
                : "-";
            lines.push(`| ${badge} | \`${title}\` | ${duration} |`);
        }
        const failedCases = report.junit.cases.filter((c) => c.status === "failed");
        if (failedCases.length > 0) {
            lines.push("");
            lines.push("### Failures & Stacktraces");
            for (const tc of failedCases) {
                lines.push("");
                lines.push(`#### \`${formatCaseTitle(tc)}\``);
                lines.push("");
                if (tc.failureType) {
                    lines.push(`- **Type:** \`${tc.failureType}\``);
                }
                if (tc.failureMessage) {
                    lines.push(`- **Message:** ${tc.failureMessage}`);
                }
                if (tc.stacktrace) {
                    lines.push("");
                    lines.push(formatFencedBlock(tc.stacktrace));
                }
            }
        }
    }
    if (report.status !== "passed" &&
        report.maestro &&
        (report.maestro.stderrExcerpt || report.maestro.stdoutExcerpt)) {
        lines.push("");
        lines.push("### Maestro Output Excerpt");
        if (report.maestro.stderrExcerpt) {
            lines.push("");
            lines.push("**stderr:**");
            lines.push("");
            lines.push(formatFencedBlock(report.maestro.stderrExcerpt));
        }
        if (report.maestro.stdoutExcerpt) {
            lines.push("");
            lines.push("**stdout:**");
            lines.push("");
            lines.push(formatFencedBlock(report.maestro.stdoutExcerpt));
        }
    }
    if (report.aiTriage) {
        if (report.aiTriage.status === "completed" && report.aiTriage.report) {
            const triage = report.aiTriage.report;
            lines.push("");
            lines.push("### AI Root-Cause Analysis & Learning");
            lines.push("");
            lines.push(`**Classification:** \`${triage.classification}\` | **Confidence:** \`${triage.confidence}\``);
            if (report.aiTriage.provider || report.aiTriage.model) {
                const modelLabel = [report.aiTriage.provider, report.aiTriage.model]
                    .filter(Boolean)
                    .join("/");
                lines.push(`**Model:** \`${modelLabel}\``);
            }
            lines.push("");
            lines.push(`- **Summary:** ${triage.summary}`);
            lines.push(`- **Root Cause:** ${triage.rootCause}`);
            if (triage.failedStep) {
                lines.push(`- **Failed Step:** \`${triage.failedStep}\``);
            }
            if (triage.selectorFix) {
                lines.push("");
                lines.push("#### Suggested PR Selector Fix");
                lines.push("");
                lines.push("> **Note:** This is a **suggested PR fix** for human PR review — it is never silently applied at runtime.");
                lines.push("");
                lines.push(`- **Old Selector:** \`${triage.selectorFix.oldSelector}\``);
                lines.push(`- **Suggested Selector:** \`${triage.selectorFix.suggestedSelector}\``);
                lines.push(`- **Reason:** ${triage.selectorFix.reason}`);
                if (triage.selectorFix.patchedFlowYaml) {
                    lines.push("");
                    lines.push("**Suggested Patched Flow YAML:**");
                    lines.push("");
                    lines.push(formatFencedBlock(triage.selectorFix.patchedFlowYaml, "yaml"));
                }
            }
            if (triage.recommendedActions && triage.recommendedActions.length > 0) {
                lines.push("");
                lines.push("#### Recommended Actions");
                lines.push("");
                for (const action of triage.recommendedActions) {
                    lines.push(`- ${action}`);
                }
            }
        }
        else if (report.aiTriage.status === "failed") {
            lines.push("");
            lines.push("### AI Root-Cause Analysis & Learning");
            lines.push("");
            const reason = report.aiTriage.error ?? "AI triage failed unexpectedly.";
            lines.push(`> **Warning (non-blocking):** AI triage did not complete: ${reason}`);
        }
    }
    lines.push("");
    lines.push("### Evidence & AI-Consumable Artifacts");
    lines.push("");
    const artifactLines = [];
    if (report.artifacts.junitPath) {
        artifactLines.push(`- **JUnit XML:** \`${report.artifacts.junitPath}\``);
    }
    if (report.artifacts.debugDir) {
        artifactLines.push(`- **Debug Directory:** \`${report.artifacts.debugDir}\``);
    }
    if (report.artifacts.deviceLogPath) {
        artifactLines.push(`- **Native Device Log:** \`${report.artifacts.deviceLogPath}\``);
    }
    if (options?.jsonReportPath) {
        artifactLines.push(`- **Structured JSON Report:** \`${options.jsonReportPath}\``);
    }
    if (report.artifacts.screenshots.length > 0) {
        artifactLines.push(`- **Screenshots (${report.artifacts.screenshots.length}):** ${report.artifacts.screenshots
            .map((p) => `\`${p}\``)
            .join(", ")}`);
    }
    if (report.artifacts.textLogs.length > 0) {
        artifactLines.push(`- **Text Logs (${report.artifacts.textLogs.length}):** ${report.artifacts.textLogs
            .map((p) => `\`${p}\``)
            .join(", ")}`);
    }
    if (artifactLines.length === 0) {
        lines.push("- No artifacts captured.");
    }
    else {
        lines.push(...artifactLines);
    }
    if (report.warnings && report.warnings.length > 0) {
        lines.push("");
        lines.push("### Warnings");
        lines.push("");
        for (const warning of report.warnings) {
            lines.push(`- ${warning}`);
        }
    }
    return lines.join("\n") + "\n";
}
function getStepSummaryLeadingSeparator(filePath) {
    if (!existsSync(filePath)) {
        return "";
    }
    const stat = statSync(filePath);
    if (stat.size === 0) {
        return "";
    }
    const tailLen = Math.min(2, stat.size);
    const buffer = Buffer.allocUnsafe(tailLen);
    const fd = openSync(filePath, "r");
    try {
        const read = readSync(fd, buffer, 0, tailLen, stat.size - tailLen);
        const tail = buffer.subarray(0, read).toString("utf-8");
        if (tail.endsWith("\n\n")) {
            return "";
        }
        if (tail.endsWith("\n")) {
            return "\n";
        }
        return "\n\n";
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            // Ignore close error
        }
    }
}
/**
 * Redacts secrets, validates `ExecutionReport`, formats Markdown, and writes
 * optional Markdown report, structured JSON report, and `$GITHUB_STEP_SUMMARY`.
 */
export function writeExecutionReport(report, options) {
    const secrets = (options.secretsToRedact ?? []).filter((s) => s.length > 0);
    const redacted = redactExecutionReport(report, secrets);
    const sanitizedReport = executionReportSchema.parse(redacted);
    const safeJsonPath = options.jsonReportPath !== undefined && secrets.length > 0
        ? redactSecrets(options.jsonReportPath, secrets)
        : options.jsonReportPath;
    const rawMarkdown = formatExecutionReportMarkdown(sanitizedReport, {
        ...(safeJsonPath !== undefined ? { jsonReportPath: safeJsonPath } : {}),
    });
    const markdown = secrets.length > 0 ? redactSecrets(rawMarkdown, secrets) : rawMarkdown;
    if (options.reportPath) {
        mkdirSync(dirname(options.reportPath), { recursive: true });
        writeFileSync(options.reportPath, markdown, "utf-8");
    }
    if (options.jsonReportPath) {
        mkdirSync(dirname(options.jsonReportPath), { recursive: true });
        writeFileSync(options.jsonReportPath, JSON.stringify(sanitizedReport, null, 2) + "\n", "utf-8");
    }
    let stepSummaryWritten = false;
    if (options.stepSummaryPath) {
        mkdirSync(dirname(options.stepSummaryPath), { recursive: true });
        const separator = getStepSummaryLeadingSeparator(options.stepSummaryPath);
        appendFileSync(options.stepSummaryPath, separator + markdown, "utf-8");
        stepSummaryWritten = true;
    }
    return {
        report: sanitizedReport,
        markdown,
        ...(options.reportPath !== undefined
            ? { reportPath: options.reportPath }
            : {}),
        ...(options.jsonReportPath !== undefined
            ? { jsonReportPath: options.jsonReportPath }
            : {}),
        stepSummaryWritten,
    };
}
