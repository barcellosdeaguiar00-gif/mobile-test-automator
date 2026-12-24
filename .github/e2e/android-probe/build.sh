#!/usr/bin/env bash
# Builds the probe APK with the SDK tools preinstalled on GitHub runners. Usage: build.sh <output.apk>
set -euo pipefail
OUT="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
cd "$(dirname "$0")"
TOOLS="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -n 1)"
JAR="$(ls -d "$ANDROID_HOME"/platforms/android-*/android.jar | sort -V | tail -n 1)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

javac -nowarn -source 11 -target 11 -classpath "$JAR" -d "$TMP" ProbeActivity.java
"$TOOLS/d8" --lib "$JAR" --min-api 26 --output "$TMP" "$TMP"/dev/mta/probe/*.class
"$TOOLS/aapt2" link --manifest AndroidManifest.xml -I "$JAR" -o "$TMP/probe.apk"
(cd "$TMP" && zip -q probe.apk classes.dex)
"$TOOLS/zipalign" -f 4 "$TMP/probe.apk" "$TMP/aligned.apk"
keytool -genkeypair -keystore "$TMP/key.jks" -storepass android -alias probe \
  -keyalg RSA -dname "CN=probe" -validity 30 2>/dev/null
"$TOOLS/apksigner" sign --ks "$TMP/key.jks" --ks-pass pass:android --out "$OUT" "$TMP/aligned.apk"
