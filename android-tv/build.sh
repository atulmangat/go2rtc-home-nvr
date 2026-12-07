#!/bin/sh
# Builds ultra-lightweight MiCamerasTV.apk: plain Java, zero third-party deps, no Gradle.
# Embeds server URL and API key from ../server/api-key.txt at build time.
set -e
cd "$(dirname "$0")"
SDK=/opt/homebrew/share/android-commandlinetools
BT=$SDK/build-tools/34.0.0
AJ=$SDK/platforms/android-34/android.jar
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export PATH="$JAVA_HOME/bin:$PATH"

LAN_IP="${LAN_IP:-$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo 192.168.1.100)}"
SERVER_URL="${SERVER_URL:-http://${LAN_IP}:1985}"
KEY_FILE="${API_KEY_FILE:-../server/api-key.txt}"
if [ ! -f "$KEY_FILE" ]; then
  echo "ERROR: $KEY_FILE not found. Start lan-proxy.mjs once or generate $KEY_FILE first." >&2
  exit 1
fi
API_KEY="$(tr -d '[:space:]' < "$KEY_FILE")"

rm -rf build && mkdir -p build/classes build/gen
[ -f key.jks ] || keytool -genkeypair -keystore key.jks -storepass android -keypass android -alias cameras \
  -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Home Cameras TV" >/dev/null 2>&1

cat > build/gen/ServerConfig.java <<EOF
package com.example.micamerastv;
final class ServerConfig {
    static final String DEFAULT_URL = "${SERVER_URL}";
    static final String API_KEY = "${API_KEY}";
    private ServerConfig() {}
}
EOF

$BT/aapt2 compile --dir res -o build/res.zip
$BT/aapt2 link -o build/base.apk -I $AJ --manifest AndroidManifest.xml \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code 2 --version-name 1.1 --java build/gen build/res.zip

javac -source 8 -target 8 -classpath $AJ -d build/classes $(find src build/gen -name '*.java')
$BT/d8 --lib $AJ --min-api 26 --output build $(find build/classes -name '*.class')
(cd build && zip -q base.apk classes.dex)
$BT/zipalign -f 4 build/base.apk build/aligned.apk
$BT/apksigner sign --ks key.jks --ks-pass pass:android --key-pass pass:android --out MiCamerasTV.apk build/aligned.apk
echo "Built MiCamerasTV.apk ($(wc -c < MiCamerasTV.apk) bytes) -> default server: $SERVER_URL (API key embedded)"
