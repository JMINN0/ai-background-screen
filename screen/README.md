# ai-background-screen

在手机上开一块**独立的虚拟屏**，App 跑在那块屏上，Agent 可以点击、滑动、输入、截图，你的主屏和键盘完全不受影响。不是镜像主屏 —— 是另一块真正独立的显示设备。

```bash
# 从 npm 装（推荐，当前 0.9.6）
dsh plugin --profile web add ai-background-screen

# 或者从本地仓库装（要改源码时）
git clone https://github.com/JMINN0/ai-background-screen.git
cd ai-background-screen
dsh plugin --profile web add ./screen
```

本包的 npm 名就是 `ai-background-screen`（旧名 `offscreen-android` 已 deprecate，提示「已改名为
ai-background-screen」）。装完**重启引擎**，工具才会出现。

## 0.9.6 修复与单机 3D 实测

- **`30804d7` 的 6 项修复（版本 0.9.6 准备中）**：MCP `serverInfo.version` 动态读 `package.json`（兜底 `0.0.0`）；隐藏浮窗建议改为 `com.android.calculator2` / `com.android.calendar`；`hwc` 描述/`ProbeActivity` 注释注明不再写全局 `debug.sf.enable_hwc_vds`；`vdisplay_open` 仅放行精确 `about:blank`（仍拒 `file://`/`javascript:`/`content:`）；`vdisplay_launch` 支持严格校验+转义的 `extras`；`overlay/build.sh --install` 失败不再自动卸载 `com.dsh.overlay`。
- **红魔 NX809J / Android 16 实测**：`com.mojang.minecraftpe`（L0 单人）在 `debug.sf.enable_hwc_vds=0` 默认合成、横屏 `1592×720` 虚拟屏下直接渲染 3D 标题画面，约 **60.2 FPS**（ANGLE / Vulkan 1.4.295，0 条 EGL/Vulkan 报错）；冷启约 **10.31s**，截图约 **56ms**。
- **边界**：其他 3D/OpenGL/Vulkan 游戏仍按机型 ROM 默认合成，不保证；带 `libanogs` / `libnesec` / `libtersafe` 的联机反作弊网游因特征暴露与封号风险仍不建议跑在虚拟屏。

## 0.9.5 能力与实测速览

