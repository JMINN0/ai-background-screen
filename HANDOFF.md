# 交接文件

> 写给下一个接手的 AI（或者未来的我）。会话历史不可靠，这份文件和 git 才算数。
> 最后更新：2026-12-25（+08:00）

---

## 一句话状态

虚拟屏主链路全部跑通并实测过。**0.9.5 已发布**（GitHub `7efdd62` + npm `latest=0.9.5`），当前 **0.9.6 升版与兼容说明准备中**（本地未 commit/push/publish，修复提交 `30804d7` 已入）。0.9.5 含只读 `vdisplay doctor`、Batch 1 性能优化（shot 94.5ms、input 无连拍 453–601ms、自动 9 格 1.45s、冷启 9.33–11.46s）、shots 隔离/清理、human 边界文档、新浮窗、统一 `DSH_ADB_TARGET > ADB_TARGET`、overlay 签名口令环境变量化；单测 37/37 通过，发布记录 doctor 17✅/0⚠️/0❌，npm 54 文件、10 bin 完好。0.9.6 增 6 项修复并记录红魔 NX809J Android 16 单机 Minecraft 3D 实测。

```
git   7efdd62（release: 0.9.5，已推送 origin/main）
npm   ai-background-screen@0.9.5（latest=0.9.5，54 文件，shasum b2ec8eb26030b1dc13beed8d3350ab333503c6e9）
设备  发布后已清理：0 虚拟屏 / 0 残留进程 / 0 daemon
```

### 0.9.6 升版与兼容说明准备（2026-12-25，未发布）

- **`30804d7` 的 6 项修复**：`screen/bin/mcp-server.mjs` 的 `initialize.serverInfo.version` 动态读 `package.json`（兜底 `0.0.0`）；隐藏浮窗建议改为 `com.android.calculator2` / `com.android.calendar`；`tool-spec.js` 的 `hwc` 描述与 `ProbeActivity.java` 过期注释改为当前版本不再写全局 `debug.sf.enable_hwc_vds`；`vdisplay_open` 仅额外放行精确 `about:blank`（仍拒 `file://`/`javascript:`/`content:`）；`vdisplay_launch` 支持严格校验+单引号转义的 `extras`（key `[A-Za-z0-9_.-]{1,64}`、值仅 string/32位整数/boolean、拒 shell 元字符）；`overlay/build.sh --install` 失败只打印原因并退出，不再自动 `adb uninstall com.dsh.overlay`。
- **版本/文档**：`screen/package.json`、`screen/dsh.plugin.json` 升到 **0.9.6**；README.md、screen/README.md、README.en.md、llms.txt、HANDOFF.md、CHECKLIST.md 已补 0.9.6 条目；`.github/workflows/ci.yml`、`.github/` 原样保留。
- **实测兼容结论（红魔 NX809J / Android 16）**：`com.mojang.minecraftpe`（L0 单人）在 `debug.sf.enable_hwc_vds=0` 默认合成、横屏 `1592×720` 下直接渲染 3D 标题画面约 **60.2 FPS**（ANGLE/Vulkan 1.4.295，0 EGL/Vulkan 报错），冷启约 **10.31s**、截图约 **56ms**。这是该机单次实测；其他 3D/OpenGL/Vulkan 游戏不保证；带 `libanogs`/`libnesec`/`libtersafe` 的联机反作弊网游因特征暴露与风控风险仍不建议跑在虚拟屏。
- **验证**：`cd screen && node --test test/*.test.mjs` **41/41**；`node --check` 关键入口；`git diff --check`；`npm pack --dry-run` 确认 **0.9.6 / 54 文件**、无 `.jks`/`.OLD-LEAKED`。本轮未 commit/push/publish（待发布）。

### 0.9.5 发布与发布后体检（2026-12-25）

