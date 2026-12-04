import { z } from "zod";
import dotenv from "dotenv";

// 在最早期加载 .env
dotenv.config();

// 读取 TZ 并立即设置 Node.js 运行时时区
// 必须在任何 Date 操作之前生效
const rawTz = process.env.TZ || "UTC";
process.env.TZ = rawTz;

/**
 * 日志级别枚举 —— 与 pino 保持一致
 */
const LogLevel = z.enum([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
]);

/**
 * 服务端环境变量 Schema
 * ─────────────────────
 * 每个字段都附带：类型校验 + 格式校验 + 语义化错误消息
 */
const envSchema = z.object({
  // ── Shopify ──────────────────────────────────────────────
  SHOPIFY_API_KEY: z
    .string({
      message: "SHOPIFY_API_KEY is required",
    })
    .min(1, "SHOPIFY_API_KEY must not be empty")
    .regex(/^[a-f0-9]{32}$/, "SHOPIFY_API_KEY must be a 32-char hex string"),

  SHOPIFY_API_SECRET: z
    .string({
      message: "SHOPIFY_API_SECRET is required",
    })
    .min(1, "SHOPIFY_API_SECRET must not be empty"),

  SHOPIFY_APP_URL: z
    .string({
      message: "SHOPIFY_APP_URL is required",
    })
    .url("SHOPIFY_APP_URL must be a valid URL")
    .refine(
      (url) => url.startsWith("https://"),
      "SHOPIFY_APP_URL must use HTTPS"
    ),

  // ── Database ─────────────────────────────────────────────
  DATABASE_URL: z
    .string({
      message: "DATABASE_URL is required",
    })
    .min(1, "DATABASE_URL must not be empty")
    .refine(
      (url) =>
        url.startsWith("postgresql://") || url.startsWith("postgres://"),
      "DATABASE_URL must be a valid PostgreSQL connection string"
    ),

  // ── Redis ────────────────────────────────────────────────
  REDIS_URL: z
    .string({
      message: "REDIS_URL is required",
    })
    .min(1, "REDIS_URL must not be empty"),

  // ── Security ─────────────────────────────────────────────
  TOKEN_ENCRYPTION_KEY: z
    .string({
      message: "TOKEN_ENCRYPTION_KEY is required",
    })
    .min(32, "TOKEN_ENCRYPTION_KEY must be at least 32 characters")
    .regex(
      /^[a-f0-9]+$/i,
      "TOKEN_ENCRYPTION_KEY must be a hex-encoded string"
    ),

  // ── Logging ──────────────────────────────────────────────
  LOG_LEVEL: LogLevel.default("info"),
  LOG_FORMAT: z.enum(["json", "pretty"]).default("pretty"),

  // ── Billing Adapter ─────────────────────────────────────
  // 生产环境防呆：fake 适配器不会真实扣款，误用于生产会导致收入损失，
  // 因此在 env 校验阶段直接拒绝（含仅设置默认值未显式配置的情况）。
  BILLING_ADAPTER: z
    .enum(["shopify", "fake"])
    .default("fake")
    .superRefine((value, ctx) => {
      if (process.env.NODE_ENV === "production" && value === "fake") {
        ctx.addIssue({
          code: "custom",
          message:
            "BILLING_ADAPTER=fake is not allowed in production — set BILLING_ADAPTER=shopify to enable real Shopify billing",
        });
      }
    }),

  // ── Shopify Partner API（托管定价）─────────────────────────
  // 托管定价下订阅状态只能通过 Partner API 的 activeSubscription 查询，
  // 因此这组配置是真实计费适配器的前置条件；fake 适配器下可不填。
  /** Partner 组织 ID（Partner Dashboard URL 中的数字） */
  SHOPIFY_PARTNER_ID: z
    .string()
    .regex(/^\d+$/, "SHOPIFY_PARTNER_ID must be the numeric Partner organization ID")
    .optional(),
  /** Partner API client 的长期访问令牌（需 Manage apps 权限） */
  SHOPIFY_PARTNER_API_TOKEN: z.string().min(1).optional(),
  /** 应用 GID，形如 gid://shopify/App/1234 */
  SHOPIFY_APP_GID: z
    .string()
    .regex(
      /^gid:\/\/shopify\/App\/\d+$/,
      "SHOPIFY_APP_GID must look like gid://shopify/App/1234"
    )
    .optional(),
  /** 应用 handle，用于拼接 Shopify 托管的方案选择页 URL */
  SHOPIFY_APP_HANDLE: z.string().min(1).optional(),

  // ── AI Provider ─────────────────────────────────────────
  // fake: 本地/测试用 FakeAIProvider；real: 使用真实主/副模型
  AI_PROVIDER: z.enum(["fake", "real"]).default("fake"),

  // 关闭模型推理（thinking）—— 仅注入 OpenRouter 端点，其他端点自动忽略该配置
  // 理由：Alt Text 属短文本任务，推理 token 只会挤占 max_tokens 配额并抬高首字延迟。
  // 默认 true（不填即关闭）；显式设为 false / 0 可重新开启。
  AI_DISABLE_REASONING: z
    .string()
    .optional()
    .transform((value) => value !== "false" && value !== "0"),

  // 主模型配置
  AI_PRIMARY_PROVIDER: z.string().min(1).default("openai"),
  AI_PRIMARY_MODEL: z.string().min(1).default("gpt-4o"),
  AI_PRIMARY_API_KEY: z.string().default(""),
  AI_PRIMARY_ENDPOINT: z.string().url().optional(),

  // 副模型配置（fallback）
  AI_2nd_PROVIDER: z.string().min(1).default("openai"),
  AI_2nd_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_2nd_API_KEY: z.string().default(""),
  AI_2nd_ENDPOINT: z.string().url().optional(),

  // 第 3 候补模型
  AI_3rd_PROVIDER: z.string().min(1).default("openai"),
  AI_3rd_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_3rd_API_KEY: z.string().default(""),
  AI_3rd_ENDPOINT: z.string().url().optional(),

  // 第 4 候补模型
  AI_4th_PROVIDER: z.string().min(1).default("openai"),
  AI_4th_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_4th_API_KEY: z.string().default(""),
  AI_4th_ENDPOINT: z.string().url().optional(),

  // 第 5 候补模型
  AI_5th_PROVIDER: z.string().min(1).default("openai"),
  AI_5th_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_5th_API_KEY: z.string().default(""),
  AI_5th_ENDPOINT: z.string().url().optional(),

  // 第 6 候补模型
  AI_6th_PROVIDER: z.string().min(1).default("openai"),
  AI_6th_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_6th_API_KEY: z.string().default(""),
  AI_6th_ENDPOINT: z.string().url().optional(),

  // 第 7 候补模型
  AI_7th_PROVIDER: z.string().min(1).default("openai"),
  AI_7th_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_7th_API_KEY: z.string().default(""),
  AI_7th_ENDPOINT: z.string().url().optional(),

  // 第 8 候补模型
  AI_8th_PROVIDER: z.string().min(1).default("openai"),
  AI_8th_MODEL: z.string().min(1).default("gpt-4o-mini"),
  AI_8th_API_KEY: z.string().default(""),
  AI_8th_ENDPOINT: z.string().url().optional(),

  // ── Timezone ───────────────────────────────────────────
  // Node.js 运行时时区，影响 Date 序列化与 pino 日志时间戳。服务端应使用 UTC。
  TZ: z.string().default("UTC"),

  // ── Generation Worker ───────────────────────────────────
  GENERATE_ALT_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .max(50)
    .default(5),

  // ── 写回 Worker ─────────────────────────────────────────
  WRITEBACK_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .max(5)
    .default(3),

  // ── 写回真值复核调试（仅调试用途，生产环境保持关闭）─────
  // 开启后：写回 Worker 每次真值复核完成后向 Redis Pub/Sub 发布复核结果，
  // 前端在写回进度期间以弹窗实时展示，用于人工对照 Shopify 后台确认真值复核是否正确。
  WRITEBACK_TRUTH_DEBUG: z
    .string()
    .optional()
    .transform((value) => value === "true" || value === "1"),

  // ── Settings / Help Links ──────────────────────────────
  SETTINGS_HELP_FAQ_URL: z.string().url().optional(),
  SETTINGS_HELP_CONTACT_URL: z.string().url().optional(),
  SETTINGS_HELP_DOCS_URL: z.string().url().optional(),

  // ── Navigation Help Links ─────────────────────────────
  HELP_FAQ_URL: z.string().url().optional(),
  SUPPORT_EMAIL: z.string().email().optional(),
  DOCS_URL: z.string().url().optional(),
}).superRefine((value, ctx) => {
  // 托管定价下没有 Billing API 的等价创建接口：
  // 真实计费适配器完全依赖 Partner API 查询订阅，缺配置会静默退化为「永远 FREE」，
  // 因此在启动阶段直接拒绝，而不是等到线上计费出错。
  if (value.BILLING_ADAPTER !== "shopify") return;

  const required = [
    ["SHOPIFY_PARTNER_ID", value.SHOPIFY_PARTNER_ID],
    ["SHOPIFY_PARTNER_API_TOKEN", value.SHOPIFY_PARTNER_API_TOKEN],
    ["SHOPIFY_APP_GID", value.SHOPIFY_APP_GID],
    ["SHOPIFY_APP_HANDLE", value.SHOPIFY_APP_HANDLE],
  ] as const;

  for (const [name, current] of required) {
    if (!current) {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `${name} is required when BILLING_ADAPTER=shopify (Shopify App Pricing reads subscriptions from the Partner API)`,
      });
    }
  }
});

/**
 * 导出推断类型，供其他模块使用
 */
export type Env = z.infer<typeof envSchema>;

/**
 * 解析 & 校验
 * ────────────
 * 使用 safeParse 以便在失败时给出友好的错误摘要，而不是直接抛异常栈
 */
function validateEnv(): Env {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => {
        const path = issue.path.join(".") || "(root)";
        return `  ✖ ${path}: ${issue.message}`;
      })
      .join("\n");

    console.error(
      "\n╔══════════════════════════════════════════════╗"
    );
    console.error(
      "║   ❌  Environment variable validation failed  ║"
    );
    console.error(
      "╚══════════════════════════════════════════════╝\n"
    );
    console.error(formatted);
    console.error(
      "\nPlease check your .env file or environment variables.\n"
    );

    process.exit(1);
  }

  return result.data;
}

/**
 * 全局单例 —— 应用启动时立即校验，失败即退出
 */
export const env: Env = validateEnv();