- **工具规模**：工具规格 **49** 个；MCP 暴露 **47** 个（隐藏 `vdisplay_stream` / `vdisplay_stream_stop`）。`VD_TOOL_PROFILE=core` 只暴露 **13** 个高频工具，约省 **53%** schema；默认 `full` 为 47 个。CLI `vdisplay doctor` 是本地命令，**不增加 MCP 工具数**。
- **一键体检**：`vdisplay doctor`（源码目录 `node screen/bin/vdisplay.mjs doctor`；支持 `--json`）只读检查 Node≥22.19/≥24、adb+目标设备、SDK≥31、`ADD_TRUSTED_DISPLAY`、ffmpeg/ffprobe/ImageMagick `convert`/python3+OCR、`assets/` 五件套字节数、设备端 `com.dsh.overlay` 版本、`/sdcard` 历史残留、`VD_TOOL_PROFILE`。缺依赖只提示降级与修复命令；不启动 daemon、不删文件、不改设备。
- **空屏不自动恢复 App**：`vdisplay_start` 不传 `pkg` 时屏保持空屏；不自动恢复上次 App，也不随机投 App。`vdisplay_stop` 后不保留恢复清单。
- **截图/拼图存储隔离**：宿主侧只写 `~/.dsh/plugin-screen/shots/`（`frames/`、`bursts/`；`VD_SHOTS_DIR` 可改但拒绝 `/`、`/sdcard`、`/storage/emulated`）；设备端临时图只写 `/data/local/tmp/dsh-shots/` 并在 `finally` 精确删除。自动清理：frames 24h/200 张/80MB、bursts 7 天/300 组/200MB；`pinned:true` 的截图/拼图跳过自动清理。
- **拟人模式与边界**：`vdisplay_input` 的 `human` 支持 `"auto" | "on" | "off"`；`auto` 下 L0/L1 快路径、L2+ 自动拟人；`on` 强制拟人；`off` 只关闭拟人，不绕过 L3/L4 forbid/readOnly 拦截。Android 注入协议边界：**`isTrusted`、触点面积/真实设备属性、`deviceId` 等由系统控制，应用层无法伪造**；human 只改变节奏、轨迹、压力、耗时，高风控仍应真机人工。
- **新浮窗**：统一 14dp 圆角、2dp inset、2.5dp 描边；收起态 2 字短状态词（待机/操作/等待/完成/异常/重连），117px 宽不出现省略号；working 为提亮青色彗星流光；手柄为右下角半透明弧线；已去掉启动/端口 Toast。
- **随包资源**：`screen/assets/` 内置并随包发布 `displayhost.dex`、`framesrv.dex`、`scrcpy-server.jar`、`overlay/ai-overlay.apk`、`risk.json`（运行不需要构建）。
- **ADB 目标**：统一 `DSH_ADB_TARGET` > `ADB_TARGET` > `$DSH_HOME/plugin-adb/state.json` port > `127.0.0.1:5555`。
- **Batch 1 实测**（红魔 NX809J / Android 16 / API 36；仅 `com.android.calculator2`；CLI+daemon 端到端，L0 无风控）：
  - `vdisplay_shot` 默认 540 JPEG：**94.5ms**（优化前 1464.5ms；framesrv `/frame.jpg` 快路径，`displayId` 严格匹配，失败/PNG/裁剪回退 screencap）
  - `vdisplay_input` 无连拍：**453–601ms**（优化前 1280.7–1697.3ms）
  - `vdisplay_input` 自动 9 格拼图：**1447.0ms**（优化前 3105.7ms）
  - `vdisplay_start` 冷启：**9325.9–11455.4ms**（优化前 11881.9–13990.3ms，DisplayHost `/create` 本身有波动）
  - `vdisplay_text` 首次/热/同帧：**1931 / 1073 / 396ms**（OCR 仍走 PNG；720 JPEG 准确率未达 100%，故意不启用）
  - **L2+ 拟人节奏不被 Batch 1 压缩**；帧驱动等待只对 L0/L1 + `human:auto/off` + 未显式 `settleMs` 生效。

## 为什么不是镜像一块屏

Android 上「造虚拟屏」有两条路，差别是生死攸关的：

| 做法 | 用户主屏上会怎样 |
|---|---|
| `settings put global overlay_display_devices` | 画一块半透明浮窗压在屏幕上、**吃触摸**、**抢输入法**、SurfaceFlinger 43.7%→68~80%、约 5.5W |
| `scrcpy-server` 的 `new_display`（本插件用的） | **完全不显示**。标志位 `FLAG_OWN_CONTENT_ONLY`（内容不跟主屏同步）+ `FLAG_OWN_FOCUS`（不抢主屏焦点）+ 没有 `FLAG_PUBLIC` |

实测：虚拟屏上跑着计算器，主屏仍在放视频，输入法焦点留在主屏（`mDisplayIdToShowIme=0`），主屏截图里没有任何浮窗。

代价：多占约 0.28 个核（基线 0.52 → 0.80 秒/秒），比 overlay 那条路便宜一个数量级。

## 前提

### ① adb 必须先连上（**新用户 100% 卡在这里**）

插件通过 adb 操作手机，默认连 `127.0.0.1:5555`。装完第一条命令前先做这一步：

```bash
# 手机开「无线调试」，配对一次
adb pair <手机IP>:<配对端口>
adb connect 127.0.0.1:5555

# 验证
adb -s 127.0.0.1:5555 shell echo ok
```

> **为什么是 `127.0.0.1:5555`**：无线调试默认绑在 WiFi 网卡上，WiFi 一断就没。
> 先跑一次 `adb tcpip 5555` 之后固定走回环，**关 WiFi、开飞行模式都不断**。

如果 adb 连的是别的目标（模拟器、USB），设环境变量（优先级 `DSH_ADB_TARGET` > `ADB_TARGET`）：

```bash
export DSH_ADB_TARGET=emulator-5554
# 或兼容旧变量：export ADB_TARGET=emulator-5554
```

> ⚠️ 插件**不会自动发现设备**。连不上时报 `device '127.0.0.1:5555' not found` —— 那就是没连上。