- **新增 `vdisplay doctor`**：`screen/src/doctor.js` + `bin/vdisplay.mjs` + `test/doctor.test.mjs`；只读体检 Node、adb/目标、SDK、权限、ffmpeg/ffprobe/ImageMagick convert/python3+OCR、assets 五件套字节数、设备端 overlay、`/sdcard` 历史残留提示、`VD_TOOL_PROFILE`；`--json` 纯 JSON；不启动 daemon、不改设备、不删文件；MCP 工具数仍 49 spec / 47 MCP。
- **环境变量统一**：`DSH_ADB_TARGET` 优先、`ADB_TARGET` 次之（再 state.json port / 127.0.0.1:5555），覆盖 target.js、disphost.js、vd.js、displayhost/framesrv build 脚本、CLI helper、watchdog、doctor。
- **安全 hygiene**：`overlay/build.sh` 移除内置默认签名口令，只读 `DSH_OVERLAY_STORE_PASS`（兼容旧 `DSH_KS_PASS`），缺省即报错退出且不打印；`.gitignore` 补 `*.jks*`/`*.keystore*`/`*.OLD-LEAKED*`；tracked 扫描无密钥；本地 ignored 密钥不入 npm 包。
- **版本/文档**：`screen/package.json`、`screen/dsh.plugin.json`、README.md、screen/README.md、README.en.md、docs/MCP-配置指南.md、llms.txt 均同步 0.9.5；根 package.json 保持 private 0.1.0。
- **验证/发布记录**：`node --test test/*.test.mjs` **37/37**；doctor 发布前 16✅/1⚠️（/sdcard 8 个历史残留只提示）/0❌，清理后 **17✅/0⚠️/0❌**；npm pack 54 文件 1,276,114 B（无 .jks/旧密钥/临时文件），10 个 bin 完好；GitHub `7efdd62`、npm `latest=0.9.5`、shasum `b2ec8eb26030b1dc13beed8d3350ab333503c6e9`。
- **干净环境 npm 演练（a17）**：隔离目录 `npm install ai-background-screen@0.9.5`（仅 1 包）→ 安装后 `vdisplay doctor` **17✅/0⚠️/0❌**（无 DSH 源码仍找到随包 assets）；`vdisplay-mcp` initialize+tools/list：full **47**、`VD_TOOL_PROFILE=core` **13**；`import('ai-background-screen')` 正常；DSH App 当前 `dsh-go-plugin-screen` 是 local workspace symlink，版本 0.9.5。演练目录已删。
- **CI**：新增 `.github/workflows/ci.yml`（main push/PR；Node 22/24；关键入口 `node --check`、全量单测、`npm pack --dry-run` 卫生断言拒绝 `.jks`/`.OLD-LEAKED`/`.env`/node_modules/.git，并校验 doctor/shots/双 dex/scrcpy/ai-overlay/risk 必含）。
- **已知小问题（未改 0.9.5）**：`mcp-server.mjs` 的 `initialize.serverInfo.version` 仍硬编码 `0.1.0`（与包版本不一致，功能无影响）；本机 `gh` CLI 未安装，未检查 gh 登录态、未发 GitHub Release。

### 0.9.4 改了什么（2026-12-21）

- **不自动恢复上次的 App**：`vd.start()` 不再把 `lastScreenPkgs` / `launchedPkgs` 全部重新拉起；`vd.stop()` 直接清空恢复清单；`markLost()` 不再保存待恢复清单。原因：旧逻辑会把用户已关掉的 X/京东/小红书在下次建屏时重新打开、占后台，且投到非手机尺寸虚拟屏上界面畸形。
- **不随机自动投 App**：`tools._start()` 不传 `pkg` 时不再调用 `pickHomeLike` 自动投候选，屏保持空屏；要打开什么由调用方显式传 `pkg` 或 `vdisplay_launch`。
- **工具说明同步**：`vdisplay_start` 描述改为不传 `pkg` 保持空屏；`README.md` 与 `screen/README.md` 同步；版本 0.9.3 → 0.9.4。
- **验证**：`node --check src/vd.js src/tools.js src/tool-spec.js` 通过；`node --test test/*.test.mjs` 14 项通过；真机（无窗口）验证：空屏启动未自动拉起任何 App，启动计算器→停止→再次启动后屏保持空屏、计算器未恢复，恢复清单为空；结束时无 daemon/虚拟屏。
- **注意**：0.9.4 是行为变更；不传 `pkg` 的 `vdisplay_start` 不再自动投 App，调用方要显式 `vdisplay_launch` / 传 `pkg`。

### 0.9.3 改了什么（2026-12-18）

