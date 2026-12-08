/**
 * File: scripts/verify-derive-batch-run.ts
 * Purpose: 在本机 dev Postgres 上用**真实 Prisma** 端到端跑 derive 落库，验证批量写改造：
 *
 *   1) createMany 能写入 `updated_at NOT NULL` 且无 DB 默认值的表（Prisma 侧给值）；
 *   2) `UPDATE ... FROM (VALUES ...)` 批量更新生效，且不改 resource_type / created_at；
 *   3) usage 对 target 的外键顺序正确（target 先写、usage 后写）；
 *   4) 重复执行幂等（不产生重复行）；
 *   5) staging 内容变化后重跑能覆盖旧值；
 *   6) 与旧「逐行 upsert」实现做同库 A/B 耗时对照，量化提速倍数。
 *
 * 运行（会连 .env 的 DATABASE_URL，即本机 dev 库；脚本只操作自己创建的
 * `verify-derive-batch.local` 店铺，结束时级联清理，不触碰其它数据）：
 *   npx tsx scripts/verify-derive-batch-run.ts
 * 仅用于排查/回归，不参与构建。
 */
import prisma from "../server/db/prisma.server";
import { deriveAndPersistScanResults } from "../server/modules/scan/catalog/derive.service";
import { chunkArray } from "../server/utils/chunked-transaction";

const SHOP_DOMAIN = "verify-derive-batch.local";
const NOTICE_VERSION = "verify-1";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function cleanup(): Promise<void> {
  await prisma.shop.deleteMany({ where: { shopDomain: SHOP_DOMAIN } });
}

async function createShop(): Promise<string> {
  const shop = await prisma.shop.create({
    data: {
      shopDomain: SHOP_DOMAIN,
      accessTokenEncrypted: "verify",
      accessTokenNonce: "verify",
      accessTokenTag: "verify",
    },
    select: { id: true },
  });
  return shop.id;
}

interface JobFixture {
  scanJobId: string;
  attemptId: string;
}

/** 建 job/task/attempt（小体量 fixture，每次只覆盖一种 resourceType） */
async function createJobFixture(input: {
  shopId: string;
  resourceType: "FILES" | "PRODUCT_MEDIA";
}): Promise<JobFixture> {
  const job = await prisma.scanJob.create({
    data: {
      shopId: input.shopId,
      scopeFlags: { [input.resourceType]: true },
      noticeVersion: NOTICE_VERSION,
    },
    select: { id: true },
  });

  const task = await prisma.scanTask.create({
    data: {
      shopId: input.shopId,
      scanJobId: job.id,
      resourceType: input.resourceType,
      status: "SUCCESS",
      currentAttemptNo: 1,
    },
    select: { id: true },
  });

  const attempt = await prisma.scanTaskAttempt.create({
    data: {
      shopId: input.shopId,
      scanTaskId: task.id,
      attemptNo: 1,
      status: "SUCCESS",
    },
    select: { id: true },
  });

  return { scanJobId: job.id, attemptId: attempt.id };
}

async function seedFiles(
  shopId: string,
  attemptId: string,
  count: number,
): Promise<void> {
  const rows = Array.from({ length: count }, (_, index) => ({
    shopId,
    scanTaskAttemptId: attemptId,
    mediaImageId: `gid://shopify/MediaImage/${index}`,
    alt: index % 3 === 0 ? `旧 alt ${index}` : null,
    url: `https://cdn.example.com/files/${index}.jpg`,
  }));

  for (const batch of chunkArray(rows, 500)) {
    await prisma.stgMediaImageFile.createMany({ data: batch });
  }
}

async function seedProductMedia(
  shopId: string,
  attemptId: string,
  productCount: number,
  imagesPerProduct: number,
): Promise<void> {
  const products = Array.from({ length: productCount }, (_, index) => ({
    shopId,
    scanTaskAttemptId: attemptId,
    productId: `gid://shopify/Product/${index}`,
    title: `商品 ${index}`,
    handle: `product-${index}`,
  }));
  for (const batch of chunkArray(products, 500)) {
    await prisma.stgProduct.createMany({ data: batch });
  }

  const images: Array<{
    shopId: string;
    scanTaskAttemptId: string;
    mediaImageId: string;
    parentProductId: string;
    alt: string | null;
    url: string;
    positionIndex: number;
  }> = [];

  for (let product = 0; product < productCount; product += 1) {
    for (let slot = 0; slot < imagesPerProduct; slot += 1) {
      images.push({
        shopId,
        scanTaskAttemptId: attemptId,
        mediaImageId: `gid://shopify/MediaImage/${product}-${slot}`,
        parentProductId: `gid://shopify/Product/${product}`,
        alt: null,
        url: `https://cdn.example.com/products/${product}-${slot}.jpg`,
        positionIndex: slot,
      });
    }
  }

  for (const batch of chunkArray(images, 500)) {
    await prisma.stgMediaImageProduct.createMany({ data: batch });
  }
}