### ② 需要 `ADD_TRUSTED_DISPLAY` 权限

需要 `com.android.shell` 拥有 `ADD_TRUSTED_DISPLAY` 权限。一部分机型有（Redmi/红魔/部分三星），Pixel 和部分 Android 15 没有（见 scrcpy issue #5523）；没有时虚拟屏会创建失败。插件启动时会先检查，`vdisplay doctor` 也会提前告诉你；没有就明确报错，不会硬撑。实测机型：红魔 NX809J / Android 16。

## 命令行版本（给任何 agent 用，不限于 DSH）

同一个包也带 CLI，**不需要装 DSH**。Claude Code、opencode、Codex、Cursor 只要能跑 bash 就能用。

```bash
vdisplay start                          # 建一块看不见的屏
vdisplay launch com.tencent.mm          # 把微信投上去
vdisplay shot --out /tmp/wx.jpg         # 截图
vdisplay input tap --nx 0.5 --ny 0.9    # 归一化坐标点击
vdisplay status
vdisplay stop
vdisplay doctor                         # 只读上手体检（可加 --json）
```

完整命令：

```
vdisplay doctor [--json]              # 只读体检，不启动 daemon
vdisplay start [--width 720] [--height 1280] [--dpi 320]
               [--orientation landscape|portrait] [--hwc auto|on|off]
               [--no-overlay] 不创建悬浮窗（只建屏）
vdisplay stop [--forceStopApps]
vdisplay status
vdisplay launch <包名> [Activity]
vdisplay shot [--out 路径] [--width 540] [--format jpeg|png]
vdisplay main-shot [--out 路径]
vdisplay input tap   --x 100 --y 200        或 --nx 0.5 --ny 0.5
vdisplay input swipe --x1 100 --y1 200 --x2 300 --y2 400 [--ms 400]
vdisplay input text  --text "要输入的字"
vdisplay input key   --key KEYCODE_BACK
vdisplay input paste [--text "要粘的内容"]
vdisplay input ...   [--intent read|write|pay|login|face]   操作意图（L2+ 风控；只读操作传 read）
vdisplay tool <工具名> ['<参数 JSON>']   调用完整工具集（--args '<json>' 亦可）
vdisplay daemon stop
```

`vdisplay start` 不传包名时保持空屏（不自动恢复、不随机投 App）；要跑 App 请传 `pkg` 或随后 `vdisplay tool vdisplay_launch`。空屏是合法状态，画面帧/内容两项会标 ⏭ 跳过。
`--no-overlay` 是这块屏的持久无窗口模式；看门狗补推流用 `manageOverlay:false`，不会改这个模式，也不会新建或关闭已有悬浮窗。

加 `--json` 输出机器可读的完整结果；加 `--client-id ID`（或环境变量 `VDISPLAY_CLIENT_ID`）区分不同 agent 的操作权身份。

`vdisplay tool` 可以直接调用完整工具集，参数用 JSON 对象：

```bash
vdisplay tool vdisplay_ui '{"limit": 20}'
vdisplay tool vdisplay_burst '{"cols": 3, "rows": 3}'
```

没有 daemon 时只有 `vdisplay status` 本地查状态、`screen_modes` 这类无状态只读工具本地执行；`vdisplay shot` / `vdisplay text` / `vdisplay_ui` 等需要屏状态的操作会明确报错，不会自动拉起 daemon 或抢占其它宿主持有的屏。写命令才会自动拉起 daemon。

### 为什么需要一个守护进程

虚拟屏跟"建它的那个进程"同生共死。CLI 每次调用都是新进程，退出就把屏带走了 —— 所以 `vdisplay shot` 这种一次性命令没法直接工作。

做法是常驻一个 `vdisplayd`，把屏握在手里，CLI 通过回环 HTTP 把命令发进去：

```
vdisplay（CLI）──HTTP──> vdisplayd（常驻，持有虚拟屏）
```

**CLI 会在写操作时自动拉起守护进程**，你不用管。它闲置 60 分钟且没有虚拟屏时会自己退出，不留垃圾进程；`vdisplay daemon stop` 会同时停掉 watchdog 并清理状态/锁文件。

