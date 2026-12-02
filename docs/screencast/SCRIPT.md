# Screencast 分镜脚本（英文旁白 / 商家营销向）

| 项 | 值 |
| --- | --- |
| 成片时长 | 7:02（在 3–8 分钟区间内，余量用于实际录制时的呼吸与等待） |
| 旁白语言 | 英文（App Store listing / 海外商家） |
| 字幕 | 英文硬字幕 + `captions.en.srt` 软字幕 |
| 旁白总字数 | 908 词 |
| 目标语速 | 129 wpm（专业产品演示常规区间 120–150） |
| 画面规格 | 1920×1080 / 30fps / H.264 / 立体声 48kHz |
| 演示主线 | 安装 → 扫描 → 生成 → 发布，逐段递进，每段一个明确收益 |

---

## 需你确认的假设（脚本中已标注，录前请替换）

脚本里这些内容我无法从代码推断，先按占位符写，**录前必须核对**：

1. **应用名**：已按 `shopify.app.alttext-magic.toml` 的 `name = "AltText Magic"` 统一（一个词，无空格），全片读作 `/ˈɔːlttekst ˈmædʒɪk/`。
2. **App Store 商品页 URL** 与 **演示店铺域名**：S1.1 与 S4.3 会出现。若商品页尚未上架，见 PREP.md 第 6 节的替代方案。
3. **图片数量「Twelve thousand」**：S0 的钩子数字。请按演示店铺真实量级改（Bulk 扫描的规模感是这个钩子的全部说服力，不要虚报）。
4. ~~权限范围表述~~ **已核实**：`scopes = "read_content,read_files,read_products,write_content,write_files,write_products"`——只有内容、文件、商品三组读写，**不含订单与客户**。S1.2 的「nothing about orders, nothing about customers」成立，可直接用。
5. **「每月额度 + 赠送额度」**：S5.1 依据 `server/modules/billing/credit/*`（超额包已下线，额度来源只剩套餐配额与欢迎/赠送额度）。若当前商业策略不同（如不含赠送额度），需改写该句。

---

## 时长分配

| 段 | 镜头 | 时间码 | 时长 | 承担的说服任务 |
| --- | --- | --- | --- | --- |
| 冷开场 | S0 | 00:00–00:12 | 12s | 制造损失感：图很多，alt 很少 |
| 安装 | S1.1–S1.3 | 00:12–01:22 | 70s | 零门槛：一次点击，不改主题 |
| 扫描 | S2.1–S2.4 | 01:22–03:04 | 102s | 规模可信：不超时、不断点、只读 |
| 生成 | S3.1–S3.4 | 03:04–05:08 | 124s | 质量可信：懂上下文、不编造、可审核 |
| 发布 | S4.1–S4.3 | 05:08–06:20 | 72s | 风险可控：先看影响面，写进文件本身 |
| 收尾 | S5.1–S5.2 | 06:20–07:02 | 42s | 可追溯 + 计费透明 + CTA |

---

## 分镜

### S0｜冷开场：缺口（00:00–00:12 / 12s / 26 词）

**画面**：无光标。黑底标题卡，或演示店铺首页慢速下滚（露出大量商品图），叠一行半透明计数。
**操作**：无。第一帧即画面，不做淡入黑场（App Store 预览图取首帧）。
**屏上标注**：右下角小字 `12,000 images · 412 with alt text`（数字按真实店铺改）。

> Twelve thousand product photos. A few hundred have alt text. That gap is invisible on your storefront — and it's costing you traffic every single day.

**录制备注**：这一镜决定前 3 秒的留存。不要放 logo 动画、不要放真人出镜，直接上素材。

---

### S1.1｜安装入口：App Store（00:12–00:32 / 20s / 44 词）

**画面**：浏览器，Shopify App Store 搜索结果页 → 应用详情页。
**操作**：点搜索框，输入 `alt text`；结果出现，光标移到应用卡片，点进详情页；页面停在 Install 按钮上方 1 秒。
**屏上标注**：详情页右侧画一个 120px 圆角高亮框，圈住 **Install**。

