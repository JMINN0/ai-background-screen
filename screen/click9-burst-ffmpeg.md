# 点击前中后 9 帧：ffmpeg 命令与实测数据

> 只读源码 + 本机 ffmpeg 实测（Android 16 / 8 核 / 无 /dev/video*，纯软解）。
> 所有数字都在 `/root/workspace/offscreen-android/screen` 外的 /tmp 测试目录里跑出来。

## 结论一句话

能做到。**一条 ffmpeg 命令**就能把「点击前 → 点击瞬间 → 点击后」的 9 帧拼成一张 3×3，
成本 210-340ms（对比现在 9 次调用 2.2-3.1 秒）。

## 可直接跑的命令

```bash
# $1 = 从 h264 缓冲写出的临时流，$2 = 点击锚点在该流里的解码帧号
IN=${1:-buf.h264}; ANCHOR=${2:-368}
SEL="eq(n\,$((ANCHOR-28)))+eq(n\,$((ANCHOR-21)))+eq(n\,$((ANCHOR-14)))+eq(n\,$((ANCHOR-7)))+eq(n\,$ANCHOR)+eq(n\,$((ANCHOR+7)))+eq(n\,$((ANCHOR+14)))+eq(n\,$((ANCHOR+21)))+eq(n\,$((ANCHOR+31)))"
ffmpeg -hide_banner -loglevel error -f h264 -i "$IN" \
  -vf "select='$SEL',scale=138:305,tile=3x3" \
  -fps_mode passthrough -frames:v 1 -update 1 -y click9.jpg
```

出图 414×915 = 220 token（和一张单图同价，看 9 个时间点）。

### 三个不能省的参数

| 参数 | 为什么 |
|---|---|
| `-fps_mode passthrough` | 不加会被补帧，tile 里出现重复帧 |
| `-frames:v 1 -update 1` | **`-update 1` 是关键**。只写 `-frames:v 1` 且输出不是序列时，image2 会因为「同名文件不能写两次」报 `Cannot write more than one file with the same name`，然后**只留下第一帧** |
| `-f h264 -i` | 输入是裸 Annex-B，必须指定格式 |

## 实测性能（同一份 400 帧缓冲，720×1592）

| 方案 | 中位耗时 | 说明 |
|---|---|---|
| 9 次独立 ffmpeg | **2565ms** | 每次都要从关键帧解到目标帧 |
| 一条 `select`+`scale`+`tile` | **338ms** | 一次解码，选 9 帧 |
| 只喂点击前后 44 帧窗口 | **213-237ms** | 解码量才是成本（范围是两个不同测试流） |
| 已解好的 9 张 JPEG → tile | **131ms** | 常驻解码器的路 |
| 现状 `grabJpeg`（单帧） | 261ms | 而且拿到的**不是最新帧** |

`-threads` 调优没意义（1/2/4/8 都在 250-370ms 波动），瓶颈是解码像素量。

## 关键发现：GOP 决定一切

**实测两段真实 scrcpy 抓包：**

```
vd-live-1794818729845.h264  137 帧   SPS=1 PPS=1 IDR=1  → GOP = 整条流
vd-live-1794824401626.h264   80 帧   SPS=1 PPS=1 IDR=1  → GOP = 整条流
```

**关键帧不是周期性的，整条抓包只有一个 IDR。** 这意味着：

- 想取「点击前 0.5 秒」的帧，必须从**那个唯一的 IDR** 解起
- 400 帧缓冲里如果 IDR 已被挤出去，**一帧都解不出来**
- 实测：没有 IDR 时 ffmpeg 仍吐出 8292 字节的纯色图，`size>0` → 现有代码判 `ok:true`，**静默返回垃圾**

### 解法：让编码器每秒出一个关键帧

scrcpy 5.0.1 的 dex 里有 `video_codec_options` / `i-frame-interval`（`strings server.dex` 验证），
启动参数加 `video_codec_options=i-frame-interval:int=1` 即可。

加上之后：
- 缓冲里永远有 ≈1-2 秒可切
- 点击前后窗口 ≈ 44 帧 → `canDecode` 只要 **~210ms**
- 坏帧最多影响 1 秒，不会像现在这样雪崩

代价：码率上升（实测 crf 无关，GOP 22 vs 无穷大，文件大小从 510KB → 1.89MB，**3.7 倍**）。
400 帧缓冲内存从 3.6MB 涨到约 13MB —— 换来可切性和 40% 的延迟下降，值得。

## 发现的现有 bug（与本次需求直接相关）

### ① `grabJpeg()` 返回的是**第一帧**，不是最新帧

`src/video.js:406`：

```js
args.push('-vsync', '0', '-frames:v', '1000', '-y', out);
```

没有 `-update 1`。image2 复用一个文件名时会报错退出，**留下的是第一帧**。

带帧号的测试流（400 帧，每帧画着自己的编号）实测：

```
grabJpeg 写法输出      → FRAME 0
加 -update 1 后        → FRAME 399
```

PSNR 交叉验证：`grabJpeg 输出 vs 第1帧 = 62.56`（几乎完全一致），`vs 第137帧 = 18.12`。

