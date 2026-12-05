/**
 * File: scripts/verify-prompt-title-leak.ts
 * Purpose: 最小对照实验 —— 验证「Out of Stock」类标题在修复后是否仍会进入 Prompt。
 *
 * 背景：
 *   生产上 2026-12-04 14:46 生成的一条 Alt Text 仍以分号附加了产品标题
 *   "The Out of Stock Snowboard"，而清洗词表只收录 inventory tracked / copy of /
 *   untitled / default title 等词组。本脚本直接调用线上真实模块（不另抄逻辑），
 *   打印清洗后的快照与最终 Prompt，用于判断「标题是否仍在上下文里」以及
 *   「是否存在要求模型提及标题的指令」。
 *
 * 运行：npx tsx scripts/verify-prompt-title-leak.ts
 */

import { AltDraftContextMode } from "@prisma/client";
import { buildPrompt } from "../server/ai/prompt-engine.server";
import type { ContextSnapshot } from "../server/ai/ai.types";

const snapshot: ContextSnapshot = {
  resourceType: "PRODUCT",
  resourceTitle: "The Out of Stock Snowboard",
  resourceHandle: "the-out-of-stock-snowboard",
};

const { systemPrompt, userPrompt } = buildPrompt(
  "https://cdn.shopify.com/s/files/1/0000/files/snowboard.jpg",
  snapshot,
  AltDraftContextMode.RESOURCE_SPECIFIC,
  "en",
);

const titleStillPresent = userPrompt.includes("The Out of Stock Snowboard");
const asksToMentionName = userPrompt.includes("Mention the product name naturally");

console.log("=== systemPrompt ===");
console.log(systemPrompt);
console.log("\n=== userPrompt ===");
console.log(userPrompt);
console.log("\n=== 判定 ===");
console.log(`标题仍在 userPrompt 中: ${titleStillPresent}`);
console.log(`userPrompt 要求自然提及名称: ${asksToMentionName}`);

// 二值判定：任一为 true 就说明「照抄标题」在代码层仍可能发生
process.exitCode = titleStillPresent || asksToMentionName ? 1 : 0;
