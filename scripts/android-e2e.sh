#!/usr/bin/env bash
# Runs inside the emulator step of .github/workflows/mobile-e2e.yml; inputs arrive as env vars.
set -euo pipefail
source .mobile-test-automator/scripts/load-e2e-env.sh
mkdir -p reports/android-debug

if [ -n "$ANDROID_APK_PATH" ]; then
  adb install -r "$ANDROID_APK_PATH"
fi

if [ "$TRUST_HOVERFLY_CA" = "true" ] && [ "$SKIP_HOVERFLY" != "true" ]; then
  mobile-test-automator device trust-cert \
    --platform android \
    --cert "$RUNNER_TEMP/hoverfly-ca.pem"
fi

ARGS=(run "$FLOW_PATH" --platform android --junit reports/android-junit.xml --debug-output reports/android-debug --report "$REPORT_PATH" --report-json "$REPORT_JSON_PATH" --step-summary)
if [ -n "$CONFIG_PATH" ]; then ARGS+=(--config "$CONFIG_PATH"); fi
if [ -n "$SIMULATION_PATH" ]; then ARGS+=(--simulation "$SIMULATION_PATH"); fi
if [ "$SKIP_HOVERFLY" = "true" ]; then
  ARGS+=(--no-hoverfly)
else
  ARGS+=(--android-proxy)
  if [ "$TRUST_HOVERFLY_CA" = "true" ]; then
    ARGS+=(--hoverfly-cert "$RUNNER_TEMP/hoverfly-ca.pem" --hoverfly-key "$RUNNER_TEMP/hoverfly-ca.key")
  fi
fi
if [ "$SKIP_PREFLIGHT" = "true" ]; then ARGS+=(--no-preflight); fi
if [ "$CAPTURE_DEVICE_LOGS" = "true" ]; then ARGS+=(--capture-device-logs); fi
if [ "$TRIAGE_ON_FAILURE" = "true" ]; then ARGS+=(--triage-on-failure); fi
if [ -n "$AI_PROVIDER" ]; then ARGS+=(--ai-provider "$AI_PROVIDER"); fi
if [ -n "$AI_MODEL" ]; then ARGS+=(--ai-model "$AI_MODEL"); fi

mobile-test-automator "${ARGS[@]}"
