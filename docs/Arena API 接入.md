# Arena API 接入

Arena 的 API 是 OpenAI 兼容网关（同时兼容 Anthropic 格式），本项目的 `OpenAICompatibleProvider` 直接复用，不需要额外 SDK。

## 配置

在 env 文件中：

```bash
AI_PROVIDER=real
AI_PRIMARY_PROVIDER=arena
AI_PRIMARY_MODEL=gpt-6-luna
AI_2nd_PROVIDER=arena
AI_2nd_MODEL=claude-haiku-5-5
ARENA_API_KEY=<platform.arena.ai/dashboard/keys 生成的 Key>

# 可选：档位没单独配置模型时，Arena 档位统一使用这个模型
ARENA_MODEL=arena-auto
# 可选，下面是默认值
ARENA_ENDPOINT=https://api.arena.ai
```

要点：

- 把某一档的 `AI_<n>_PROVIDER` 设为 `arena` 即走 Arena；该档的 `AI_<n>_API_KEY` 可以留空，
  `ai-gateway` 会回退到 `ARENA_API_KEY`，避免同一把 Key 重复维护。
- `AI_<n>_MODEL` 按档位生效：上面例子里主模型是 `gpt-6-luna`、副模型是
  `claude-haiku-5-5`。某档没写 `AI_<n>_MODEL` 时，才使用 `ARENA_MODEL`。
- `ARENA_ENDPOINT` **不带 `/v1`**：`OpenAICompatibleProvider` 会自行拼接 `/v1/chat/completions`。
  填成 `https://api.arena.ai/v1` 会得到 `/v1/v1/...`。Arena 档位不使用 `AI_<n>_ENDPOINT`。
- `ARENA_MODEL` 默认 `arena-auto`（Arena 自动路由）。需要指定具体模型时，改成
  `GET https://api.arena.ai/v1/models` 返回的模型 ID。
- Arena 不会在请求失败时自动切换模型；本项目的 `FallbackProvider` 仍会在该档失败后
  尝试下一档（如 `AI_2nd_*`），这是应用层的降级，不是 Arena 自身的能力。

## 验证

```bash
curl https://api.arena.ai/v1/models -H "Authorization: Bearer $ARENA_API_KEY"
npx tsx tests/arena.provider.test.ts
```

第二条命令用 mock fetch 断言请求 URL、鉴权头与模型名，不消耗额度。

## 注意

- Arena 文档未说明 `image_url`（视觉输入）的支持范围；Alt Text 任务需要看图，若所选模型
  不支持图片输入，请求会返回 400。先用 `/v1/models` 确认模型能力；必要时改用支持视觉的
  OpenAI 兼容端点。
- `arena-auto` 按 Arena 文档是为编码类工具调优的，非编码场景可能给出意外结果；本项目
  保留它作为默认值以便零配置接入，按需用 `ARENA_MODEL` 指定具体模型。
- 账单按 workspace 余额扣费；429 响应带 `Retry-After`。当前 Provider 没有额外重试，
  失败会记入 `modelCalls` 并由 `FallbackProvider` 切换下一档。
- 关闭推理：Arena 的 `chat/completions` 只认 `reasoning: { effort: "none" }`
  （`AI_DISABLE_REASONING` 默认开启时 `OpenAICompatibleProvider` 会自动带上）。
  实测 `reasoning: { enabled: false }`、`thinking: { type: "disabled" }`、
  `enable_thinking: false` 在 Arena 上均无效，`claude-haiku-5-5` 仍会消耗
  200~300 reasoning token；关闭后同请求 completion_tokens 降到 ~50 且不再出现
  `reasoning_details`。`max_tokens` 保持 1024 作为兜底，并拒绝接收
  `finish_reason = "length"` 的截断输出。