- **P0 看门狗误关浮窗**：`streamStart` 新增 `manageOverlay:false`（只补推流：不读写 `screens-mode`、不新建也不关闭已有浮窗）；`vdisplayd.mjs` 的推流看门狗改用 `manageOverlay:false`，旧写法传 `overlay:false` 会被当成这块屏的持久无窗口模式并 `headless-switch` 关窗。显式 `overlay:true/false` 仍是持久窗口模式。
- **P1 空屏自检与候选**：`pickHomeLike` 移除 `com.android.settings`（这台 ROM 上是 type=home，会被 `vd.launch` 硬拒绝）并查询 HOME intent 过滤 type=home 包；自动投候选时 `launch` 返回 `ok:false` 不再当作投上；`vdisplay_start` 无 pkg 且没投上 App 时 `selfCheck allowEmpty` 把画面帧/内容标 `⏭` 跳过，不触发自动修复；空屏摘要写「屏幕还没有 App」。
- **P1 悬浮窗可见**：`selfCheck` 按 `Window #` 切完整 `dumpsys window windows`，要求标题匹配 `dsh-overlay:<port>...` + `Surface: shown=true` + 位置尺寸在屏内；`vdisplay_status`（插件 + CLI）与 daemon `status` 增加悬浮窗模式/端口/window(exists/shown/collapsed)。
- **CLI**：`vdisplay input ... --intent read|write|pay|login|face` 透传到工具层。
- **验证**：`node --check` 38 文件通过；`node --test` 8/8（含真机 `full-verify` 21/21）通过；定向真机：`start` 无 pkg 自动投 `com.android.calculator2`、自检全 ✅（含 `Surface: shown=true`）；对活着的屏调 `vdisplay_stream {displayId,fps:2,manageOverlay:false}` 输出「只补推流…」、窗口仍在且 shown=true、`screens.json` 仍 `{}`；CLI `input tap --intent read` 正常；结束后无 daemon/watchdog/lock/虚拟屏，主屏焦点在 DSH Go。
- **0.9.2 已知问题**：0.9.2 已发布且包含上述 P0；0.9.3 是修复版。0.9.2 是否 `npm deprecate`/`unpublish` 由主人决定，未擅自处理。

### 0.9.2 改了什么（2026-12-18）

- 发布：git `24be785` / npm `ai-background-screen@0.9.2`（已知含 0.9.3 修的 P0）。

- **P1 修复**：移除未验证的僵尸屏自动重建/探测机制（`mHasContent` 对虚拟屏恒 false，真实僵尸态没有真机复现；按 `docs/产品意图.md` 第六节移除，`vdisplay_status` 只按任务数报「屏上 App：…」/「没有 App」，不再单列僵尸态）；修掉 `tools._start` 建屏 state OFF 重试分支引用未定义变量的 `ReferenceError` 并保留 `orientation/maxFps/imePolicy`；改对只读工具集（`vdisplay_shot` / `vdisplay_text` / `vdisplay_find*` 等会触发 `vd.start()` 的不能绕过操作权租约，纯只读集合见 `src/tool-meta.js` 的 `READ_ONLY_TOOLS`）；`vd.launch` 统一校验 `pkg`/`activity` 白名单，堵住 daemon/MCP/CLI 的 activity 命令注入。
- **P2/P3**：`windowState` 接受对象参数（daemon `runTool` 传 `{port}`）；watchdog 在 `vdisplay.json` 缺失时不再当作无屏退出；`stream.forgetDisplay` 扁平格式复位 `st.running`、daemon stop 清 stream、停屏计数排除当前屏；`tapId` 尊重 `input` 的失败/拦截；`start` 成功返回 `ok:true`；只读工具不再续 keepawake（只在 `input()` 注入前续）；`vdisplay_open` 复用 `launch` 的风控定级和 working 光效；MCP 说明去掉 `frames=9` 老路。
- **测试**：`cd screen && node --test` 8/8 通过（包含 `test/full-verify.mjs` 真机 21/21）；结束时无 daemon/watchdog/lock/虚拟屏，主屏焦点回到 DSH Go。
- **版本/文档**：`screen/package.json` 0.9.1 → 0.9.2；工具数 49（MCP 暴露 47）；README、README.en、llms.txt、ARCHITECTURE、AI-使用手册、MCP-配置指南已同步。

---

## 五分钟上手

```bash
cd /root/workspace/offscreen-android/screen

# 1. 起 daemon
nohup node bin/vdisplayd.mjs > /tmp/vd.log 2>&1 &
sleep 12
P=$(python3 -c "import json;print(json.load(open('/root/.dsh/plugin-screen/cli-daemon.json'))['port'])")

# 2. 建屏 + 投 App
curl -s --noproxy '*' -m 240 -X POST "http://127.0.0.1:$P/cmd" \
  -H 'content-type: application/json' -H 'x-client-id: me' \
  -d '{"action":"start","args":{"pkg":"com.android.calculator2"}}'

# 3. 点一下（会自动返回 9 格连拍）
curl -s --noproxy '*' -m 85 -X POST "http://127.0.0.1:$P/cmd" \
  -H 'content-type: application/json' -H 'x-client-id: me' \
  -d '{"action":"runTool","args":{"tool":"vdisplay_input","args":{"kind":"tap","nx":0.385,"ny":0.556,"intent":"read"}}}'
```

