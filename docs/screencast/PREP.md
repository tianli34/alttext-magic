# Screencast 录制准备清单

配合 `SCRIPT.md` 使用。全部命令为 PowerShell（本项目约定，勿用 Git Bash）。

---

## 1. 依赖与现状核对

| 依赖 | 检查命令 | 当前状态（2026-12-01 实测） |
| --- | --- | --- |
| Node | `node -v` | 22.23.4，满足 `>=22.12` |
| Shopify CLI | `shopify version` | 已安装（`%APPDATA%\npm\shopify.ps1`） |
| Docker | `docker info` | 已安装，**容器未启动** |
| PG / Redis 端口 | `Get-NetTCPConnection -State Listen \| ? LocalPort -in 5432,6379` | **无监听** |
| dev server 端口 | `Get-NetTCPConnection -State Listen \| ? LocalPort -in 3000,5173` | **无监听** |
| 录屏软件 | — | **未安装**，建议 OBS Studio |

结论：开录前必须完成第 2 节的环境启动，否则 App 根本打不开。

---

## 2. 启动环境（顺序不能反）

```powershell
# 1) 依赖服务
docker compose up -d
docker compose ps          # 确认 pg / redis 均为 healthy

# 2) 数据库就绪（首次或 schema 变更后）
npm run prisma:generate
npm run prisma:migrate:deploy

# 3) 终端 A：web + tunnel（shopify app dev 会读取 shopify.web.toml，自动跑 prisma 步骤）
npm run dev

# 4) 终端 B：BullMQ worker（16 个 Worker + 8 个调度），不启动则扫描/生成永远不动
npm run dev:worker
```

**验收信号**：`npm run dev` 输出的预览链接可打开；Dashboard 能拉到数据（不是「正在加载仪表盘数据…」）；`docker compose logs -f redis` 里能看到 BullMQ key 活动。

> 常见坑：只跑 `npm run dev:all` 而没有 `shopify app dev` 时，没有 tunnel 地址，Shopify 后台无法加载嵌入式 App。两个终端都要开。

---

## 3. 演示数据准备（决定成片说服力）

**两个店铺，分工不同**：

| 用途 | 店铺 | 要求 |
| --- | --- | --- |
| S1 安装段（00:12–01:22） | **全新 dev store，从未装过本 App** | 否则 `needsNoticeAck` 已被消费，`/app/onboarding` 不再出现，S1.3 拍不到 |
| S2–S5 主体段 | **数据店铺** | 商品 200–800 个、图片 1000–2500 张、含集合横幅与博客封面；有 6–8 件「一看就懂」的商品（白底、主体清晰） |

**制造「缺 alt」的起始状态**：

```powershell
# 批量清空店铺图片 alt（真实脚本，注意：会写线上数据，只在演示店铺执行）
npm run clear:alt
```

或开发环境下用 Dashboard 底部的 `ClearMediaAltPanel` 面板（`[TEMP-DEVTOOLS]`，受 `import.meta.env.DEV` 控制，**生产构建不渲染**——若对着 Railway 生产环境录，只能用上面的脚本）。

**录制前预热**（强烈建议，逐条做完再开录）：

1. 先完整跑一遍「扫描 → 一键处理 → 发布」，确认全链路无报错、无额度不足。
2. 回到待生成状态（重新清空 alt 或删除候选项），让 S3.1 的预检数字是非零值。
3. 准备 3 张纯装饰图（分隔线、背景纹理、纯色横幅），S3.4 要用，且要能一眼看出「不需要 alt」。
4. 在 Shopify 后台打开一个商品页并保持在该标签，S4.3 直接切过去，省掉 3 秒找页面。

---

## 4. 录制参数

