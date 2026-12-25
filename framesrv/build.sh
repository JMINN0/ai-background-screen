#!/bin/bash
# 编译 framesrv：Java → dex，推到设备。
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$SCRIPT_DIR"
SDK="$ROOT_DIR/tools/sdk"
ADB_TARGET="${DSH_ADB_TARGET:-${ADB_TARGET:-127.0.0.1:5555}}"
ADB=(adb -s "$ADB_TARGET")

[ -f "$SDK/android-30.jar" ] || { echo "缺 android-30.jar，先跑 scripts/restore-toolchain.sh"; exit 1; }
[ -f "$SDK/r8.jar" ] || { echo "缺 r8.jar，先跑 scripts/restore-toolchain.sh"; exit 1; }

rm -rf build/classes && mkdir -p build/classes
javac -source 8 -target 8 -nowarn -cp "$SDK/android-30.jar" \
  -d build/classes src/com/dsh/framesrv/Main.java
java -cp "$SDK/r8.jar" com.android.tools.r8.D8 --min-api 26 --release \
  --lib "$SDK/android-30.jar" --output build/ build/classes/com/dsh/framesrv/*.class
echo "✅ build/classes.dex $(stat -c%s build/classes.dex) 字节"

# 同步到 assets：framesrv.js 优先加载 screen/assets/framesrv.dex，
# 不同步就会一直跑旧版（此前一直停在 2026-11-22，漏掉了隐私守卫等多项修复）。
cp build/classes.dex ../screen/assets/framesrv.dex
echo "✅ 已同步 screen/assets/framesrv.dex $(stat -c%s ../screen/assets/framesrv.dex) 字节"

echo "推到设备（$ADB_TARGET）"
"${ADB[@]}" shell "mkdir -p /data/local/tmp/dshframe"
"${ADB[@]}" push build/classes.dex /data/local/tmp/dshframe/frame.dex >/dev/null
"${ADB[@]}" shell "chmod 644 /data/local/tmp/dshframe/frame.dex"
echo "✅ 已推到设备 /data/local/tmp/dshframe/frame.dex"
