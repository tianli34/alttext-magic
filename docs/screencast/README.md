# Screencast 成片（渲染版）

本目录除了原有的分镜脚本（`SCRIPT.md`）与录制准备（`PREP.md`），新增了一条**可复现的渲染链路**：
用 HTML/CSS 重建 App 的 17 个关键界面，按 `SCRIPT.md` 的时间码逐帧渲染，直接产出 1080p 成片。

## 为什么是「渲染」而不是「录屏」

`PREP.md` 描述的是对着真实 dev store 录屏的流程，需要：干净的未安装店铺（拍 onboarding）、1000+ 张图片的演示店铺、跑起来的 PG/Redis/worker、以及可控的扫描与生成耗时。
这条链路的产出不依赖上述环境，**任何一次修改都能在 7 分钟内重新出片**，适合做叙事、节奏、字幕的先期定稿。

需要区分清楚的两件事：

| 用途 | 用哪个 |
| --- | --- |
| 内部评审、节奏定稿、配音对轴、投放素材占位 | 本渲染版（`out/alttext-magic-demo-1080p.mp4`） |
| App Store 正式 listing（要求真实可点） | 仍需按 `PREP.md` 对真实店铺录屏 |

渲染版的界面文案、数值、交互顺序都取自真实代码与 `SCRIPT.md`（2486 张图 / 1742 无 alt / 5000 额度 / 4 段 Bulk Operation 等），但**像素不是真实后台的截屏**。对外发布前请替换为实拍。

## 产物

| 文件 | 说明 |
| --- | --- |
| `out/alttext-magic-demo-1080p.mp4` | 成片：1920×1080 / 15fps / H.264 / 7:02，英文硬字幕 |
| `captions.en.srt` | 软字幕，时间轴与成片一致（80 条，0–422s） |
| `render/index.html` | 画面本体（17 个场景） |
| `render/app.css` | 版式与 Polaris 近似色板 |
| `render/app.js` | 时间轴引擎：`DEMO.seek(t)` 是时间的纯函数 |
| `render/cues.js` | 由 srt 生成的字幕数据（`node render/build-cues.mjs` 重新生成） |
| `qa/` | 关键帧静帧，用于快速自检（可删） |

## 重新出片

```powershell
# 全片
node scripts/screencast/render-video.mjs --out docs/screencast/out/alttext-magic-demo-1080p.mp4

# 只渲染一段（改某一镜时用这个，避免等 7 分钟）
node scripts/screencast/render-video.mjs --start 82 --end 122 --out docs/screencast/qa/s21.mp4

# 只导出静帧（改版式时用这个，秒级反馈）
node scripts/screencast/render-video.mjs --stills 150,232,344,412
```

依赖：本机 Playwright 的 Chromium（已随项目安装）+ 任意带 libx264 的 ffmpeg。
ffmpeg 查找顺序：环境变量 `FFMPEG` → `%TEMP%\ffmpeg-bin` → Playwright 内置（**内置版只有 VP8，不能出 mp4**，所以务必提供带 x264 的版本）。

浏览器里直接打开 `render/index.html` 只能看到第一帧（S0）；调参时用控制台 `DEMO.seek(232)` 跳转。

## 时序（与 SCRIPT.md 一一对应）

| 场景 | 时间码 | 秒 | 内容 |
| --- | --- | --- | --- |
| S0 | 00:00 | 12 | 冷开场：图多 alt 少 |
| S1.1 | 00:12 | 20 | App Store 搜索 → 详情页 → Install |
| S1.2 | 00:32 | 22 | 授权弹窗（仅目录权限）→ 骨架屏 |
| S1.3 | 00:54 | 28 | 首次扫描说明 + 四类 scope + 开始扫描 |
| S2.1 | 01:22 | 40 | 扫描浮窗：四阶段推进 |
| S2.2 | 02:02 | 20 | 切标签离开 → 回来自动接续 |
| S2.3 | 02:22 | 30 | 环形图四分组 |
| S2.4 | 02:52 | 12 | 只读声明 |
| S3.1 | 03:04 | 28 | 一键处理预检（数量 / 成本 / 确认） |
| S3.2 | 03:32 | 48 | 生成：草稿流式产出 + 事实校验 |
| S3.3 | 04:20 | 30 | 候选审核：筛状态、改词、勾选 |
| S3.4 | 04:50 | 18 | 标记装饰性图片 |
| S4.1 | 05:08 | 24 | 发布前影响面 |
| S4.2 | 05:32 | 26 | 写回：锁定批次，重复点击无效 |
| S4.3 | 05:58 | 22 | 验证：后台 alt 字段 → 前台 HTML |
| S5.1 | 06:20 | 24 | 写回历史 before/after → 额度 |
| S5.2 | 06:44 | 18 | 收尾 CTA |

## 加配音

1. 按 `SCRIPT.md` 每镜单独生成音频（文件名 `s1-1.wav` …），或整段生成后按 `captions.en.srt` 切分。
2. 用 srt 时间码对齐：成片的每一秒与 srt 的每一秒严格一致（渲染时长由 `DEMO.duration` 决定，未做变速）。
3. 混音后封装：

```powershell
ffmpeg -i out/alttext-magic-demo-1080p.mp4 -i voice.wav -c:v copy -c:a aac -b:a 192k -shortest out/demo-with-vo.mp4
```

4. 需要背景乐时压在 `-12dB` 以下，并在 00:00–00:03 做 1.5 秒淡入。

## 改画面时的两个约束

1. **不要用 CSS animation/transition 表现运动**。引擎逐帧 `seek`，CSS 动画的相位与时间轴无关，导出会抖。现有一切运动都由 `render(p)` 里按 `p` 计算（`anim.css` 里只剩静态装饰）。
2. **光标位置用选择器，不写死坐标**。`cursor: [[p, '#installBtn'], …]` 会在渲染时解析真实布局，改版式不用重算。

## 与 SCRIPT.md 的已知差异

- 时长 7:02 与脚本一致；每镜秒数一致，但**没有做镜头之间的运镜**（推近/慢滚），只有 S0 的网格缓慢位移与 S2.3 的环形图轻微缩放。
- S1.1 的 App Store 页面为重建版，不含真实评分与评论内容。
- S4.3 的「前台 F12」用一个静态 DevTools 面板模拟，不是真实 devtools。
- 旁白只有硬字幕，无音轨（见上节自行加配）。