| 项 | 设置 |
| --- | --- |
| 分辨率 | 1920×1080，浏览器缩放 100%（125% 会让 Polaris 组件栅格错位） |
| 帧率 | 30fps（60fps 对静态界面无收益，只翻倍体积） |
| 编码 | H.264，CRF 18，preset `slow`，`+faststart` |
| 音频 | AAC 192kbps / 48kHz / 立体声 |
| 浏览器 | Chrome，`Ctrl+Shift+B` 隐藏书签栏，`F11` 全屏；窗口捕获（非显示器捕获） |
| 鼠标 | 系统光标 + OBS 光标高亮（半径 40px，颜色 `#2C6ECB`，与 Polaris 主色一致） |
| 通知 | Windows 勿扰模式开启；关闭微信/QQ/邮件客户端；退出会弹通知的同步盘 |
| 音频轨 | 单独录一条「系统声」备用，方便后期去掉误触提示音 |

**OBS 场景建议**：场景 1 = 浏览器窗口捕获；场景 2 = 全屏（Shopify 后台验证 S4.3 用）。切换用热键，避免录制中出现桌面。

---

## 5. 分段录制与命名

不要一口气录 7 分钟。按镜头单独录，每条一个文件：

```
raw/s0-take1.mp4
raw/s1-1-take2.mp4
raw/s3-2-take1.mp4
```

**理由**：S2.1 的扫描耗时不可控、S3.2 的生成速度不可控，整段录必然出现长空白；分镜录制后按配音长度裁剪，成片才紧凑。

**录制顺序**（先难后易，见 SCRIPT.md 附录 B）：S4.3 → S4.2 → S3.2 → S3.3 → S3.4 → S2.1 → S2.2 → S2.3 → S2.4 → S3.1 → S4.1 → S5.1 → S1.1 → S1.2 → S1.3 → S0 → S5.2。

---

## 6. App Store 商品页尚未上架时怎么办

S1.1 依赖真实的 App Store 搜索结果页。若审核未通过、页面不可搜，两条替代：

1. **用 Preview 链接**：`shopify app dev` 输出的预览地址，改旁白为「Start from a single install link」——把「App Store」换成「install link」，S5.2 的 CTA 同步改。
2. **用草稿 listing 截图**：仅用于内部评审版，不要用于对外投放（对外必须真实可点）。

无论哪种，**不要在成片里出现搜不到的应用名**——观众会去搜，搜不到就流失。

---

## 7. 配音

三种方案，按预算选：

| 方案 | 成本 | 质感 | 备注 |
| --- | --- | --- | --- |
| 自己录 | 0 | 中等，有口音风险 | 用动圈麦 + 安静房间，离麦 15cm，`-16 LUFS` 归一化 |
| AI 配音（ElevenLabs 等） | 低 | 高，英文母语感强 | 用 SCRIPT.md 逐条粘贴，每条单独生成，便于逐镜对齐；注意把 `AltText Magic` 写成 `Alt Text Magic` 喂给 TTS 以保证发音 |
| 找英文配音员 | 高 | 最高 | 按 908 词报价，通常 1–2 天 |

**关键**：先出配音，再剪画面。按配音时间轴放画面，而不是按画面硬塞旁白——后者一定出现语速失控。

---

## 8. 交付规格

| 项 | 要求 |
| --- | --- |
| 主片 | 1920×1080 / 30fps / H.264 MP4 / ≤ 200MB |
| 字幕 | `captions.en.srt`（英文），逐条对齐实际波形后微调 |
| 封面 | 从 S2.3 饼图截一帧，叠标题 |
| 短版 | 同时导出 60 秒版（按 SCRIPT.md 附录 A 的裁剪方案）供社媒投放 |
| 命名 | `alttext-magic-demo-1080p-v1.mp4` |

---

## 9. 开录前 10 分钟 checklist

- [ ] `docker compose ps` 三项 healthy
- [ ] 终端 A（`npm run dev`）与终端 B（`npm run dev:worker`）都在跑
- [ ] 演示店铺已装 App，Dashboard 数据加载完成
- [ ] 待生成候选数 > 0（S3.1 弹窗不能是 0）
- [ ] 装饰图已就位（S3.4）
- [ ] 干净店铺可登录（S1，另一个浏览器 Profile 或另一台机器）
- [ ] 浏览器缩放 100%、书签栏隐藏、无多余标签页
- [ ] 勿扰模式开、OBS 光标高亮开、磁盘剩余 > 20GB
- [ ] 提词板已全屏打开在第二块屏（用 `storyboard.html` 的提词器模式）