状态文件在 `$DSH_HOME/plugin-screen/cli-daemon.json`，里面是 `{pid, port}`。

查看守护进程：`vdisplay daemon`；让它退出：`vdisplay daemon stop`。

## 工具（49 个）

本包注册 **49 个工具**（按 `src/tool-spec.js` 实际导出的 spec 数；MCP 暴露其中 **47** 个，隐藏 2 个推流工具；`VD_TOOL_PROFILE=core` 暴露 13 个核心工具，约省 53% schema）。`vdisplay doctor` 是 CLI 只读命令，不计入 MCP 工具数。
下表是最常用的 8 个，**完整清单和参数**见主仓库
[README.md](https://github.com/JMINN0/ai-background-screen/blob/main/README.md) 第六节。

| 工具 | 作用 |
|---|---|
| `screen_modes` | 列出四种操作方式（shell / browser / vdisplay / watch）和各自代价 |
| `vdisplay_start` | 建私有虚拟屏，返回 displayId 与能力标志。支持 `orientation: 'landscape'/'portrait'` 自动调整宽高 |
| `vdisplay_launch` | 把 App 投到虚拟屏（默认接管已有实例，不 force-stop；mode:"fresh" 才重启任务拉前台） |
| `vdisplay_tap_id` | 按控件 ID 点击，**不用算任何坐标**（配 `vdisplay_ui` 用，图标/字形界面首选） |
| `vdisplay_tap_text` | 按文字找并点击（有文字的界面） |
| `vdisplay_input` | 往虚拟屏定向注入 tap / swipe / text / key / **paste** |
| `vdisplay_shot` | 截虚拟屏，返回本地路径，可直接当图片读 |
| `screen_shot_main` | 截主屏（只读），用来核对有没有影响用户 |
| `vdisplay_status` | 屏状态、上面跑着什么、主屏焦点是什么 |
| `vdisplay_stop` | 销毁 |

> **2026-12-20 起：`vdisplay_start` 不再自动恢复上次的 App，也不随机投一个 App。** 不传 `pkg` 时屏保持空屏；由调用方显式传 `pkg` 或随后用 `vdisplay_launch` 打开。`vdisplay_stop` 不再保存恢复清单，关掉的 App 不会被重新拉起。

## 按任务选方式

1. 能用 `adb shell` 办的（装包、看日志、改设置）→ 不开屏，零打扰
2. 网页交互 → `dsh-go-plugin-web` 的 CDP，不点屏幕
3. 必须"看界面再点"的 App → `vdisplay_*`
4. 用户想看你干了什么 → `vdisplay_shot` 截图发上来

## 横屏/竖屏支持

`vdisplay_start` 支持 `orientation` 参数：

```javascript
// 横屏（确保宽 > 高）
await vdisplay_start({ orientation: 'landscape' });  // → 1280x720

// 竖屏（确保高 > 宽）
await vdisplay_start({ orientation: 'portrait' });   // → 720x1280

// 自定义尺寸
await vdisplay_start({ width: 1920, height: 1080 }); // 直接指定
```

**实测**：Minecraft PE 在横屏虚拟屏（1280x720）上正常渲染；虚拟屏带有 `FLAG_ROTATES_WITH_CONTENT` 标志，App 强制某个方向时虚拟屏会自动旋转匹配。

## 五个实测坑（都写进代码里了）

1. **socket 名有下划线**：`scrcpy_<scid>`。写成 `scrcpy<scid>` 会连不上，server 卡在 accept 不建屏。
2. **scid 必须在有符号 32 位内**：scrcpy 用 `Integer.parseInt(radix 16)` 解析，随机取 `0xffffffff` 会得到 `cd7bccd6` 这种超范围值，server 直接 `NumberFormatException` 退出。
3. **jar 会自杀**：scrcpy-server 启动后 `unlinkSelf` 删自己的 jar，所以要放在 `chmod 555` 的目录里，日志也要写到别处。
4. **客户端一断屏就消失**：必须常驻两个哑客户端（video + control）。
5. **`screencap -d` 要 SurfaceFlinger 的 64 位 id**，不是逻辑 displayId；传错会报 `Display Id 'NN' is not valid`，不带 `-d` 就截到主屏，看起来像"这块屏在镜像主屏"。

## 判据：这块屏到底能不能托管 App

看 `dumpsys display` 里 **`DisplayDeviceInfo`** 那一行：

```
FLAG_OWN_CONTENT_ONLY + FLAG_OWN_FOCUS  → 能托管，内容独立
缺 OWN_CONTENT_ONLY                     → 内容跟主屏（镜像）
缺 OWN_FOCUS                            → 窗口拿不到焦点
```

`mBaseDisplayInfo` / `mOverrideDisplayInfo` 那两段**永远**不带这两个标志，别拿它判断（我踩过，误判成"不能托管"）。

`canHostTasks` 也不能当判据——实测能正常投 App 的屏，它在 `mBaseDisplayInfo` 里是 `false`。

## 主屏保护

`vdisplay_launch` 的当前行为：

1. 默认 `mode:"move"` **不 force-stop**，尽量搬已有任务保留进程/状态；如果目标包正在主屏前台，直接拒绝，不会把它从用户眼前搬走。只有显式 `mode:"fresh"` 才会 force-stop 后重启。
2. 投完校验主屏焦点没变
3. **只报告，不自动还原** —— 会告诉主屏焦点变没变，但不会主动去改你的主屏。自动还原试过，在「用户自己切了 App」时会误判，反而去动用户的主屏，所以去掉了。

第 2 步的判据只能读 **display 0 的 `mCurrentFocus`**：`dumpsys activity activities | grep topResumedActivity` 是全局的，虚拟屏上的 Activity 也会算进来，会误判。

## 已知限制

### 3D 游戏与 HWC

**当前版本不修改全局 `debug.sf.enable_hwc_vds`。** 早期文档写的“检测到 `vds_allow_hwc=1` 就自动置 1”已删除：
该属性是全局 SurfaceFlinger 状态，普通 App 可读，且实测发现运行时修改对已启动的合成器不可靠。现在 `vdisplay_start` 的 `hwc` 参数只保留接口兼容/记录，`hwc:"off"` 也不写系统属性。

因此：轻量 App（计算器、设置、浏览器、微信等）正常；依赖 HWC 的 3D 游戏/SurfaceView 是否出图**取决于机型 ROM 的默认合成策略**，不做保证，可能黑屏。先运行 `vdisplay doctor` 确认 `ADD_TRUSTED_DISPLAY` 与 SDK；游戏黑屏时请优先用普通视图 App 验证虚拟屏链路，不要把 HWC 当作已自动开启。实测机型：红魔 NX809J（Android 16）：`com.mojang.minecraftpe` 单人在 `debug.sf.enable_hwc_vds=0` 默认合成、横屏 `1592×720` 下可直接渲染 3D 标题画面（约 60.2 FPS，ANGLE/Vulkan 1.4.295，0 EGL/Vulkan 报错；冷启 10.31s、截图 56ms）；联机反作弊网游不建议在虚拟屏运行。

### 其他

- 没有 root。虚拟屏上的 App 仍然受 SELinux 约束，读不了别人的 `/data/data`。
- 虚拟屏与插件进程同生共死：引擎重启，屏自动消失，任务里的 App 也会结束。
- 每次 `start` 会多占约 0.28 核，用完记得 `vdisplay_stop`。

## 构建与签名（仅在改原生组件时需要）

运行时不需要构建，`screen/assets/` 已随包提供 `displayhost.dex`、`framesrv.dex`、`scrcpy-server.jar`、`overlay/ai-overlay.apk`、`risk.json`。

```bash
bash tools/fetch-sdk.sh
DSH_OVERLAY_STORE_PASS='你的签名密钥口令' bash overlay/build.sh   # 默认只编译；--install 才装机
bash displayhost/build.sh
bash framesrv/build.sh
```

`overlay/build.sh` 不再内置任何默认口令：未设置 `DSH_OVERLAY_STORE_PASS`（兼容旧 `DSH_KS_PASS`）会直接报错退出，不会打印口令值。`*.jks*`、`*.keystore*`、`*.OLD-LEAKED*` 已被 `.gitignore` 排除，禁止入库。
