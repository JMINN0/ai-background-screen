#!/bin/bash
# 编译 DisplayHost：javac → d8 → dex
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$SCRIPT_DIR"

SDK="$ROOT_DIR/tools/sdk"
BT=/usr/lib/android-sdk/build-tools/debian
ADB_TARGET="${DSH_ADB_TARGET:-${ADB_TARGET:-127.0.0.1:5555}}"
ADB=(adb -s "$ADB_TARGET")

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

# **同步到 assets**：插件的 localDex() 第一个候选就是 screen/assets/displayhost.dex，
# 不更新它，build 出来的东西永远不会被用到（2026-12-09 对抗审查抓到的真问题）。
cp build/classes.dex ../screen/assets/displayhost.dex
echo "✅ 已同步 screen/assets/displayhost.dex $(stat -c%s ../screen/assets/displayhost.dex) 字节"

echo "推到设备（$ADB_TARGET）"
"${ADB[@]}" shell "mkdir -p /data/local/tmp/dshhost"
"${ADB[@]}" push build/classes.dex /data/local/tmp/dshhost/displayhost.dex | tail -1
"${ADB[@]}" shell "chmod 644 /data/local/tmp/dshhost/displayhost.dex"
echo "✅ 已部署"
