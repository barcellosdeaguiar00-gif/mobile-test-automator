#!/usr/bin/env bash
# Installs pinned, checksum-verified Maestro and Hoverfly on a GitHub-hosted runner.
set -euo pipefail

MAESTRO_VERSION=2.13.0
MAESTRO_SHA256=ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff
HOVERFLY_VERSION=v1.12.18
case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64) HOVERFLY_ASSET=hoverfly_bundle_linux_amd64.zip HOVERFLY_SHA256=2d5abe854b5f5e49804eaf7d1a05efcc33b64d6056fb1dae169154cb47efa2f6 ;;
  macOS-ARM64) HOVERFLY_ASSET=hoverfly_bundle_OSX_arm64.zip HOVERFLY_SHA256=fcf28c1fb9693ccb4f2b68060a10d248144314ae82e3e0734e9661e3c66cee26 ;;
  macOS-X64) HOVERFLY_ASSET=hoverfly_bundle_OSX_amd64.zip HOVERFLY_SHA256=49c70cd1e8aecf1052250c08cfc21a242396e93f840c26136484e306f287c41c ;;
  *) echo "Unsupported runner: $RUNNER_OS-$RUNNER_ARCH" >&2; exit 1 ;;
esac

download() { # url sha256 output
  curl -fsSL --retry 3 "$1" -o "$3"
  echo "$2  $3" | shasum -a 256 -c -
}

TOOLS="$RUNNER_TEMP/mta-tools"
mkdir -p "$TOOLS"

download "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip" "$MAESTRO_SHA256" "$RUNNER_TEMP/maestro.zip"
unzip -qo "$RUNNER_TEMP/maestro.zip" -d "$TOOLS"
echo "$TOOLS/maestro/bin" >> "$GITHUB_PATH"

if [ "${SKIP_HOVERFLY:-false}" != "true" ]; then
  download "https://github.com/SpectoLabs/hoverfly/releases/download/$HOVERFLY_VERSION/$HOVERFLY_ASSET" "$HOVERFLY_SHA256" "$RUNNER_TEMP/hoverfly.zip"
  unzip -qo "$RUNNER_TEMP/hoverfly.zip" -d "$TOOLS/hoverfly" hoverfly
  echo "$TOOLS/hoverfly" >> "$GITHUB_PATH"

  # A CA that exists only for this job: Hoverfly's built-in one has a publicly known private key.
  # Its own config, because OpenSSL defaults differ: some add basicConstraints twice, which Hoverfly refuses.
  if [ "${TRUST_HOVERFLY_CA:-false}" = "true" ]; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=mobile-test-automator CI CA" \
      -config <(printf '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nsubjectKeyIdentifier=hash\n') \
      -keyout "$RUNNER_TEMP/hoverfly-ca.key" -out "$RUNNER_TEMP/hoverfly-ca.pem"
  fi
fi