**MCP 工具名**：`vdisplay_start` / `vdisplay_input` / `vdisplay_shot` / `vdisplay_text` /
`vdisplay_burst` / `vdisplay_launch` / `vdisplay_stop` / `vdisplay_status`

---

## 绝对不许做的事

```
❌ am start 不带 --display          → 开到用户主屏上
❌ input 不带 -d                    → 打到用户主屏上
❌ adb shell input -d 手动敲坐标      → 坐标系不同，必偏（两次踩到，见下面「坑」）
❌ 改任何系统设置（亮度/音量/熄屏/WiFi）→ 子代理改过，用户很生气
❌ vd.destroy_content=false         → 会把 App 搬到用户主屏
```

---

## 已完成 + 怎么验证

| 功能 | 状态 | 验证方式 |
|---|---|---|
| 建屏（DisplayHost 自建，不依赖 scrcpy） | ✅ 实测 | `vdisplay_start` 输出「虚拟屏存在 state=ON」 |
| 六项自检 | ✅ 实测 | 建屏输出末尾「创建完成并自检通过」 |
| 悬浮窗浮起 | ✅ 实测 | 自检里「悬浮窗可见」+ 用户屏幕上能看到小窗 |
| 截图 / OCR | ✅ 实测 | `vdisplay_shot` / `vdisplay_text` |
| 点击 / 滑动 / 双指缩放 | ✅ 实测 | `vdisplay_input` kind=tap/swipe/pinch |
| **每次操作自动返回 9 格连拍** | ✅ 实测 | tap 后输出「画面（9 格连拍）：~/.dsh/plugin-screen/shots/bursts/…_burst.jpg」 |
| 水滴圆环点击标记 | ✅ 实测 | 拼图里每格落点有青色三层圆环 |
| 滑动轨迹标注 | ✅ 实测 | 起点青环 → 点阵虚线 → 终点红箭头 |
| 并发锁（两会话抢同一块屏） | ✅ 实测 | 第二个会话写操作返回 409 `E_SCREEN_BUSY` |
| 坐标抖动防风控 | ✅ 实测 | 同坐标连点 5 次全中，每次有偏移 |
| 跨会话接屏 | ✅ 实测过 | 新 daemon 能接管旧屏，不重建 |
| 屏 state OFF 自动重试 | ⚠️ 代码已修 | 已修掉重试分支的 `ReferenceError` 并保留全部建屏参数；真机 state OFF 仍难稳定复现，只测到正常路径 |

---

## 未完成 / 需要验证

### ① 「关屏 → 重建 → App 拉回」✅ 2026-12-04 修好并实测

**修之前从来没生效过**，三个独立 bug 叠在一起：

| bug | 位置 | 现象 |
|---|---|---|
| 关屏把恢复清单清空了 | `stop()` 里 `launchedPkgs = []` | 主动 stop→start 永远恢复不出东西 |
| 调 launch 传了对象不是包名 | `restoreApps` 里 `launch({pkg,mode})` | `am start` 收到 `[object Object]`，静默失败 |
| 恢复的 App 被自动投的占位 App 盖住 | `tools.start()` 自动挑一个 App 投 | 恢复了但在后面一层，看着像没恢复 |

**实测结论**：`restored: ["com.android.calculator2"]`，新屏前台就是计算器，
进程是同一个（pid 复用），但**界面状态（输入的数字）丢了**。

**这是平台限制，不是 bug**：销毁 VirtualDisplay 会销毁它上面的 Task，
Activity 被重建。App 自己要实现 `onSaveInstanceState` 才能带回状态，计算器没有。

### ①-b 所以「数据不丢」到什么程度

```
✅ 不丢    ：只要不调 vdisplay_stop、DisplayHost 不死 —— 屏和界面一直都在
             （架构已经保证：屏归 DisplayHost，杀 scrcpy 不影响）
❌ 会丢    ：主动 stop 再 start，或 DisplayHost 进程死掉 → 界面状态丢，App 能拉回
```

### ② 悬浮窗在重建屏之后会不会自己回来
没测。可能需要在建屏后重新调 streamStart。

### ③ DisplayHost 没有看门狗
daemon 有 watchdog（`bin/watchdog.mjs`），但**DisplayHost 进程死了没人管**。
它是屏的持有者，死了屏就没了（实测过：kill DisplayHost → 屏消失）。

### ④ framesrv 还在用 ImageReader 镜像
能工作，但是双份开销（DisplayHost 编码一次 + framesrv 再镜像一次）。
理想是 framesrv 直接吃 `/stream.h265` 解码。

---

## 已知做不到（不是 bug，是限制）

