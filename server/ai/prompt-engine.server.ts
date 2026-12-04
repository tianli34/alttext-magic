// server/ai/prompt-engine.server.ts
// Prompt 模板引擎 — 根据 context_mode 构建 AI 提示词

import { AltDraftContextMode } from "@prisma/client";
import { ContextSnapshot } from "./ai.types";
import { resolveResourceName, sanitizeContextSnapshot, stripTitleKeys } from "./resource-title.server";

/**
 * 从快照中解析资源类型标签（用于措辞：product / collection / article）。
 * resourceType 由 ContextBuilderService 写入，缺失时按 product 处理。
 */
function resolveResourceLabel(snapshot: ContextSnapshot): "product" | "collection" | "article" {
  const raw = snapshot.resourceType;
  const type = typeof raw === "string" ? raw.toUpperCase() : "";
  if (type === "COLLECTION") return "collection";
  if (type === "ARTICLE") return "article";
  return "product";
}

/**
 * 构建 AI 生成 Alt Text 所需的 Prompt
 *
 * 注意：contextSnapshot 在序列化前先经 sanitizeContextSnapshot 清洗，
 * 脏标题（如 "Inventory Not Tracked"）既不会进入指令，也不会留在 JSON 块里——
 * 否则模型会照抄，产出的 Alt Text 对视障用户和 SEO 都是噪声。
 *
 * @param imageUrl 图片 URL
 * @param contextSnapshot 资源上下文快照 (包含产品标题等)
 * @param contextMode 上下文模式 (RESOURCE_SPECIFIC / FILE_NEUTRAL / SHARED_NEUTRAL)
 * @returns { systemPrompt, userPrompt }
 */
export function buildPrompt(
  imageUrl: string,
  contextSnapshot: ContextSnapshot,
  contextMode: AltDraftContextMode,
  locale: "en" | "zh-CN" = "en",
): { systemPrompt: string; userPrompt: string } {

  // 1. System Prompt: 角色设定与硬性约束
  const systemPrompt = locale === "zh-CN"
    ? [
        "你是一个专业的 Shopify 电商图片 Alt Text 生成助手。",
        "请根据提供的图片及上下文信息，生成准确、简洁、对搜索引擎友好的 Alt Text。",
        "规则：",
        "- 用中文撰写 Alt Text",
        "- 纯文本输出，不含引号、前缀或解释",
        "- 简洁、具体、描述性",
        "- 不超过 40 个汉字",
        "- 不要以'图片'、'照片'、'图像'开头",
        "- 不要关键词堆砌或使用'产品图片'等泛泛描述",
        "- 包含产品名称、颜色、材质等关键信息（如已知）",
        "- 只描述图片中可见的内容，不要推测不可见的侧面、底面或内部结构",
        "- 若产品名称含系统字段用语（如'库存未追踪'），只描述产品品类，不要照抄该名称",
        "- 以品类和颜色开头，避免'这是一个…'式的填充开头",
      ].join("\n")
    : [
        "You are an accessibility expert writing alt text for e-commerce images.",
        "Your output MUST follow these rules:",
        "- Write in English.",
        "- Plain text output, no quotes, prefixes, or explanations.",
        "- Be concise, specific, and descriptive.",
        "- Keep it under 125 characters.",
        "- Do NOT start with 'image of', 'photo of', or 'picture of'.",
        "- Do NOT use keyword stuffing or generic descriptions like 'product image'.",
        "- Include product name, color, material if known.",
        "- Describe ONLY what is visible in the image. Do not invent hidden sides, the underside, or interior details.",
        "- If the product name contains system or internal wording (e.g. 'inventory not tracked'), describe the product type instead of repeating it.",
        "- Front-load the product type and color; avoid padding such as a leading article.",
      ].join("\n");

  // 2. 上下文清洗：脏标题在进入 Prompt 前必须消失（指令与 JSON 块同源）
  //    中立模式语义是「不得提及具体产品名」，因此直接删除标题键，
  //    而不是仅靠指令约束——否则标题仍留在 JSON 块里被模型照抄。
  const cleanedSnapshot = sanitizeContextSnapshot(contextSnapshot);
  const safeSnapshot =
    contextMode === AltDraftContextMode.FILE_NEUTRAL ||
    contextMode === AltDraftContextMode.SHARED_NEUTRAL
      ? stripTitleKeys(cleanedSnapshot)
      : cleanedSnapshot;
  const resourceName = resolveResourceName(safeSnapshot);
  const resourceLabel = resolveResourceLabel(safeSnapshot);

  // 3. User Prompt: 核心输入与上下文注入
  const contextJson = JSON.stringify(safeSnapshot, null, 2);

  let userPrompt = locale === "zh-CN"
    ? `待描述图片：${imageUrl}\n\n`
    : `Image to describe: ${imageUrl}\n\n`;

  switch (contextMode) {
    case AltDraftContextMode.RESOURCE_SPECIFIC:
      if (resourceName) {
        userPrompt += locale === "zh-CN"
          ? `上下文：该图片属于${resourceLabel === "collection" ? "商品集合" : resourceLabel === "article" ? "文章" : "商品"}「${resourceName}」。\n说明：在描述中自然提及该名称以帮助视障用户理解；若名称含系统字段用语，则只描述产品品类，不要照抄。`
          : `Context: This image is part of a ${resourceLabel} titled "${resourceName}".\nInstruction: Mention the ${resourceLabel} name naturally to help visually impaired users. If the name contains system or internal wording, describe the product type instead of repeating it.`;
      } else {
        userPrompt += locale === "zh-CN"
          ? `上下文：无可用资源元数据。\n说明：准确描述图片内容。`
          : `Context: No specific resource metadata available.\nInstruction: Describe the image content accurately.`;
      }
      break;

    case AltDraftContextMode.FILE_NEUTRAL:
      userPrompt += locale === "zh-CN"
        ? `上下文：通用文件图片。\n说明：仅描述图片中视觉可见的内容。除非品牌名或产品名在图片中清晰可见，否则不要猜测。`
        : `Context: General file image.\nInstruction: Describe ONLY what is visually apparent in the image. Do not guess the brand or product name unless it's clearly visible in the image.`;
      break;

    case AltDraftContextMode.SHARED_NEUTRAL:
      userPrompt += locale === "zh-CN"
        ? `上下文：共享资源图片。\n说明：对图片内容进行通用描述。重要：不要在回复中提及任何特定产品名称、品牌名或唯一资源标识。`
        : `Context: Shared resource image.\nInstruction: Describe the image content generally. IMPORTANT: Do NOT mention any specific product name, brand name, or unique resource identifiers in your response.`;
      break;

    default:
      userPrompt += locale === "zh-CN"
        ? `说明：为无障碍目的准确描述图片内容。`
        : `Instruction: Describe the image content accurately for accessibility purposes.`;
  }

  // 4. 上下文数据 JSON 块（所有 Provider 共享，已清洗）
  userPrompt += locale === "zh-CN"
    ? `\n\n上下文数据：\n${contextJson}`
    : `\n\nContext data:\n${contextJson}`;

  return { systemPrompt, userPrompt };
}
