#!/usr/bin/env bash
# Builds the signed APK: android/app/build/outputs/apk/release/Valu-Dash-Android-<version>.apk (and prints its path).
# Needs JDK 17 and the Android SDK (platform 35, build-tools 35.0.0). The release key is ~/.valudash-android/release.jks, its
# password is in the macOS keychain (item "valudash-android-keystore"). Every update must be signed with that same key.
# Without the key (other people building this): ./gradlew assembleDebug
set -euo pipefail
cd "$(dirname "$0")"
export JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 17)}" ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export VD_KS_FILE="$HOME/.valudash-android/release.jks"
[ -f "$VD_KS_FILE" ] || { echo "STOP: no release key at $VD_KS_FILE"; exit 1; }
VD_KS_PASS="$(security find-generic-password -s valudash-android-keystore -w)"; export VD_KS_PASS
./gradlew --no-daemon -q assembleRelease
VER="$(sed -n 's/^val appVersion = "\(.*\)"/\1/p' app/build.gradle.kts)"
OUT="app/build/outputs/apk/release"; cp "$OUT/app-release.apk" "$OUT/Valu-Dash-Android-$VER.apk"
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --min-sdk-version 25 "$OUT/Valu-Dash-Android-$VER.apk"
if unzip -p "$OUT/Valu-Dash-Android-$VER.apk" 'assets/*' | grep -qaiE 'daniel''holmstock|10\.0\.0\.[0-9]+'; then echo "STOP: personal details inside the APK"; exit 1; fi
echo "$PWD/$OUT/Valu-Dash-Android-$VER.apk"