> It starts in the Shopify App Store. Search for alt text, hit install, and that's the entire setup — no theme edits, no code, no CSV exports, no developer. The app installs straight into your admin, next to the products you already manage.

**录制备注**：搜索框输入放慢到约 4 字/秒，让人看清在打什么。详情页停留时把页面滚到「截图 + 评分」区，不要滚到描述长文——营销向观众不看长文。

---

### S1.2｜授权：最小权限（00:32–00:54 / 22s / 48 词）

**画面**：OAuth 授权确认弹窗 → 批准后跳转进入嵌入式 App。
**操作**：点 **Install** → 弹窗出现（停 1.5 秒让人读）→ 点 **Install app** → 进入 App，出现 Dashboard 骨架屏。
**屏上标注**：弹窗权限列表处画细线框；出现结论字卡 `Catalog access only`。

> Approve the permissions and you land inside the app. Notice what we asked for: catalog access, so we can read your images and write alt text back to them. Nothing about orders, nothing about customers, nothing that touches your storefront theme. Least privilege, on purpose.

**录制备注**：这一镜是全片信任度的支点。弹窗**必须让观众有足够时间读完权限项**——停 1.5 秒不算慢。若实际授权项多于「目录」，按 PREP.md 第 5 节的改写方案处理。

---

### S1.3｜首次扫描说明：把边界说在前面（00:54–01:22 / 28s / 62 词）

**画面**：`/app/onboarding`「首次扫描说明」页：说明块 + 四类 Scope 勾选 + 「开始扫描」。
**操作**：页面向下慢滚，展示说明条款 → 勾选「我已阅读并确认」→ 光标扫过四个 scope 选项（不取消）→ 点 **开始扫描**。
**屏上标注**：四个 scope 依次出现小标签：`Product media` / `Collections` / `Articles` / `Files`。

> First launch is a single page. It spells out exactly what will be read and exactly what will be changed, and it asks you to confirm. Then you choose which image types to cover — product media, collection banners, article covers, files. All four by default, and you can narrow that later in settings. Confirm, and the first scan starts.

**录制备注**：勾选框和按钮之间有 `canSubmit` 联动（未勾选时按钮置灰）。剪辑时保留「置灰 → 勾选 → 变亮」这一帧，它是可信度细节。

---

### S2.1｜扫描：Bulk Operations 的规模（01:22–02:02 / 40s / 88 词）

**画面**：回到 Dashboard，右下角扫描进度浮窗（`ScanProgressFloat`）。
**操作**：浮窗内各阶段依次点亮；光标指向阶段名与计数（found / processed / remaining）。
**屏上标注**：在浮窗旁竖排三个小标签，随阶段出现：`Products` → `Collections` / `Articles` / `Files`。

> The scan runs on Shopify's Bulk Operations API, not on a scraper. That matters: a catalog this size can't time out, and it can't get rate limited halfway through. Watch the stages — products first, then collections, articles, and files. Every stage reports back live: found, processed, remaining. That's not a progress bar we invented; it's the actual job state on Shopify's side. It's the same pipeline Shopify uses for exports, so scale stops being the problem it usually is. No CSV, no zip file, no manual upload.

**录制备注**：这一段是**唯一无法靠剪辑压缩的镜头**——扫描真实耗时决定它。两种处理：一是店铺数据量适中（几千张），让扫描在 40 秒内自然推进；二是先跑一次完整扫描，实拍时用「重新扫描」并加速 2–4 倍播放，同时把旁白提到「加速播放」不涉及的位置（本镜旁白不含具体耗时，加速安全）。

---

### S2.2｜可离场：任务不依赖页面（02:02–02:22 / 20s / 44 词）