| 限制 | 原因 |
|---|---|
| 3D 游戏在虚拟屏全黑 | 虚拟屏无硬件合成层，UE4/Unity 起不来（历史实测） |
| FLAG_SECURE 的 App 截不到 | 系统保护，无 root 绕不过 |
| OCR 认不出 ÷ × − . = | 实测 20 个键只认出 15 个，**所以已改为视觉优先**，别再用 OCR 找按钮 |
| 输入法不能在虚拟屏上用 | 会抢用户键盘，用户明确禁止。中文走剪贴板 + KEYCODE_PASTE |
| 多指手势的压力/MOVE 事件 | `adb input` 造不出来，只有 scrcpy 控制通道能做 |

---

## 踩过的坑（会重演的，别重复踩）

### 坑 1：坐标体系（踩了两次，两个子代理都栽在这）

```
截图 418 宽，设备 720 宽，差 1.72 倍
把图里的像素当 x/y 传 → 点 8 出 7、点 1 出 4
```
**正确做法**：用 `nx/ny`（0..1 归一化），或者 x/y 按**设备像素**给。
`vdisplay_start` 输出第一行和截图输出里都有这句提醒。

### 坑 2：`catch {}` 吞掉 ReferenceError

改代码时变量作用域写错（TDZ），错误被 catch 静默吞掉，
表现是「代码看着对但从来没执行」。这个项目因为这类问题踩过 4 次。

### 坑 3：变量必须在模块作用域

跨调用要保持的状态（`_lastAction`、`opHolder`、`mutexTail`）放函数里就没用了。

### 坑 4：杀死 DisplayHost = 屏消失

屏是 DisplayHost 进程持有的（VirtualDisplayAdapter 有 linkToDeath）。
杀它屏就没了，App 进程还在但没屏了。

### 坑 6：虚拟屏上按 HOME 键不管用

实测（子代理 2026-12-04）：`input -d <id> keyevent KEYCODE_HOME` 不会把
虚拟屏上的 App 切到后台 —— HOME 是系统级的，会打到主屏。
**绝对不要投 launcher**（2026-12-11 事故：`am start --display N -n <launcher>` 会把
**主屏的桌面任务搬走**，Quickstep 的手势服务跟着走，主屏上滑和多任务当场失灵）。

正确做法（按推荐顺序）：
1. `vdisplay_input { kind: "key", key: "KEYCODE_HOME" }` —— 插件会打开 overlay 包里的
   `DesktopActivity`（虚拟屏专属桌面替身，普通 Activity，不碰主屏 home 任务）
2. 投另一个**普通 App**（先确认它在主屏没有任务，否则也会 reparent）
3. 什么都不做，保持当前 App

### 坑 7：`changed=false` 会误报

刚投上去的 App「从空到有字」这种变化，dHash 抓不到 → 工具说「没测到画面变化」，
但实际生效了。**不要因为这条提示重复点**，截图确认。

### 坑 5：`pkill -f 'vdisplayd'` 会杀掉自己的 shell

用 `ps -eo pid,args | awk '$2 ~ /node$/ && /bin\/vdisplayd/'`。

---

## 收尾清单（每次测试完必做）

```bash
T=127.0.0.1:5555
# 杀 daemon
ps -eo pid,args --no-headers | awk '$2 ~ /node$/ && /bin\/vdisplayd\.mjs/' | awk '{print $1}' | xargs -r kill -9
# 杀设备进程
for p in $(adb -s $T shell "ps -A -o PID,ARGS 2>/dev/null | grep -E 'displayhost|framesrv|scrcpy' | grep -v grep | awk '{print \$1}'" | tr -d '\r'); do
  adb -s $T shell "kill -9 $p"
done
# 停悬浮窗
adb -s $T shell "am force-stop com.dsh.overlay"
# 清 forward 和状态文件
adb -s $T forward --list | grep scrcpy | awk '{print $2}' | xargs -r -n1 adb -s $T forward --remove
rm -f ~/.dsh/plugin-screen/*.json ~/.dsh/plugin-screen/*.lock
```

**然后核对用户设置没被改**：
```bash
adb -s $T shell "settings get system screen_brightness"      # 用户的是自动
adb -s $T shell "settings get system screen_brightness_mode" # 应该是 1
adb -s $T shell "settings get system screen_off_timeout"     # 600000 = 10 分钟
```

---

## 下一个会话第一件事

1. 跑一遍全流程回归（建屏 → 投 App → 点击 → 关屏 → 重建），确认没退化
2. 考虑给 DisplayHost 加看门狗（它死了屏就没了，现在没人管）
3. framesrv 还是 ImageReader 镜像，有双份开销，可以改成吃 `/stream.h265`