/** 旧实现：逐行 upsert（与改造前 derive.service 的写法一致，仅用于 A/B 对照） */
async function legacyPerRowUpsert(input: {
  shopId: string;
  scanJobId: string;
  count: number;
}): Promise<void> {
  const rows = Array.from({ length: input.count }, (_, index) => ({
    shopId: input.shopId,
    scanJobId: input.scanJobId,
    resourceType: "FILES" as const,
    altPlane: "FILE_ALT" as const,
    writeTargetId: `gid://shopify/MediaImage/${index}`,
    locale: "default",
    displayTitle: null,
    displayHandle: null,
    previewUrl: `https://cdn.example.com/files/${index}.jpg`,
    currentAltText: null,
    currentAltEmpty: true,
  }));

  for (const batch of chunkArray(rows, 100)) {
    await prisma.$transaction(
      async (tx) => {
        for (const row of batch) {
          await tx.scanResultTarget.upsert({
            where: {
              shopId_scanJobId_altPlane_writeTargetId_locale: {
                shopId: row.shopId,
                scanJobId: row.scanJobId,
                altPlane: row.altPlane,
                writeTargetId: row.writeTargetId,
                locale: row.locale,
              },
            },
            create: row,
            update: {
              displayTitle: row.displayTitle,
              displayHandle: row.displayHandle,
              previewUrl: row.previewUrl,
              currentAltText: row.currentAltText,
              currentAltEmpty: row.currentAltEmpty,
            },
          });
        }
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
  }
}

async function main(): Promise<void> {
  console.log("使用本机 dev 库:", (process.env.DATABASE_URL ?? "").replace(/:[^:@]*@/, ":***@"));
  await cleanup();
  const shopId = await createShop();

  try {
    // ── A/B 对照：同样 200 行，旧逐行 upsert vs 新批量 ──
    const abFixture = await createJobFixture({ shopId, resourceType: "FILES" });
    await seedFiles(shopId, abFixture.attemptId, 200);

    const legacyStartedAt = Date.now();
    await legacyPerRowUpsert({ shopId, scanJobId: abFixture.scanJobId, count: 200 });
    const legacyElapsed = Date.now() - legacyStartedAt;

    await prisma.scanResultTarget.deleteMany({
      where: { shopId, scanJobId: abFixture.scanJobId },
    });

    const batchStartedAt = Date.now();
    await deriveAndPersistScanResults({ scanTaskAttemptId: abFixture.attemptId });
    const batchElapsed = Date.now() - batchStartedAt;

    console.log(
      `A/B 200 行: 旧逐行 ${legacyElapsed}ms → 新批量 ${batchElapsed}ms（本机 dev 库，无网络延迟）`,
    );

    const abCount = await prisma.scanResultTarget.count({
      where: { shopId, scanJobId: abFixture.scanJobId },
    });
    assert(abCount === 200, `A/B 段应写入 200 行，实际 ${abCount}`);
    assert(
      batchElapsed <= legacyElapsed,
      `批量写应不慢于逐行写: ${batchElapsed}ms vs ${legacyElapsed}ms`,
    );

    // ── 场景 1：5503 量级的 FILES 落库（生产同规模路径） ──
    const bigFixture = await createJobFixture({ shopId, resourceType: "FILES" });
    const FILES_COUNT = 5503;
    await seedFiles(shopId, bigFixture.attemptId, FILES_COUNT);

    const bigStartedAt = Date.now();
    const bigResult = await deriveAndPersistScanResults({
      scanTaskAttemptId: bigFixture.attemptId,
    });
    const bigElapsed = Date.now() - bigStartedAt;
    console.log(
      `场景1 ${FILES_COUNT} 张文件图: ${bigElapsed}ms, targetCount=${bigResult.targetCount}`,
    );
    assert(!bigResult.skipped, "derive 不应被跳过");
    assert(bigResult.targetCount === FILES_COUNT, "派生目标数不符");

    const stored = await prisma.scanResultTarget.count({
      where: { shopId, scanJobId: bigFixture.scanJobId },
    });
    assert(stored === FILES_COUNT, `落库行数应为 ${FILES_COUNT}，实际 ${stored}`);

    // ── 场景 2：重复执行幂等 ──
    const rerunStartedAt = Date.now();
    await deriveAndPersistScanResults({ scanTaskAttemptId: bigFixture.attemptId });
    const rerunElapsed = Date.now() - rerunStartedAt;
    const afterRerun = await prisma.scanResultTarget.count({
      where: { shopId, scanJobId: bigFixture.scanJobId },
    });
    console.log(`场景2 重跑: ${rerunElapsed}ms, 行数 ${afterRerun}`);
    assert(afterRerun === FILES_COUNT, `重跑后行数应不变，实际 ${afterRerun}`);

    // ── 场景 3：staging 变化后重跑能覆盖旧值，且不动 resource_type / created_at ──
    const changedId = "gid://shopify/MediaImage/7";
    const before = await prisma.scanResultTarget.findUniqueOrThrow({
      where: {
        shopId_scanJobId_altPlane_writeTargetId_locale: {
          shopId,
          scanJobId: bigFixture.scanJobId,
          altPlane: "FILE_ALT",
          writeTargetId: changedId,
          locale: "default",
        },
      },
      select: {
        resourceType: true,
        currentAltText: true,
        previewUrl: true,
        createdAt: true,
      },
    });
    await prisma.stgMediaImageFile.updateMany({
      where: { scanTaskAttemptId: bigFixture.attemptId, mediaImageId: changedId },
      data: {
        alt: "新的 alt",
        url: "https://cdn.example.com/files/changed.jpg",
      },
    });
    await deriveAndPersistScanResults({ scanTaskAttemptId: bigFixture.attemptId });

    const after = await prisma.scanResultTarget.findUniqueOrThrow({
      where: {
        shopId_scanJobId_altPlane_writeTargetId_locale: {
          shopId,
          scanJobId: bigFixture.scanJobId,
          altPlane: "FILE_ALT",
          writeTargetId: changedId,
          locale: "default",
        },
      },
      select: {
        resourceType: true,
        currentAltText: true,
        previewUrl: true,
        createdAt: true,
      },
    });
    console.log(
      `场景3 ${changedId}: alt "${before.currentAltText}" → "${after.currentAltText}"`,
    );
    assert(after.currentAltText === "新的 alt", "current_alt_text 未覆盖");
    assert(
      after.previewUrl === "https://cdn.example.com/files/changed.jpg",
      "preview_url 未覆盖",
    );
    assert(after.resourceType === "FILES", "resource_type 被改写");
    assert(
      after.createdAt.getTime() === before.createdAt.getTime(),
      "created_at 被改写",
    );

    // ── 场景 4：PRODUCT_MEDIA（含 usage + 外键顺序） ──
    const productFixture = await createJobFixture({
      shopId,
      resourceType: "PRODUCT_MEDIA",
    });
    const PRODUCTS = 1250;
    const IMAGES_PER_PRODUCT = 2;
    await seedProductMedia(
      shopId,
      productFixture.attemptId,
      PRODUCTS,
      IMAGES_PER_PRODUCT,
    );

    const productStartedAt = Date.now();
    const productResult = await deriveAndPersistScanResults({
      scanTaskAttemptId: productFixture.attemptId,
    });
    const productElapsed = Date.now() - productStartedAt;
    console.log(
      `场景4 商品媒体 ${PRODUCTS * IMAGES_PER_PRODUCT} 张图: ${productElapsed}ms, ` +
        `target=${productResult.targetCount}, usage=${productResult.usageCount}`,
    );
    assert(productResult.targetCount === PRODUCTS * IMAGES_PER_PRODUCT, "商品目标数不符");
    assert(productResult.usageCount === PRODUCTS * IMAGES_PER_PRODUCT, "usage 数不符");

    const productUsage = await prisma.scanResultUsage.findFirst({
      where: {
        shopId,
        scanJobId: productFixture.scanJobId,
        usageId: "gid://shopify/Product/11",
      },
      select: { title: true, handle: true, positionIndex: true },
    });
    assert(productUsage?.title === "商品 11", `usage title 应为「商品 11」，实际 ${productUsage?.title}`);
    assert(productUsage?.handle === "product-11", "usage handle 不符");

    // 商品行重跑两次仍幂等（usage 走 UPDATE 分支，不产生重复）
    await deriveAndPersistScanResults({ scanTaskAttemptId: productFixture.attemptId });
    const productUsageCount = await prisma.scanResultUsage.count({
      where: { shopId, scanJobId: productFixture.scanJobId },
    });
    assert(
      productUsageCount === PRODUCTS * IMAGES_PER_PRODUCT,
      `usage 重跑后应不变，实际 ${productUsageCount}`,
    );

    console.log("✅ 真实 Prisma 端到端验证全部通过");
  } finally {
    await cleanup();
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error("❌ 验证失败", err);
  process.exitCode = 1;
});