**画面**：关闭扫描浮窗 → 切到另一个浏览器标签（仓库后台或竞品页）→ 切回 → 浮窗自动恢复。
**操作**：点浮窗关闭按钮 → 切标签 → 3 秒后切回 → 点「查看进度」重开浮窗。
**屏上标注**：切回时右下角字卡 `Reattached to the same job`。

> You don't have to babysit it. Close the tab, go work on something else. The job keeps running on the server, and when you come back, the dashboard reattaches to the same scan — pick up exactly where it was. Nothing restarts, nothing is lost.

**录制备注**：这 20 秒是差异化卖点，别删。切标签的动作要干净（`Ctrl+Tab`），不要带出其他无关页面标题。

---

### S2.3｜扫描结果：四分组（02:22–02:52 / 30s / 66 词）

**画面**：扫描终态 → Dashboard 饼图（`ImageStatusPie`）四类占比 + 额度卡。
**操作**：光标按扇区顺时针划过，每划一个扇区停顿 0.5 秒；随后指向「上次数据更新」时间。
**屏上标注**：四个图例依次高亮并标字：`No alt text` / `Optimized` / `Decorative` / `Needs review`。

> Here's what came back. Your catalog, split four ways: images with no alt text, images already optimized, decorative images that should be skipped, and everything waiting for review. One ring, one honest number. This is the part of your store a search engine currently cannot read — and it's usually the majority. Click any group and you're in the queue for it.

**录制备注**：饼图是「问题可视化」的核心帧，也是 App Store 缩略图备选。录制时确保数值已稳定（扫描终态后再等 2 秒）。

---

### S2.4｜只读声明（02:52–03:04 / 12s / 24 词）

**画面**：Dashboard 上半部，镜头轻微推近到「扫描」按钮区（或保持静止）。
**操作**：静止。此处留白，让上一句结论落地。
**屏上标注**：居中细字卡 `Read-only. Nothing written yet.`

> One thing before we go further. Nothing on your store has changed. The scan is read-only, by design. No alt text is written until you say so.

**录制备注**：与 S2.3 之间不要硬切，用 0.3 秒叠化。这是全片唯一允许的转场特效，其余全部硬切。

---

### S3.1｜一键处理：预检先于计费（03:04–03:32 / 28s / 60 词）

**画面**：Dashboard → 点 **一键处理** → 预检弹窗（待生成数 / 待写回数 / 额度消耗）。
**操作**：点按钮 → 弹窗出现并停 2 秒读数字 → 光标在「预计消耗」上画圈 → 不点确认（留给 S3.2）。
**屏上标注**：弹窗内三处高亮：`To generate` / `Ready to publish` / `Credits`。

> Process Everything starts with a pre-flight, not with a charge. It tells you how many images need alt text, how many drafts are already sitting there ready to publish, and what the run will cost in credits. You see all of it before you commit — and you can back out for free. That's the whole dialog: counts, cost, confirm.

**录制备注**：注意 `handleQuickProcess` 会立即弹出准备态再拉数据。录前把候选数预热，避免弹窗出现长时间的 loading 态（那 1–2 秒在成片里像卡死）。

---

### S3.2｜生成：懂上下文，且不编造（03:32–04:20 / 48s / 100 词）

**画面**：生成中浮层：进度条 + 实时涌出的 alt 草稿（左侧图、右侧文案）。
**操作**：不操作。让草稿自然浮现 6–8 条。光标仅在第 30 秒轻移到其中一条草稿上，停留 2 秒。
**屏上标注**：随机挑 1 条草稿，在其下方加一行细字：`checked against product data`。

> Then it generates. Each image is read on its own — the product, the variant, the collection it belongs to, the copy around it — so the description matches what's actually in the photo, in your store's language and tone. Drafts stream in as they finish, so you're never staring at a spinner wondering if it's alive. And every draft is checked against your product data before it's kept: it cannot invent a material, a colour, or a claim that isn't there. If the model can't verify it, it doesn't ship.

