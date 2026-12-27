# AGENTS.md — AI Agent Onboarding & Repository Index

Quick-reference index so any AI agent can resume work on `mobile-test-automator` immediately without re-discovering conventions or architectural constraints.

## Project Summary
`mobile-test-automator` is a TypeScript/Node.js CLI and GitHub Action for deterministic mobile E2E test automation (Android/Jetpack Compose + iOS/SwiftUI) built around:
- **Execution engine**: Maestro (YAML), 100% deterministic at runtime (no AI in the execution loop).
- **Service virtualization**: Hoverfly in Spy mode (single Go binary, no JVM, selective mocking + passthrough).
- **Pre-flight login fixture**: Captures a genuine backend-issued session once (`api` or `ui` mode) BEFORE Hoverfly mocks/proxy engage — **never** fabricates synthetic tokens (a 401 on passthrough triggers auto-logout).
- **AI layer (2 offline/async moments only)**: offline Maestro YAML generation (`generate`) and async post-failure triage (`triage`), never silent runtime self-healing.
- **CI**: GitHub-hosted runners only (`ubuntu-latest` x86_64 with `/dev/kvm` for Android + `macos-15` for iOS in parallel jobs; never Android inside macOS due to ~10.3x cost).

## Repository Map

| Path | Role |
|---|---|
| `src/config.ts` / `src/config.test.ts` | Zod schema + `loadConfig`/`writeConfig` for `mobile-test-automator.config.json`. Keep optional fields `.optional()` (not `.default()`) so minimal configs round-trip cleanly. |
| `src/preflight.ts` / `src/preflight.test.ts` | Pre-flight login engine (`api` direct fetch + `${ENV_VAR}` interpolation + JSON path extraction + `-e`/deeplink injection; `ui` one-time Maestro login). |
| `src/device.ts` / `src/device.test.ts` | Native Android (`adb` + `openssl`) & iOS (`xcrun simctl`) helpers: `openDeepLink`, `trustCaCert`, `setAndroidProxy`, `clearAndroidProxy`, `captureDeviceLogs`. |
| `src/maestro.ts` / `src/maestro.test.ts` | Maestro CLI wrapper (`buildMaestroArgs`, `runMaestroFlow`) supporting `-e`, `--device`, `--format junit --output`, `--debug-output`, tags. |
| `src/hoverfly.ts` / `src/hoverfly.test.ts` | `HoverflyController` (Spy mode lifecycle, health polling, `setSimulation`, `loadSimulationFile`, `clearSimulation`). |
| `src/report.ts` / `src/report.test.ts` | Execution report engine (`parseJunitXml`, `readJunitReport`, `redactExecutionReport`, `formatExecutionReportMarkdown`, `writeExecutionReport`) for Markdown/JSON/`$GITHUB_STEP_SUMMARY` reports. |
| `src/doctor.ts` / `src/doctor.test.ts` | Local environment diagnostics (`runDoctor`, `formatDoctorReport`, `safeExec`) validating Node 20+, Maestro, Hoverfly, `adb`/emulator, `xcrun simctl`/simulator, config, `${ENV_VAR}` placeholders, and AI API keys without leaking secret values. |
| `src/cli.ts` / `src/cli.test.ts` | Commander CLI (`doctor`, `init login`, `run` with `--report`/`--report-json`/`--triage-on-failure`/`--capture-device-logs`/`--step-summary`, `generate`, `triage`, `device trust-cert\|proxy-set\|proxy-clear`) and core `run()` orchestrator. |
| `examples/*` | Validated local quickstart examples (`mobile-test-automator.config.json`, `hoverfly-simulation.json`, `smoke-flow.yaml`). |
| `src/ai/provider.ts` / `src/ai/provider.test.ts` | Zero-dependency multimodal LLM provider interface (`anthropic` + `openai` via Node 20 `fetch`), `normalizeBaseUrl`, bounded UTF-8 prefix reader, and `loadImageAsContentPart`. |
| `src/ai/generate.ts` / `src/ai/generate.test.ts` | Offline Maestro YAML generator (`generateMaestroFlow`, `extractYamlBlock`, `validateMaestroFlowYaml`) with structural validation + repair loop. |
| `src/ai/triage.ts` / `src/ai/triage.test.ts` | Async post-failure triage (`triageFailure`, `collectDebugArtifacts`, `formatTriageMarkdown`, `triageReportSchema`) — strictly read-only on test flows, outputs Markdown/JSON reports for human PR review. |
| `src/action-entry.ts`, `src/action-bundle.test.ts` & `action.yml` | Thin Node 24 GitHub Action wrapper (`@actions/core`) calling `run()`, bundled standalone via `esbuild` to `dist/action-entry.cjs` (verified without `node_modules`). |
| `.github/workflows/mobile-e2e.yml` | Layer 3 reusable `workflow_call` (parallel Android + iOS jobs + consolidated JUnit report). |
| `.github/workflows/e2e-selftest.yml`, `.github/e2e/*` | Runs the reusable workflow on real runners and proves HTTPS mock + passthrough through Hoverfly (Android: `android-probe/` app built without Gradle; iOS: Safari). |
| `scripts/install-tools.sh`, `scripts/load-e2e-env.sh` | Pinned + checksummed Maestro/Hoverfly install (bump version and SHA-256 together) and `e2e-env` secret loading for the reusable workflow. |
| `scripts/release.sh` | Tags a release: builds and tests `origin/main` in a temporary worktree, commits `dist/` on the tag only, moves the major tag, prints the publish command. |
| `scripts/android-e2e.sh` | Bash body of the Android emulator step (the emulator action runs each `script:` line in a separate `sh`). |
| `.github/workflows/ci.yml` | Repo CI (`npm ci`, `npm run build`, `npm test`), then installs and audits the packed CLI as a consumer would. |
| `docs/architecture.md` | Layer diagram & distribution model (adopters install CLI/Action, never clone this repo). |
| `docs/adoption-guide.md` | Step-by-step adoption & integration guide for human engineers and AI agents (local setup, config, Hoverfly CA, Layer 2/3 GitHub Actions, secrets, artifacts, validation checklist). |
| `docs/app-requirements.md` | Checklist for adopting apps (`testTag`/`accessibilityIdentifier`, CA cert trust, pre-flight channel, clean state). |
| `docs/next-steps.md` | Living backlog of completed milestones and open TODOs — **always update when finishing a milestone**. |
| `docs/research/*.md` | 6 live-verified research docs justifying every stack choice. |

