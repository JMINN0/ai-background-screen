#!/bin/bash
# 编译 DisplayHost：javac → d8 → dex
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$SCRIPT_DIR"

SDK="$ROOT_DIR/tools/sdk"
BT=/usr/lib/android-sdk/build-tools/debian
ADB="adb -s ${DSH_ADB_TARGET:-127.0.0.1:5555}"

[ -f "$SDK/android-30.jar" ] || { echo "缺 android-30.jar"; exit 1; }
[ -f "$SDK/r8.jar" ] || { echo "缺 r8.jar"; exit 1; }

rm -rf build && mkdir -p build/classes

echo "编译 java → class"
javac -source 8 -target 8 -bootclasspath "$SDK/android-30.jar" \
  -d build/classes $(find src -name '*.java') 2>&1 | grep -v "warning:" || true

echo "class → dex"
java -cp "$SDK/r8.jar" com.android.tools.r8.D8 \
  --min-api 29 --lib "$SDK/android-30.jar" \
  --output build $(find build/classes -name '*.class') 2>&1 | grep -v "^Warning" || true

[ -f build/classes.dex ] || { echo "❌ 没生成 dex"; exit 1; }
echo "✅ build/classes.dex $(stat -c%s build/classes.dex) 字节"

echo "推到设备"
"$ADB" shell "mkdir -p /data/local/tmp/dshhost" 2>/dev/null
"$ADB" push build/classes.dex /data/local/tmp/dshhost/displayhost.dex 2>&1 | tail -1
"$ADB" shell "chmod 644 /data/local/tmp/dshhost/displayhost.dex" 2>/dev/null
echo "✅ 已部署"