**录制备注**：本镜旁白 100 词 / 48 秒，是全片最密的一段。录制时**先出旁白再配画面**（旁白为主导轨），画面按旁白节点对齐，不要反过来。生成速度若快于旁白，就把浮层停在完成态多停 4 秒；若慢于旁白，加速播放但保持草稿逐条出现的观感。

---

### S3.3｜候选审核：发布前的闸门（04:20–04:50 / 30s / 62 词）

**画面**：`/app/candidates`「候选列表」：Group 下拉 + Status 分页签（带计数）+ 图片卡片列表。
**操作**：切一次 status 分页签（看到计数变化）→ 展开一条候选 → 在文本框内改一个词（删了再打，让人看见可编辑）→ 勾选 2–3 条。
**屏上标注**：底部批量工具栏出现字卡 `Selected 3` → `Generate Alt Text (3)`。

> Candidates is your review queue — nothing publishes from here by accident. Filter by image group or by status, read the draft next to the actual photo, and edit anything that doesn't sound like your brand. Select the ones you're happy with, or select all of them. Full control, before anything is public. It's a five-minute pass, not a rewrite.

**录制备注**：改词那一下是本镜的信任锚点——观众要看到「我的话能覆盖 AI 的话」。编辑时不要出现错别字闪回，先删后打要干净。

---

### S3.4｜装饰性图片：不做无用功（04:50–05:08 / 18s / 36 词）

**画面**：某张纯装饰图（分隔线 / 背景纹理）的候选卡片 → 标记装饰性 → 该条从「待处理」计数中消失。
**操作**：点「标记为装饰性」→ 回到筛选栏，pending 计数 -1。
**屏上标注**：字卡 `Skipped, permanently`。

> Some images don't need alt text at all — a divider, a background texture, a purely decorative banner. Mark those decorative once, and the app stops asking. That's accessibility done properly, not blindly. Good alt text is not "more alt text".

**录制备注**：这一镜最容易被剪掉，但它是「专业度」的证据——多数竞品不会做。保留。

---

### S4.1｜发布：先看影响面（05:08–05:32 / 24s / 52 词）

**画面**：写回确认弹窗 + 影响范围摘要（`ImpactScopeSummary`）。
**操作**：点发布 → 影响面面板出现，停 2 秒 → 光标划过条目 → 点确认。
**屏上标注**：面板边缘标注 `images · collections · articles · pages`。

> Now publish. Before a single record changes, you get the blast radius: which images, which collections, which articles, how many pages will be touched. Confirm, and it writes through the Shopify API — straight into the same alt field your theme and Google already read. Not a template, not a script.

**录制备注**：影响面面板停留时间是本镜的关键（2 秒是下限）。招商/评审场景里，这一屏的说服力高于整段生成演示。

---

### S4.2｜写回：批处理 + 锁（05:32–05:58 / 26s / 56 词）

**画面**：写回进度浮层，逐条推进。
**操作**：不操作。中段故意点一次已禁用的确认按钮（展示不会重复提交），按钮无响应。
**屏上标注**：字卡 `Locked batch · no double writes`。

> The write-back runs in locked batches. A double click can't publish the same image twice, and a failed batch retries without duplicating work — so the record stays clean even when the network doesn't cooperate. Progress streams in as each image is updated, and you can keep working in admin the whole time.

**录制备注**：点禁用按钮那一下要留 1 秒静止，让观众看清「按了但没反应」是设计而非卡死。

---

### S4.3｜验证：写进了文件本身（05:58–06:20 / 22s / 48 词）

**画面**：切换到 Shopify 后台 → 对应商品 → 媒体 → 文件详情，alt 字段已填。回前台商品页，右键查看图片 `alt` 属性。
**操作**：切换标签 → 滚动到媒体区 → 点开图片详情（alt 可见）→ 切前台，`F12` 元素高亮该 `<img alt="...">`。
**屏上标注**：两处画框，分别标 `Admin` / `Storefront HTML`。

