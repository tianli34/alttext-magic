# 生产环境 AI 模型选型（OpenRouter）

> 选型日期：2026-12-03
> 数据来源：OpenRouter 官方目录 API（`/api/v1/models`、`/api/v1/models/{author}/{slug}/endpoints`）当场抓取
> 依据代码：`server/ai/*`、`server/config/env.ts`、`worker/processors/generate-alt.processor.ts`、`server/config/plans.ts`

---

## 一、结论

| 层级 | 模型 | OpenRouter model id | 价格（输入/输出，每 1M tokens） | 理由 |
|---|---|---|---|---|
| **主模型** | Claude Haiku 5.5 | `anthropic/claude-haiku-5.5` | $0.10 / $0.50 | 便宜的旗舰同级视觉理解；**5 家供应商冗余**（Anthropic / Bedrock / Azure / Vertex / Claude-on-AWS，近 1 日可用率均 100%）；reasoning **非强制**，可关；走 GA 标准档而非 flex 抢占档 |
| 第 2 候补 | GPT-6 Luna | `openai/gpt-6-luna` | $0.10 / $0.50 | 与主模型同价，但来自**另一家厂商**，隔离单一厂商事故；5 个端点、ZDR 可用 |
| 第 3 候补 | Qwen3.8 Flash | `qwen/qwen3.8-flash` | $0.15 / $0.47 | 第三家厂商（阿里），且**跨境**，规避同区域集体故障；支持 `reasoning.max_tokens`（thinking_budget） |
| 第 4 候补（可选） | Gemini 3.8 Flash | `google/gemini-3.8-flash` | $0.75 / $3.75 | 视觉基准与多语（含中文）更稳的兜底；**代价**：reasoning 强制，必须按第六节改 `max_tokens` |

**一句话**：主用 `anthropic/claude-haiku-5.5`，按「换厂商 + 换基础设施」组织 3 级降级链，每张图的 AI 成本约 **$0.00006**（约为 STARTER 单笔额度收入的 0.2%），比默认的 `gpt-4o` 便宜约两个数量级，且图像理解质量足够满足本应用的场景（商品图 → ≤125 字符描述性 alt text）。

---

## 二、本应用对模型的硬约束（来自代码，不是猜测）

| 约束 | 出处 |
|---|---|
| 走 **OpenAI Chat Completions** 协议：`POST ${endpoint}/v1/chat/completions`，只读 `choices[0].message.content` | `server/ai/providers/openai.provider.ts` |
| 请求图片用 `image_url: { url, detail: "low" }`（低分辨率图块） | 同上 |
| 输出 **`max_tokens: 300`、`temperature: 0.3`** | 同上 |
| 单次调用超时 `30_000 * 3 = 90s`；最多 **8 级**降级链，按 `API_KEY` 非空自动构建 | `server/ai/ai-gateway.ts` |
| `AI_PRIMARY_PROVIDER` 只对 `"google"` 特判（走 Gemini SDK）；**其它任意字符串都走 OpenAI 兼容分支** | `server/ai/ai-gateway.ts` |
| 中文字店（`CHINESE_SHOP_ID`）走 `locale: "zh-CN"`，prompt 要求 ≤40 汉字 | `worker/processors/generate-alt.processor.ts`、`server/ai/prompt-engine.server.ts` |
| 输出还有一层 `cleanAltText()` 清洗，模型输出格式异常会被判失败 | 同上 |
| 额度：1 张图 = 1 credit，五档 $4.99/150 … $24.99/2000 | `server/config/plans.ts` |
| `@openrouter/sdk` 已在 `package.json` 依赖中，但**代码尚未使用** → 接 OpenRouter 无需新增依赖 | `package.json` |

**由此推出的选型偏好**：视觉理解（识别主体/颜色/材质/文字）+ 强指令跟随（不许加引号/前缀、不许堆关键词）+ 低延迟低成本 + 高可用，**不需要**强推理、不需要工具调用、不需要长上下文。

---

## 三、候选对比（2026-12-03 OpenRouter 实测数据）