## Non-Negotiable Architectural Invariants
1. **Execution order in `run()`**: `preflight` MUST run BEFORE Hoverfly starts and BEFORE Android proxy is configured, so authentication hits the real backend directly.
2. **Never log secrets**: Never print captured session tokens or interpolated credential values to stdout/stderr, and redact them from every artifact `run()` leaves behind (JUnit and debug files included).
3. **Never fabricate tokens**: Sessions must always come from real backend authentication (`api` or `ui`).
4. **No silent runtime self-healing**: AI only generates YAML offline (for human PR review) and triages failures asynchronously after deterministic test runs.
5. **Testability without network/binaries**: All external tools (`fetch`, `adb`, `xcrun`, `openssl`, `maestro`, `hoverfly`) must remain injectable so `npm test` runs fast and deterministically in offline sandboxes.

## Commands & Conventions
- `npm run build && npm test` — always build before testing (`npm test` runs compiled JS in `dist/` via `node --test dist/*.test.js dist/ai/*.test.js`, including the isolated Action bundle smoke test; Node 20 cannot expand globs itself, so list new test directories in that script).
- `npm run build` — compiles TypeScript (`tsc`, `strict: true`, ESM `NodeNext`) to `dist/` and bundles the standalone GitHub Action to `dist/action-entry.cjs` (`esbuild`). Note: `dist/` is gitignored on `main` and only committed on published Action release tags.
- **npm package = CLI only**: `@actions/core` is a dev dependency bundled into the Action, which consumers use from the git tag. Do not move it to `dependencies`.
- **Releases**: `scripts/release.sh vX.Y.Z` (0.x also moves `v1`), then `npm publish` from a checkout of that tag. `main` keeps its old `version`.
- **Zod v4 (`^4.6.7`)**: use 2-argument `z.record(keySchema, valueSchema)` and `z.ZodType` (not deprecated `z.ZodTypeAny`).
- `node dist/cli.js --help` — inspect CLI commands/options.

## Current Backlog
Always read and update `docs/next-steps.md` before and after each milestone.