**`-update 1` 单独加会慢到 1.6-1.9 秒**（它把每一帧都编码一遍再覆盖）。
正确修法是换成 `select`：

```js
// 不要: -vsync 0 -frames:v 1000 -update 1
// 而要:
args.push('-vf', `select=eq(n\\,${lastIdx})`, '-fps_mode', 'passthrough',
          '-frames:v', '1', '-update', '1', '-y', out);
// 实测 260ms，和现在一样快，但真的是最后一帧
```

### ② 现有的 `burstJpeg()`（已被并发加入）时间覆盖只有一半

`src/video.js:450` 用 `select='gte(n,15)*not(mod(n,K))'`，K 按 `fps×2` 估步长。

400 帧带帧号流实测结果：

```
12  38  63  88  114  139  164  190  215
```

**只覆盖了前 54%，最新的第 399 帧完全没采到。** 用户要的「点击后」整段缺失。

根因是 `spanSec = packets.length / (fps * 2)` 假设「一帧约 2 包」——
但实测 `packets` 里一帧就是一个包（137 个 VCL NAL = 137 帧 = 137 个 packet），
这个 2 倍是错的，`spanSec` 被算成了一半，fps 抽样只跑到缓冲中段。

修法：锚点已知，**不要用 fps 均匀抽样，直接按锚点算 `eq(n,K)`**。

### ③ `input()` 没有暴露帧号锚点

`src/vd.js:3431`：

```js
const tick = verify ? frameTick() : null;
```

`tick.v` 就是注入那一刻的 `videoReader.frames`（单调递增），
但最终返回值（`src/vd.js:3731`）里**没有这个字段**。

要做「点击前中后」，这个锚点必须带出来。改动很小：

```js
return withL3(withTactic({
  ...
  frameAt: tick && tick.kind === 'frames' ? tick.v : null,   // 新增
}));
```

之后调 ffmpeg 时，锚点帧号 = `frameAt - 当前 packets[0] 对应的 frames 计数`。
`st.packets` 每项已有 `at: Date.now()`（`video.js:164`），也可以用墙钟对齐。

## 做不到 / 有限制的部分

1. **没有 IDR 就解不出任何帧。** 不是慢，是零。必须改 scrcpy 启动参数，否则缓冲一旦滑过 IDR 就永久黑。
2. **`-ss` 对裸 h264 无效。** 实测 `could not seek to position 8.000` —— Annex-B 没有索引。必须自己按 NAL 切窗口再喂。
3. **`select` 的 `n` 是解码顺序的帧号**，不是 PTS。scrcpy 的 PTS 高位被 flag 占了，靠不住。用 `packets.length` 数帧是对的（实测一帧=一包），但**不能乘 2**。
4. **9 个切片不能各自从不同关键帧开始**，除非关键帧间隔够短。现在 GOP=整条流，只能共享同一个 IDR。

## 建议的落地顺序

1. scrcpy 启动加 `video_codec_options=i-frame-interval:int=1`（一行，见效最大）
2. `grabJpeg` 换成 `select` 写法（修 bug + 不掉速）
3. `input()` 返回值加 `frameAt`
4. 新工具 `vdisplay_click_frames`：拿 `frameAt` → 从 `st.packets` 切窗口 → 跑上面那条命令

## 边界情况（实测，必须处理）

### 索引超出可用帧 → 后半截是黑格

137 帧的流、锚点 130，`ANCHOR+31 = 161 > 136`，结果只有 5 格有内容，
第 6-9 格灰度均值 = 0（纯黑）。模型看到黑格会以为「画面坏了」。

### 在 `select` 里重复写同一个 `eq(n,K)` **不会复制帧**

实测：`eq(n,102)+...+eq(n,136)+eq(n,136)+eq(n,136)+eq(n,136)` 仍只输出 6 帧，
后 3 格照旧是黑。ffmpeg 对每一帧只求一次表达式，命中与否是布尔值。

**所以填格必须在 JS 侧做，不能指望 select：**

```js
const last = st.packets.length - 1;
const idx = offsets.map((d) => Math.max(0, Math.min(last, anchor + d)));
// 去重后如果不足 9 个，就在 JS 里复制文件到序列，再单独调一次 tile
// —— 和 timeline.js 现在「重复帧填满网格」的做法一致
```

或者更省事：锚点靠近缓冲末尾时**缩小窗口**（改成锚点前 8 帧、后 0-4 帧），
保证 9 个索引都在 `[0, last]` 内且互不相同。

### `tpad=stop_mode=clone` 不可靠

实测 `tpad=stop_mode=clone:stop_duration=1,fps=9,tile=3x3` 会在中间插入
fps 重采样帧，9 格内容全乱（灰度均值 0/1/5/7/13/22/37 混杂），不能用来填格。

## 关于 `-update 1` 的补充

`-frames:v 1` 配合非序列文件名时，**必须** `-update 1`，否则 image2 报
`Cannot write more than one file with the same name`。
但 `-update 1` 会让 ffmpeg 把每帧都编码一遍（实测 1.6-1.9 秒）。
本方案只用 `select` 选出 9 帧、`tile` 只留 1 帧输出，所以不受这个惩罚影响（实测 210-340ms）。