| 模型 | 输入/输出 $/M | 端点冗余 | 近 1 日可用率（最差端点） | reasoning | 视觉相关基准 | ZDR |
|---|---|---|---|---|---|---|
| `anthropic/claude-haiku-5.5` | 0.10 / 0.50 | 5 | 100% | 可选（含 `none`） | AA 智能 37、决策 76 | ✓ |
| `openai/gpt-6-luna` | 0.10 / 0.50（flex 0.05/0.25） | 5 | 99.7% | 可选（含 `none`） | AA 智能 28、决策 76 | ✓ |
| `qwen/qwen3.8-flash` | 0.15 / 0.47 | 3 | 89.6%（Featherless）；阿里端点 100% | 可选 + 支持 `max_tokens` 预算 | AA 智能 28 | ✓ |
| `google/gemini-3.8-flash` | 0.75 / 3.75 | 6 | 60.9%（Vertex flex 档） | **强制** | AA 智能 31 | ✓ |
| `openai/gpt-6.1-sol` | 1.00 / 5.00 | 6 | 98.7% | **强制** | AA 智能 55 | ✓ |
| `qwen/qwen4-max` | 1.425 / 4.275 | 2 | — | 可选 | AA 智能 43 | — |
| `anthropic/claude-sonnet-5.5` | 2.00 / 10.00 | 5 | — | **强制** | AA 智能 55 | ✓ |
| `google/gemini-4-neon` | 3.00 / 15.00 | 5 | 98.3% | **强制** | AA 智能 62 | — |
| `mistralai/mistral-large-4-0` | 0.70 / 2.10 | — | — | 可选 | AA 智能 26 | — |

> 「智能指数」是编码/推理向的综合分，**不代表**商品图描述能力；只用来排除「明显太弱」的选项，不作为排序依据。商品图 alt text 属于「看图说话 + 强指令跟随」，中端视觉模型早已饱和。

---

## 四、为什么**不**选更贵的旗舰

1. **任务不需要**：一句话图片描述 + 125 字符上限，旗舰模型的增益主要体现在多步推理/长文档/代码。为本任务付 10–25 倍的价，是纯浪费。
2. **`max_tokens: 300` 与强制 reasoning 冲突**：Gemini 3.8 Flash / GPT-6.1 Sol / Sonnet 5.5 / Gemini 4 Neon 均标 `reasoning.mandatory = true`。OpenRouter 文档明确写明：reasoning token 计入 `max_tokens` 预算，300 的上限可能被思考耗尽 → 返回 `finish_reason: "length"` 且 `content` 为空，而 reasoning token **照常计费**。本代码恰好把「content 为空」判为失败并降级 —— 结果是**花了钱还拿不到结果**。
3. **成本结构**：本应用客单价极低（最低档 1 credit ≈ $0.033）。旗舰模型 $0.0012–$0.0018/张，会吃掉 STARTER 单额度的 3.7%–5.5%，且几乎无收益。

---

## 五、单位经济性（按 `detail: "low"` 实测口径估算）

口径：输入 ≈ 350 文本 token + ≈85 图片 token = **435**；输出 ≈ **35** token（≈13 词）。

| 模型 | 单张成本 | 每 $1 可生成 | 占 STARTER 单额度收入 | STARTER 150 张/月的 AI 成本 |
|---|---|---|---|---|
| `anthropic/claude-haiku-5.5` | **$0.000061** | 16,393 张 | 0.18% | $0.009 |
| `openai/gpt-6-luna` | **$0.000061** | 16,393 张 | 0.18% | $0.009 |
| `qwen/qwen3.8-flash` | $0.000082 | 12,240 张 | 0.25% | $0.012 |
| `google/gemini-3.8-flash` | $0.000458 | 2,186 张 | 1.4% | $0.069 |
| `openai/gpt-6.1-sol` | $0.000610 | 1,639 张 | 1.8% | $0.091 |
| `anthropic/claude-sonnet-5.5` | $0.001220 | 820 张 | 3.7% | $0.183 |

结论：**Haiku 5.5 的成本在毛利上可以视为噪声**。省这点钱不值得牺牲可用性和画质一致性；真正要管的是*失败重试*和*降级链过长导致的延迟*（见第七节）。

---

## 六、推荐的 `.env` 配置

`server/ai/providers/openai.provider.ts` 会自行拼 `/v1/chat/completions`，因此 **`ENDPOINT` 必须写到 `/api` 为止，不能带 `/v1`**。

```dotenv
AI_PROVIDER=real

# ── 主模型：Claude Haiku 5.5 ──────────────────────────────
AI_PRIMARY_PROVIDER=openrouter
AI_PRIMARY_MODEL=anthropic/claude-haiku-5.5
AI_PRIMARY_API_KEY=sk-or-v1-xxxxxxxx
AI_PRIMARY_ENDPOINT=https://openrouter.ai/api

# ── 第 2 候补：GPT-6 Luna（换厂商）────────────────────────
AI_2nd_PROVIDER=openrouter
AI_2nd_MODEL=openai/gpt-6-luna
AI_2nd_API_KEY=sk-or-v1-xxxxxxxx
AI_2nd_ENDPOINT=https://openrouter.ai/api

# ── 第 3 候补：Qwen3.8 Flash（换厂商 + 换区域）────────────
AI_3rd_PROVIDER=openrouter
AI_3rd_MODEL=qwen/qwen3.8-flash
AI_3rd_API_KEY=sk-or-v1-xxxxxxxx
AI_3rd_ENDPOINT=https://openrouter.ai/api

# 4th–8th 留空（API_KEY 为空则该级不参与降级链）
```

