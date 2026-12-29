#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export JAVA_HOME="${JAVA_HOME:-/home/xtdev/opt/jdk-17}"
export ANDROID_HOME="${ANDROID_HOME:-/home/xtdev/opt/android-sdk}"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
cd "$ROOT"
npm run build-extension
mkdir -p "$ROOT/android/app/src/main/res/mipmap-xxxhdpi"
cp "$ROOT/extension/icon.png" "$ROOT/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png"
printf 'sdk.dir=%s\n' "$ANDROID_HOME" > "$ROOT/android/local.properties"
cd "$ROOT/android"
"${GRADLE:-/home/xtdev/opt/gradle-8.7/bin/gradle}" assembleDebug
echo "APK: $ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
