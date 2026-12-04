/**
 * File: tests/incremental-scan.e2e.test.ts
 * Purpose: 增量扫描（continuous-scan）端到端真实触发验收。
 *
 * 覆盖真实链路：
 *   模拟 webhook → receiveWebhook（幂等落库 + debounce 路由）
 *   → Redis 合并窗口 + delayed job
 *   → debounce processor（consume + 分发 product 扫描 job）
 *   → product processor：四道 Gate + 真实 Shopify getProductMedia
 *     → fingerprintGate(CHANGED) → convergeProduct(写本地目录层) → markProcessed
 *   → 幂等重跑（指纹 UNCHANGED → SKIPPED_NO_IMAGE_CHANGE）
 *
 * 依赖：本地 Redis + PG（docker compose up -d）、magic-ai-test-01 离线 Session、可访问 Shopify Admin API。
 * planGate 通过依赖注入放行（不修改 shops.incremental_scan_enabled 真实值）。
 *
 * 运行： npx tsx tests/incremental-scan.e2e.test.ts
 */
import assert from "node:assert/strict";
import type { Job } from "bullmq";

import prisma from "../server/db/prisma.server";
import { queueConnection } from "../server/queues/connection";
import { getContinuousScanQueue } from "../server/queues/continuous-scan.queue";
import { key as debounceKey } from "../server/modules/scan/continuous/debounce.service";
import { receiveWebhook } from "../server/modules/webhook/webhook-receive.service";
import { setCheckIncrementalEnabledFn, resetPlanGateDeps } from "../server/services/gates/planGate";
import { getOfflineAdminByShopId } from "../server/shopify/offline-admin.server";
import { executeShopifyGraphql } from "../server/modules/writeback/mutations/mutation-utils";
import { processContinuousScanDebounceJob } from "../worker/processors/continuous-scan-debounce.processor";
import { processContinuousScanProductJob } from "../worker/processors/continuous-scan-product.processor";
import type {
  ContinuousScanDebouncePayload,
  ContinuousScanProductPayload,
} from "../server/queues/continuous-scan.types";

