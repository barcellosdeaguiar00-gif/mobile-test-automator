import * as core from "@actions/core";
import { existsSync } from "node:fs";
import { run } from "./cli.js";
function optionalBooleanInput(name) {
    const raw = core.getInput(name).trim().toLowerCase();
    if (!raw)
        return undefined;
    if (raw === "true")
        return true;
    if (raw === "false")
        return false;
    throw new Error(`Invalid boolean value "${raw}" for input "${name}"`);
}
function splitTags(value) {
    const tags = value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    return tags.length > 0 ? tags : undefined;
}
function setReportOutputs(reportPath, reportJsonPath) {
    if (reportPath && existsSync(reportPath)) {
        core.setOutput("report-path", reportPath);
    }
    if (reportJsonPath && existsSync(reportJsonPath)) {
        core.setOutput("report-json-path", reportJsonPath);
    }
}
async function main() {
    let reportPath;
    let reportJsonPath;
    let runInvoked = false;
    try {
        const flowPath = core.getInput("flow-path", { required: true });
        const configPath = core.getInput("config-path") || undefined;
        const simulationPath = core.getInput("simulation-path") || undefined;
        const platformRaw = core.getInput("platform").trim().toLowerCase();
        if (platformRaw && platformRaw !== "android" && platformRaw !== "ios") {
            throw new Error(`Invalid platform "${platformRaw}", expected "android" or "ios"`);
        }
        const platform = (platformRaw || undefined);
        const device = core.getInput("device") || undefined;
        const junitOutput = core.getInput("junit-output") || undefined;
        const debugOutput = core.getInput("debug-output") || undefined;
        const includeTags = splitTags(core.getInput("include-tags"));
        const excludeTags = splitTags(core.getInput("exclude-tags"));
        const skipHoverfly = optionalBooleanInput("skip-hoverfly");
        const skipPreflight = optionalBooleanInput("skip-preflight");
        const androidProxy = optionalBooleanInput("android-proxy");
        const iosProxy = optionalBooleanInput("ios-proxy");
        const iosNetworkService = core.getInput("ios-network-service") || undefined;
        const hoverflyCertPath = core.getInput("hoverfly-cert") || undefined;
        const hoverflyKeyPath = core.getInput("hoverfly-key") || undefined;
        reportPath = core.getInput("report-path") || undefined;
        reportJsonPath = core.getInput("report-json-path") || undefined;
        const triageOnFailure = optionalBooleanInput("triage-on-failure");
        const captureDeviceLogs = optionalBooleanInput("capture-device-logs");
        const stepSummary = optionalBooleanInput("step-summary");
        const aiProviderRaw = core.getInput("ai-provider").trim().toLowerCase();
        if (aiProviderRaw && aiProviderRaw !== "anthropic" && aiProviderRaw !== "openai") {
            throw new Error(`Invalid ai-provider "${aiProviderRaw}", expected "anthropic" or "openai"`);
        }
        const aiProvider = (aiProviderRaw || undefined);
        const aiModel = core.getInput("ai-model") || undefined;
        const envStepSummary = process.env.GITHUB_STEP_SUMMARY || undefined;
        const stepSummaryPath = stepSummary === true
            ? envStepSummary
            : stepSummary === undefined && (reportPath || reportJsonPath)
                ? envStepSummary
                : undefined;
        runInvoked = true;
        const { passed } = await run(flowPath, {
            configPath,
            simulationPath,
            platform,
            device,
            junitOutput,
            debugOutput,
            includeTags,
            excludeTags,
            skipHoverfly,
            skipPreflight,
            androidProxy,
            iosProxy,
            iosNetworkService,
            hoverflyCertPath,
            hoverflyKeyPath,
            reportPath,
            reportJsonPath,
            triageOnFailure,
            captureDeviceLogs,
            stepSummaryPath,
            aiProvider,
            aiModel,
        });
        core.setOutput("passed", String(passed));
        setReportOutputs(reportPath, reportJsonPath);
        if (!passed) {
            core.setFailed(`Maestro flow "${flowPath}" failed`);
        }
    }
    catch (error) {
        core.setOutput("passed", "false");
        if (runInvoked) {
            setReportOutputs(reportPath, reportJsonPath);
        }
        const message = error instanceof Error ? error.message : String(error);
        core.setFailed(message);
    }
}
main();