说明：
- `AI_*_PROVIDER=openrouter` 是**任意非 `google` 字符串**即可（它只用于日志与 `modelUsed` 前缀，会写成 `openrouter/anthropic/claude-haiku-5.5`）。
- 同一个 OpenRouter key 可复用于 3 个级别；分开放便于将来按级别限流/换 key。
- **不要**把 `AI_*_PROVIDER` 写成 `google`：那会走 `GeminiProvider`（直连 Google SDK），而不是 OpenRouter。

---

## 七、上生产前必须处理的两件事

### 1）`max_tokens: 300` 对强制 reasoning 模型是坑（P0）

- 只要降级链里出现 `reasoning.mandatory = true` 的模型（Gemini 3.8 Flash、GPT-6.1 Sol、Sonnet 5.5、Gemini 4 Neon），就可能出现「思考吃掉 300 token → `content` 为空 → 白付钱 + 判失败」。
- 建议在 `openai.provider.ts` 的请求体中补：

```ts
max_tokens: 800,                                  // 给 reasoning 留余量，Alt Text 本身只需 ~35
reasoning: { effort: "none", exclude: true },     // 对支持的模型直接关掉思考，省钱省延迟
```

  `reasoning.effort: "none"` 对 `mandatory: true` 的模型会被拒（OpenRouter 文档：不要发 `none`），因此更稳妥的做法是**按模型白名单下发** `reasoning` 字段，或直接把强制 reasoning 的模型排除出降级链（即只保留前 3 个候选）。当前代码里 `OpenAIChatResponse` 只读 `message.content`，未读 `reasoning` 字段，这也意味着思考内容不会污染输出——这点是安全的。

### 2）降级链控制在 3–4 级（P1）

- `TIMEOUT_MS = 90s`，8 级全挂最坏 = **12 分钟/张**。批量 500 张时会顶到 worker 并发与队列超时。
- 3 级链最坏 4.5 分钟，配合 `GENERATE_ALT_CONCURRENCY=5` 仍是可接受的尾部。
- 若一定要更长链，应把第 4 级起的 `AI_*_MODEL` 设为强制 reasoning 之外的模型，或降低 `TIMEOUT_MS`。

---

## 八、可选强化（按价值排序）

1. **图省事省钱**：在请求体加 `provider: { sort: "price", data_collection: "deny" }`。`data_collection: "deny"` 让 Shopify 商家的商品图不落到会留存数据的供应商上——这对 Shopify App 审核与隐私政策（仓库已有公开页 `/privacy`）是加分项。
2. **锁定供应商**：加 `provider: { only: ["anthropic", "amazon-bedrock", "azure", "google"] }`，避免 OpenRouter 默认路由在供应商之间漂移造成 alt text 风格抖动（同一商品的同批图片风格不一致，商家会立刻察觉）。
3. **零数据留存**：`provider: { zdr: true }`。已确认 Haiku 5.5 / GPT-6 Luna / Qwen3.8 Flash / Gemini 3.8 Flash 均有 ZDR 端点。
4. **缓存**：prompt 前缀（system prompt）固定，OpenRouter 支持 `input_cache_read`（Haiku 5.5 缓存价 $0.01/M，为原价 1/10）。本应用 system prompt 短，收益有限，**优先级最低**。
5. **成本可观测**：`AiModelCall` 目前只记 `modelName / durationMs / status`。建议加 `promptTokens / completionTokens / costUsd`（OpenRouter 响应的 `usage` 字段直接给），否则第四节这类账只能靠估算。
6. **应用归属**：请求头加 `HTTP-Referer`、`X-Title`，便于在 OpenRouter 后台按应用看用量与费用。

---

## 九、验证建议（我没有 OpenRouter API key，未做真实调用）

本文所有模型属性、价格、可用率均为目录 API 实测值；但**画质**需要在真实商品图上验证。建议：

1. 用 `fixtures/` 里现有商品图，对主模型与第 2、3 候补各跑 30–50 张，人工盲评（是否含主体 + 颜色 + 材质、是否守 125 字符、是否出现 "image of"）。
2. 重点覆盖三类难例：纯白底商品图、带文字/logo 的图、Flat-lay 组合图。
3. 中文店（`CHINESE_SHOP_ID`）单独跑，检查是否守住 40 汉字上限（`cleanAltText()` 会兜底，但被清洗掉的比例能反映模型质量）。
4. 观察 `AiModelCall` 的失败率与 `modelUsed` 分布——若主模型占比 < 95%，说明降级频繁，需回看具体错误。
