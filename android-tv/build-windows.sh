#!/bin/sh
# Windows (Git Bash) build of MiCamerasTV.apk. Same steps as build.sh, but uses a JDK and Android
# build-tools you point at with JAVA_HOME / ANDROID_SDK_ROOT and avoids .bat wrappers.
#   JAVA_HOME=/c/path/to/jdk-17 ANDROID_SDK_ROOT=/c/path/to/sdk SERVER_URL=http://192.168.1.100:1985 sh build-windows.sh
set -e
cd "$(dirname "$0")"
: "${JAVA_HOME:?set JAVA_HOME to a JDK 17}"
: "${ANDROID_SDK_ROOT:?set ANDROID_SDK_ROOT to the SDK dir}"
BT_VER="${BT_VER:-34.0.0}"
BT="$ANDROID_SDK_ROOT/build-tools/$BT_VER"
AJ="$ANDROID_SDK_ROOT/platforms/android-34/android.jar"
J="$JAVA_HOME/bin"

SERVER_URL="${SERVER_URL:?set SERVER_URL, e.g. http://192.168.1.100:1985}"
KEY_FILE="${API_KEY_FILE:-../server/api-key.txt}"
[ -f "$KEY_FILE" ] || { echo "ERROR: $KEY_FILE not found" >&2; exit 1; }
API_KEY="$(tr -d '[:space:]' < "$KEY_FILE")"
VERSION_CODE="${VERSION_CODE:-3}"
VERSION_NAME="${VERSION_NAME:-1.2}"

rm -rf build && mkdir -p build/classes build/gen
[ -f key.jks ] || "$J/keytool" -genkeypair -keystore key.jks -storepass android -keypass android -alias cameras \
  -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Home Cameras TV" >/dev/null 2>&1

cat > build/gen/ServerConfig.java <<EOF
package com.example.micamerastv;
final class ServerConfig {
    static final String DEFAULT_URL = "${SERVER_URL}";
    static final String API_KEY = "${API_KEY}";
    private ServerConfig() {}
}
EOF

"$BT/aapt2.exe" compile --dir res -o build/res.zip
"$BT/aapt2.exe" link -o build/base.apk -I "$AJ" --manifest AndroidManifest.xml \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" --java build/gen build/res.zip

find src build/gen -name '*.java' > build/sources.txt
"$J/javac" -encoding UTF-8 -source 8 -target 8 -classpath "$AJ" -d build/classes @build/sources.txt
find build/classes -name '*.class' > build/classes.txt
"$J/java" -cp "$BT/lib/d8.jar" com.android.tools.r8.D8 --lib "$AJ" --min-api 26 --output build @build/classes.txt

python -I - <<'PY'
import zipfile
with zipfile.ZipFile("build/base.apk", "a", zipfile.ZIP_DEFLATED) as z:
    z.write("build/classes.dex", "classes.dex")
PY
"$BT/zipalign.exe" -f 4 build/base.apk build/aligned.apk
"$J/java" -jar "$BT/lib/apksigner.jar" sign --ks key.jks --ks-pass pass:android --key-pass pass:android \
  --out MiCamerasTV.apk build/aligned.apk
echo "Built MiCamerasTV.apk ($(wc -c < MiCamerasTV.apk) bytes) -> default server: $SERVER_URL (API key embedded)"