> And here's the proof — the same product, in Shopify admin, untouched by us. The alt text is saved on the file itself. Which means it follows that image everywhere it appears: the product page, the collection, the search result, Google Images. One write, every surface.

**录制备注**：全片证据链的落点。前台 `F12` 高亮那段要慢，`alt="..."` 必须清晰可读——这是商家唯一能自己复核的东西。

---

### S5.1｜可追溯 + 计费透明（06:20–06:44 / 24s / 52 词）

**画面**：`/app/history`「写回历史」（带 before/after）→ 切 Billing 额度卡。
**操作**：在历史里展开一条记录（看到改前改后）→ 切 Billing，光标指额度条。
**屏上标注**：历史条目旁标 `before → after`；额度卡标 `monthly allowance`。

> History logs every write with before and after, so nothing here is a black box. Billing stays simple: your plan carries a monthly allowance of generations, and if you run out mid-month, a top-up pack gets you through without changing plans. Credits are spent on drafts that are actually produced.

**录制备注**：Billing 段落只给 12 秒，别展开讲价格表——营销片里价格属于详情页，不属于视频。

---

### S5.2｜收尾与 CTA（06:44–07:02 / 18s / 40 词）

**画面**：回到 Dashboard 饼图（此时「无 alt」扇区已明显缩小）→ 叠 CTA 卡。
**操作**：静止。CTA 卡 0.4 秒淡入。
**屏上标注**：`Install on the Shopify App Store` + 应用名 + 一行小字域名。

> Install, scan, generate, publish. That's the whole loop — every product photo becomes something a search engine can read, and every new product can join it in one click. AltText Magic, on the Shopify App Store.

**录制备注**：首尾用同一张饼图形成闭环（开场的缺口 vs 收尾的缺口变小），这是最省力的叙事结构。若开场用了标题卡，收尾也回到标题卡版式，只改主标。

---

## 附录 A：裁剪方案

若必须压到更短（App Store 预览上限常见为 30–60 秒，站外渠道另计）：

| 目标时长 | 保留镜头 | 说明 |
| --- | --- | --- |
| 5:30 | S0, S1.1, S1.3, S2.1, S2.3, S3.1, S3.2, S3.3, S4.1, S4.2, S4.3, S5.2 | 砍 S1.2 授权细读、S2.2 离场、S2.4 只读、S3.4 装饰性、S5.1 计费 |
| 4:30 | S0, S1.1, S1.3, S2.1, S2.3, S3.1, S3.2, S3.3, S4.1, S4.3, S5.2 | 再砍 S4.2 写回进度，S4.1 缩短到 12s |
| 3:00 | S0, S1.1(10s), S1.3(12s), S2.1(20s), S2.3(15s), S3.1(12s), S3.2(25s), S4.1(10s), S4.3(15s), S5.2(12s) | 旁白需重写为短句，不能直接剪——语速会失衡 |

**不要剪**：S3.2（生成）、S4.3（后台验证）。这两镜是产品价值与可信度的双支柱。

## 附录 B：录制执行顺序（先录难镜）

1. **S4.3 与 S4.2**：需要「已发布」状态，先跑完整流程到发布完成，再回录。
2. **S3.2 / S3.3 / S3.4**：需要有候选项，录完即消耗额度，放第二。
3. **S2.x**：需要「扫描中」状态，扫一次录一次；`S2.3` 需要终态，最后录。
4. **S1.1–S1.3**：需要「未安装」状态，**换一个干净的 dev store** 录，否则 onboarding 不会出现（`needsNoticeAck` 已消费）。
5. **S0 / S5.2**：素材已在手，最后补录。

录音顺序与画面顺序解耦：**先按分镜逐条配音（每条一个文件，文件名 `s3-2.wav`），再按配音长度对齐画面。** 这比「边看边讲」稳，也便于返工单条。
