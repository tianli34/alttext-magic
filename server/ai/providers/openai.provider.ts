// server/ai/providers/openai.provider.ts
// OpenAI 兼容 Provider — 适配 OpenAI / Azure OpenAI / 任何 OpenAI Chat Completions 兼容端点

import type { AIProvider, GenerateAltRequest, GenerateAltResult, ModelCallRecord } from "../ai.types.js";
import { AIGenerationError } from "../ai.types.js";
import { createLogger } from "../../utils/logger.js";
import { buildPrompt } from "../prompt-engine.server.js";

const log = createLogger({ module: "openai-provider" });

function localTimestamp(date: Date): string {
  const Y = date.getFullYear();
  const M = String(date.getMonth() + 1).padStart(2, "0");
  const D = String(date.getDate()).padStart(2, "0");
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  const s = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${Y}-${M}-${D} ${h}:${m}:${s}.${ms}`;
}

export interface OpenAIProviderConfig {
  providerName: string;
  model: string;
  apiKey: string;
  endpoint?: string;
  timeoutMs: number;
  label: string;
  /** 是否关闭模型推理；对 OpenRouter / Arena 网关生效，默认 true */
  disableReasoning?: boolean;
}

/** 判定端点是否为 OpenRouter 网关（reasoning 是网关扩展字段，原生端点不认识） */
function isOpenRouterEndpoint(endpoint: string): boolean {
  try {
    const { hostname } = new URL(endpoint);
    return hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

/** 判定端点是否为 Arena 网关（关闭推理的参数形态与 OpenRouter 不同） */
function isArenaEndpoint(endpoint: string): boolean {
  try {
    const { hostname } = new URL(endpoint);
    return hostname === "arena.ai" || hostname.endsWith(".arena.ai");
  } catch {
    return false;
  }
}

interface OpenAIChatResponse {
  choices: Array<{
    finish_reason?: string | null;
    message: {
      content: string | null;
    };
  }>;
}

function classifyNetworkError(err: unknown): "SERVER" | "NON_SERVER" {
  if (err instanceof TypeError) return "NON_SERVER";
  if (err instanceof DOMException && err.name === "TimeoutError") return "SERVER";
  if (err instanceof Error && err.name === "AbortError") return "NON_SERVER";
  return "NON_SERVER";
}

function classifyHttpError(_status: number): "SERVER" | "NON_SERVER" {
  return "SERVER";
}

export class OpenAICompatibleProvider implements AIProvider {
  private readonly config: Required<OpenAIProviderConfig>;

  constructor(config: OpenAIProviderConfig) {
    this.config = {
      ...config,
      endpoint: config.endpoint ?? "https://api.openai.com",
      disableReasoning: config.disableReasoning ?? true,
    };
  }

  get modelName(): string {
    return `${this.config.providerName}/${this.config.model}`;
  }

  /** 模型层级标签，如 PRIMARY / 2nd / 3rd / 4th */
  private get tierLabel(): string {
    return this.config.label === "primary" ? "PRIMARY" : this.config.label;
  }

  async generateAlt(req: GenerateAltRequest): Promise<GenerateAltResult> {
    const { model, apiKey, endpoint, timeoutMs, providerName } = this.config;

    const { systemPrompt, userPrompt } = buildPrompt(
      req.imageUrl,
      req.contextSnapshot,
      req.contextMode,
      req.locale,
    );
    const url = `${endpoint}/v1/chat/completions`;

    // 关闭推理：不同网关参数形态不同（原生 OpenAI / Azure 端点不认识，传入会 400）：
    // - OpenRouter：reasoning.enabled=false（不可用 exclude:true，那只是隐藏内容，token 照占）；
    // - Arena：reasoning.effort="none"。实测 enabled:false / thinking.type=disabled
    //   / enable_thinking:false 在 Arena 的 chat/completions 上均无效，推理 token 照常消耗。
    const reasoningParam = !this.config.disableReasoning
      ? undefined
      : isOpenRouterEndpoint(endpoint)
        ? { reasoning: { enabled: false } }
        : isArenaEndpoint(endpoint)
          ? { reasoning: { effort: "none" } }
          : undefined;

    const body = JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: req.imageUrl, detail: "low" },
            },
            {
              type: "text",
              text: userPrompt,
            },
          ],
        },
      ],
      // max_tokens 需容纳模型隐藏推理 token（实测 Arena 的 claude-haiku-5-5
      // 每次生成会先消耗 200~300 reasoning token，300 上限会把正文截成半句）；
      // 不传 temperature：gpt-6-luna 对 temperature 返回 400 unsupported_parameter。
      max_tokens: 1024,
      ...(reasoningParam ?? {}),
    });

    const start = Date.now();
    const startStr = localTimestamp(new Date(start));
    const modelName = `${providerName}/${model}`;
    log.info({ event: "provider.call.start", modelName, startTime: startStr, reasoning: reasoningParam ? "disabled" : "default" }, `[${this.tierLabel}] AI 模型调用开始`);

    let raceSettled = false;

    try {
      // 全部操作（fetch + 响应校验 + response.json()）包裹在 Promise.race 超时中
      // AbortController 仅作最佳努力取消，setTimeout 的 reject 确保超时必定生效
      const result = await Promise.race<GenerateAltResult>([
        (async (): Promise<GenerateAltResult> => {
          let response: Response;

          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            try {
              response = await fetch(url, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${apiKey}`,
                },
                body,
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timeoutId);
            }
          } catch (err) {
            if (raceSettled) return undefined as unknown as GenerateAltResult;
            const now = Date.now();
            const durationMs = now - start;
            const endStr = localTimestamp(new Date(now));
            log.warn({ event: "provider.call.failed", modelName, startTime: startStr, endTime: endStr, durationMs, err: String(err) }, `[${this.tierLabel}] AI 模型调用失败（网络层）`);
            const failureOrigin = classifyNetworkError(err);
            const record: ModelCallRecord = {
              modelName,
              durationMs,
              status: "FAILED",
              failureOrigin,
              errorMessage: String(err),
            };
            throw new AIGenerationError(
              `[${providerName}] 请求失败: ${err instanceof Error ? err.message : String(err)}`,
              err,
              [record],
            );
          }

          if (!response.ok) {
            if (raceSettled) return undefined as unknown as GenerateAltResult;
            const now = Date.now();
            const durationMs = now - start;
            const endStr = localTimestamp(new Date(now));
            log.warn({ event: "provider.call.failed", modelName, startTime: startStr, endTime: endStr, durationMs, statusCode: response.status }, `[${this.tierLabel}] AI 模型调用失败（HTTP 错误）`);
            const failureOrigin = classifyHttpError(response.status);
            let errorText = "";
            try {
              errorText = await response.text();
            } catch { /* ignore */ }
            const record: ModelCallRecord = {
              modelName,
              durationMs,
              status: "FAILED",
              failureOrigin,
              errorMessage: `HTTP ${response.status}${errorText ? ` — ${errorText}` : ""}`,
            };
            throw new AIGenerationError(
              `[${providerName}] HTTP ${response.status}${errorText ? ` — ${errorText}` : ""}`,
              undefined,
              [record],
            );
          }

          let data: OpenAIChatResponse;
          try {
            data = (await response.json()) as OpenAIChatResponse;
          } catch (err) {
            if (raceSettled) return undefined as unknown as GenerateAltResult;
            const now = Date.now();
            const durationMs = now - start;
            const endStr = localTimestamp(new Date(now));
            log.warn({ event: "provider.call.failed", modelName, startTime: startStr, endTime: endStr, durationMs, reason: "json_parse_error" }, `[${this.tierLabel}] AI 模型调用失败（JSON 解析失败）`);
            const record: ModelCallRecord = {
              modelName,
              durationMs,
              status: "FAILED",
              failureOrigin: "SERVER",
              errorMessage: "响应格式异常（无法解析 JSON）",
            };
            throw new AIGenerationError(
              `[${providerName}] 响应格式异常（无法解析 JSON）`,
              err,
              [record],
            );
          }

          // finish_reason=length 表示输出撞上 max_tokens 被硬截断，正文往往是半句
          // （如 "Pink ribbed knit underwear with"）。必须判失败交给降级链重试，
          // 不能当成功写入，否则半句话会被直接发布到 Shopify。
          const finishReason = data.choices?.[0]?.finish_reason;
          if (finishReason === "length") {
            if (raceSettled) return undefined as unknown as GenerateAltResult;
            const now = Date.now();
            const durationMs = now - start;
            const endStr = localTimestamp(new Date(now));
            log.warn({ event: "provider.call.failed", modelName, startTime: startStr, endTime: endStr, durationMs, reason: "truncated_by_max_tokens" }, `[${this.tierLabel}] AI 模型调用失败（输出被 max_tokens 截断）`);
            const record: ModelCallRecord = {
              modelName,
              durationMs,
              status: "FAILED",
              failureOrigin: "SERVER",
              errorMessage: "输出被 max_tokens 截断（finish_reason=length）",
            };
            throw new AIGenerationError(
              `[${providerName}] 输出被 max_tokens 截断`,
              undefined,
              [record],
            );
          }

          const content = data.choices?.[0]?.message?.content;
          if (!content || typeof content !== "string" || content.trim() === "") {
            if (raceSettled) return undefined as unknown as GenerateAltResult;
            const now = Date.now();
            const durationMs = now - start;
            const endStr = localTimestamp(new Date(now));
            log.warn({ event: "provider.call.failed", modelName, startTime: startStr, endTime: endStr, durationMs, reason: "empty_content" }, `[${this.tierLabel}] AI 模型调用失败（content 为空）`);
            const record: ModelCallRecord = {
              modelName,
              durationMs,
              status: "FAILED",
              failureOrigin: "SERVER",
              errorMessage: "响应格式异常（content 为空）",
            };
            throw new AIGenerationError(
              `[${providerName}] 响应格式异常（content 为空）`,
              undefined,
              [record],
            );
          }

          if (raceSettled) return undefined as unknown as GenerateAltResult;

          const now = Date.now();
          const durationMs = now - start;
          const endStr = localTimestamp(new Date(now));
          log.info({ event: "provider.call.success", modelName, startTime: startStr, endTime: endStr, durationMs }, `[${this.tierLabel}] AI 模型调用成功`);

          return {
            altText: content.trim(),
            modelUsed: modelName,
            modelCalls: [
              { modelName, durationMs, status: "SUCCESS" },
            ],
          } satisfies GenerateAltResult;
        })(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => {
              raceSettled = true;
              reject(new AIGenerationError(`[${providerName}] 请求超时（${timeoutMs}ms）`));
            },
            timeoutMs,
          ),
        ),
      ]);

      return result;
    } catch (err) {
      // 内部各分支已记录日志，此处仅确保 AIGenerationError 向上传递
      if (err instanceof AIGenerationError) throw err;
      throw new AIGenerationError(
        `[${providerName}] 请求超时（${timeoutMs}ms）`,
        err,
      );
    }
  }
}