const SHOP_DOMAIN = "magic-ai-test-01.myshopify.com";

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  ✅ ${msg}`);
  } else {
    failed++;
    console.error(`  ❌ ${msg}`);
  }
}

function safe(str: string): string {
  return str.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fakeJob<T>(id: string, data: T): Job<T> {
  return { id, data, token: undefined } as unknown as Job<T>;
}

async function findProductWithMedia(shopId: string): Promise<string | null> {
  const { session } = await getOfflineAdminByShopId(shopId);
  const res = await executeShopifyGraphql<{
    products: { nodes: Array<{ id: string; media: { nodes: Array<{ id: string }> } }> };
  }>({
    session,
    query: /* GraphQL */ `
      query { products(first: 20) { nodes { id media(first: 3) { nodes { ... on MediaImage { id } } } } } }
    `,
    variables: {},
    cost: 10,
  });
  if (res.errors?.length) {
    throw new Error(`查询商品失败: ${res.errors.map((e: { message: string }) => e.message).join("; ")}`);
  }
  const node = (res.data?.products?.nodes ?? []).find((p) => p.media.nodes.length > 0);
  return node?.id ?? null;
}

async function main(): Promise<void> {
  console.log("🧪 增量扫描端到端验收\n");

  const shop = await prisma.shop.findUnique({
    where: { shopDomain: SHOP_DOMAIN },
    select: { id: true, shopDomain: true },
  });
  if (!shop) throw new Error(`未找到测试店铺 ${SHOP_DOMAIN}`);
  const shopId = shop.id;

  // 安全前置：确认目标店铺无既有 catalog 数据，避免 teardown 误删真实数据
  const [preTargets, preCandidates, preProjections] = await Promise.all([
    prisma.altTarget.count({ where: { shopId } }),
    prisma.altCandidate.count({ where: { shopId } }),
    prisma.candidateGroupProjection.count({ where: { shopId } }),
  ]);
  if (preTargets > 0 || preCandidates > 0 || preProjections > 0) {
    throw new Error(
      `安全中止：${SHOP_DOMAIN} 已存在 catalog 数据 (altTarget=${preTargets} candidate=${preCandidates} projection=${preProjections})。` +
      ` 本测试 teardown 会清空这些行，请换店或先手动迁移。`,
    );
  }

  // 发现一个真实带图商品
  const productId = await findProductWithMedia(shopId);
  if (!productId) {
    console.log("⚠️  测试店铺无带 MediaImage 的商品，跳过端到端。");
    await teardown(shopId);
    await prisma.$disconnect();
    await queueConnection.quit();
    return;
  }
  console.log(`目标商品: ${productId}\n`);

  // 注入 planGate 放行（不改 shops 表真实开关）
  setCheckIncrementalEnabledFn(async () => true);

  // 前置：确保存在可收敛的 ScanJob（convergeProduct 依赖 scanJobId）
  let scanJob = await prisma.scanJob.findFirst({ where: { shopId }, select: { id: true } });
  let createdScanJobId: string | null = null;
  if (!scanJob) {
    const created = await prisma.scanJob.create({
      data: { shopId, status: "SUCCESS", scopeFlags: { PRODUCT_MEDIA: true }, noticeVersion: "e2e" },
      select: { id: true },
    });
    createdScanJobId = created.id;
    console.log(`临时创建 ScanJob=${created.id}\n`);
  }

  // 清理历史指纹，保证首轮为 CHANGED
  await prisma.resourceImageFingerprint.deleteMany({
    where: { shopId, resourceType: "PRODUCT", resourceId: productId },
  });

  const queue = getContinuousScanQueue();

  /* ============ 阶段 1：模拟 webhook #1 → debounce 路由 ============ */
  console.log("── 阶段1: webhook#1 debounce 路由 ──");
  const r1 = await receiveWebhook({
    shop: SHOP_DOMAIN,
    topic: "products/update",
    payload: { id: productId },
    webhookId: `e2e-${Date.now()}-1`,
    apiVersion: "2025-01",
  } as never);
  check(r1.isNew, "webhook#1 新建事件");
  const dk = debounceKey(shopId, "products/update", productId);
  const redisVal = await (queueConnection as never as { get: (k: string) => Promise<string | null> }).get(dk);
  check(redisVal === r1.eventId, "Redis debounce key 指向事件#1");
  const delayJobId = `debounce_${safe(shopId)}_PRODUCTS_UPDATE_${safe(productId)}`;
  const dj = await queue.getJob(delayJobId);
  check(dj !== null, "delayed debounce job 已入队");
  check((await prisma.webhookEvent.findUnique({ where: { id: r1.eventId }, select: { status: true } }))?.status === "PENDING", "事件#1 状态 PENDING");

  /* ============ 阶段 2：窗口内 webhook #2 → 合并 ============ */
  console.log("\n── 阶段2: webhook#2 合并 ──");
  const r2 = await receiveWebhook({
    shop: SHOP_DOMAIN,
    topic: "products/update",
    payload: { id: productId },
    webhookId: `e2e-${Date.now()}-2`,
    apiVersion: "2025-01",
  } as never);
  check(r2.isNew, "webhook#2 新建事件");
  const ev1 = await prisma.webhookEvent.findUnique({ where: { id: r1.eventId }, select: { status: true, coalescedIntoEventId: true } });
  check(ev1?.status === "COALESCED", "事件#1 被合并 COALESCED");
  check(ev1?.coalescedIntoEventId === r2.eventId, "事件#1 指向事件#2");
  const redisVal2 = await (queueConnection as never as { get: (k: string) => Promise<string | null> }).get(dk);
  check(redisVal2 === r2.eventId, "debounce key 更新为最新事件#2");

  /* ============ 阶段 3：debounce processor 分发（绕过 60s 等待） ============ */
  console.log("\n── 阶段3: debounce processor 分发 ──");
  const debouncePayload: ContinuousScanDebouncePayload = {
    shopId, topic: "products/update", resourceId: productId, latestWebhookEventId: r2.eventId,
  };
  await processContinuousScanDebounceJob(debouncePayload);
  const productJobId = `product_${safe(shopId)}_${safe(productId)}`;
  const pj = await queue.getJob(productJobId);
  check(pj !== null, "product 扫描 job 已入队");
  const consumed = await (queueConnection as never as { get: (k: string) => Promise<string | null> }).get(dk);
  check(consumed === null, "debounce key 已被 consume 删除");

  /* ============ 阶段 4：product processor 真实处理（首轮 CHANGED） ============ */
  console.log("\n── 阶段4: product processor（真实 Shopify 读取 + 收敛） ──");
  const productPayload: ContinuousScanProductPayload = {
    shopId, productId, latestWebhookEventId: r2.eventId,
  };
  await processContinuousScanProductJob(fakeJob(productJobId, productPayload));
  const ev2 = await prisma.webhookEvent.findUnique({ where: { id: r2.eventId }, select: { status: true } });
  check(ev2?.status === "PROCESSED", "事件#2 处理完成 PROCESSED");
  const fp = await prisma.resourceImageFingerprint.findFirst({
    where: { shopId, resourceType: "PRODUCT", resourceId: productId },
  });
  check(fp !== null && !!fp.fingerprintHash, "首轮指纹已写入（CHANGED 分支）");
  const targets = await prisma.altTarget.count({ where: { shopId } });
  check(targets > 0, `convergeProduct 落库目录层（altTarget=${targets}）`);

  /* ============ 阶段 5：幂等重跑（UNCHANGED → 跳过） ============ */
  console.log("\n── 阶段5: 幂等重跑（指纹未变） ──");
  await processContinuousScanProductJob(fakeJob(productJobId + "-re", productPayload));
  const ev3 = await prisma.webhookEvent.findUnique({ where: { id: r2.eventId }, select: { status: true } });
  check(ev3?.status === "SKIPPED_NO_IMAGE_CHANGE", "重跑标记 SKIPPED_NO_IMAGE_CHANGE");

  /* ============ 阶段 6：planGate 关闭 → SKIPPED_PLAN ============ */
  console.log("\n── 阶段6: planGate 放行关闭 → SKIPPED_PLAN ──");
  setCheckIncrementalEnabledFn(async () => false);
  const r4 = await receiveWebhook({
    shop: SHOP_DOMAIN, topic: "products/update", payload: { id: productId },
    webhookId: `e2e-${Date.now()}-4`, apiVersion: "2025-01",
  } as never);
  await processContinuousScanProductJob(fakeJob("skipplan-job", { shopId, productId, latestWebhookEventId: r4.eventId }));
  const ev4 = await prisma.webhookEvent.findUnique({ where: { id: r4.eventId }, select: { status: true } });
  check(ev4?.status === "SKIPPED_PLAN", "计划未开通标记 SKIPPED_PLAN");

  // 清理
  const eventIds = [r1.eventId, r2.eventId, r4.eventId];
  await prisma.webhookEvent.deleteMany({ where: { id: { in: eventIds } } });

  await teardown(shopId, createdScanJobId);
  resetPlanGateDeps();

  console.log(`\n${"=".repeat(48)}`);
  console.log(`📊 结果: ${passed} 通过, ${failed} 失败`);
  console.log("=".repeat(48));
  await prisma.$disconnect();
  await queueConnection.quit();
  if (failed > 0) process.exit(1);
}

async function teardown(shopId: string, createdScanJobId: string | null = null): Promise<void> {
  await prisma.resourceImageFingerprint.deleteMany({ where: { shopId, resourceType: "PRODUCT" } });
  // 清掉本测试为无目录数据店铺写入的 catalog 行（仅当原本为 0 时安全）
  await prisma.candidateGroupProjection.deleteMany({ where: { shopId } });
  await prisma.altCandidate.deleteMany({ where: { shopId } });
  await prisma.imageUsage.deleteMany({ where: { shopId } });
  await prisma.altTarget.deleteMany({ where: { shopId } });
  if (createdScanJobId) await prisma.scanJob.delete({ where: { id: createdScanJobId } }).catch(() => {});
  console.log("\n🧹 已清理测试产生的数据。");
}

void main().catch((err) => {
  console.error("❌ 端到端测试运行失败:", err);
  process.exit(1);
});
