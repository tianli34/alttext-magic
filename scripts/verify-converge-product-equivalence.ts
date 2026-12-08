/**
 * File: scripts/verify-converge-product-equivalence.ts
 * Purpose: convergeProduct「逐图串行」旧实现 vs「整批写」新实现的全表快照等价性对照。
 *
 * 做法（本地 Docker PG 上真跑，不做机制推断）：
 *   1. 造一个隔离店铺 + 一个 193 张图的商品，覆盖收敛的全部语义分支：
 *      新建 target / 已有 target（meta 全 null、meta 已有值）/ 陈旧 usage 清理 /
 *      present_status 两态 / 装饰标记与 alt 的互斥 / 草稿三种状态（未写回、已写回、已过期）/
 *      已有 FILES 投影需删除 / 已有 PRODUCT_MEDIA 投影需更新 / 另一商品共享同一张图。
 *   2. 用同一份种子分别跑旧实现（scripts/fixtures/convergeProductLegacy.ts，99263e8 的冻结副本）
 *      与新实现（server/modules/scan/productConvergence.ts），各跑两轮输入：
 *      A/B 轮带 productTitle+productHandle，C/D 轮两者都缺省（走元数据补全分支）。
 *   3. 全表快照（alt_target / image_usage / alt_candidate / candidate_group_projection /
 *      alt_draft / decorative_mark）逐字段比较，并比较返回计数。
 *      时间戳按「距本次运行开始 <10 分钟 ⇒ <NOW>」归一化，主键按语义键映射，
 *      因此 cuid 与 now 的差异不会污染比较结果。
 *   4. 统计两版实现的 Prisma 调用次数（= SQL 往返次数）与墙钟耗时。
 *
 * 运行: npx tsx scripts/verify-converge-product-equivalence.ts
 * 依赖: 本地 Docker `docker compose up -d`（本脚本只连 DATABASE_URL，不碰生产库）
 */

import { AltCandidateMissingReason, AltCandidateStatus, AltPlane, CandidateGroupPrimaryUsageType, CandidateGroupType, ImageUsageType, PresentStatus, Prisma, PrismaClient, ScanJobStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { env } from "../server/config/env";
import { convergeProduct } from "../server/modules/scan/productConvergence";
import { convergeProductLegacy } from "./fixtures/convergeProductLegacy";
import type { ConvergeMediaImage, ConvergeProductInput, ConvergeProductResult } from "../server/modules/scan/productConvergence";

const SHOP_DOMAIN = "verify-converge-equivalence.local";
const PRODUCT_ID = "gid://shopify/Product/verify-193";
const OTHER_PRODUCT_ID = "gid://shopify/Product/verify-other";
const IMAGE_COUNT = 193;

/** 固定时间戳：种子里的一切日期都不用 now，避免两次播种的秒级差异 */
const SEED_OLD = new Date("2020-01-01T00:00:00.000Z");
const SEED_DRAFT_EXPIRED = new Date("2021-01-01T00:00:00.000Z");
const SEED_DRAFT_ACTIVE = new Date("2035-01-01T00:00:00.000Z");

/** 两张「数据库中已有、但本次不再出现在 mediaImages 里」的陈旧图 */
const STALE_SHARED_GID = mediaGid(199); // 还被另一个商品引用 → 收敛后 target 仍 PRESENT
const STALE_ONLY_GID = mediaGid(198); // 只被本商品引用 → 收敛后 target NOT_FOUND

const TIMEOUT_MS = 180_000;

function mediaGid(index: number): string {
  return `gid://shopify/MediaImage/verify-${String(index).padStart(4, "0")}`;
}

// ============================================================
// 种子：193 张图 + 2 张陈旧图，按区间覆盖各语义分支
// ============================================================

interface SeedExistingTarget {
  displayTitle: string | null;
  displayHandle: string | null;
  currentAltText: string | null;
  currentAltEmpty: boolean;
  presentStatus: PresentStatus;
}

interface SeedScenario {
  gid: string;
  inputAlt: string | null;
  inputPositionIndex?: number;
  existingTarget?: SeedExistingTarget;
  existingUsage?: {
    positionIndex: number | null;
    title: string | null;
    handle: string | null;
    presentStatus: PresentStatus;
  };
  otherProductUsage?: { presentStatus: PresentStatus };
  candidate?: {
    status: AltCandidateStatus;
    missingReason: AltCandidateMissingReason | null;
    writtenAt?: Date | null;
    errorCode?: string | null;
  };
  draft?: { finalText: string | null; expiresAt: Date };
  mark?: { isActive: boolean };
  projection?: {
    groupType: CandidateGroupType;
    primaryUsageType: CandidateGroupPrimaryUsageType;
    primaryUsageId: string;
    primaryTitle: string | null;
    primaryHandle: string | null;
    primaryPositionIndex: number | null;
    additionalUsageCount: number;
    usageCountPresent: number;
    impactScopeSummary: Prisma.InputJsonValue;
  };
}

/**
 * 区间分配（i 为 1..193）：
 *   1..100    全新图片（alt 每 3 张缺 1 张）→ 建 target / usage / candidate
 *   101..120  已有 target（displayTitle/Handle 全 null）→ 测「非空才回填」
 *   121..140  已有 target + 已有 candidate（四种状态）
 *   141..150  已有 target，alt 为空 + 草稿四态
 *   151..160  装饰标记 isActive + alt 空 → DECORATIVE_SKIPPED，标记保留
 *   161..165  装饰标记 isActive + alt 非空 → 标记应被自动取消，候选 RESOLVED
 *   166..175  已有 FILES 投影 → 应收敛为 PRODUCT_MEDIA 并删除 FILES
 *   176..185  已有 PRODUCT_MEDIA 投影（值过期）+ 另一商品也引用 → 走 update 分支
 *   186..193  全新图片，alt 全部非空
 */
function buildScenarios(): SeedScenario[] {
  const scenarios: SeedScenario[] = [];

  for (let i = 1; i <= IMAGE_COUNT; i += 1) {
    const gid = mediaGid(i);
    const baseAlt = i % 3 === 0 ? null : `alt-input-${i}`;
    const scenario: SeedScenario = { gid, inputAlt: baseAlt };

    if (i >= 101 && i <= 120) {
      scenario.existingTarget = {
        displayTitle: null,
        displayHandle: null,
        currentAltText: null,
        currentAltEmpty: true,
        presentStatus: PresentStatus.NOT_FOUND,
      };
      // 同一旧标题/句柄：让「缺省元数据时 findFirst 补全」的结果与取到哪一行无关
      scenario.existingUsage = {
        positionIndex: 900 + i,
        title: "usage-legacy-title",
        handle: "usage-legacy-handle",
        presentStatus: PresentStatus.NOT_FOUND,
      };
      scenario.inputPositionIndex = i;
    } else if (i >= 121 && i <= 140) {
      const statuses = [
        AltCandidateStatus.INITIAL,
        AltCandidateStatus.RESOLVED,
        AltCandidateStatus.GENERATED,
        AltCandidateStatus.DECORATIVE_SKIPPED,
      ];
      const altMissing = i % 2 === 1;
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: altMissing ? null : `alt-db-${i}`,
        currentAltEmpty: altMissing,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.candidate = {
        status: statuses[i % statuses.length],
        missingReason: altMissing ? AltCandidateMissingReason.EMPTY : null,
        writtenAt: i % 4 === 0 ? SEED_OLD : null,
      };
    } else if (i >= 141 && i <= 150) {
      scenario.inputAlt = null;
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: null,
        currentAltEmpty: true,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      if (i <= 145) {
        // 草稿在有效期内、未写回 → GENERATED
        scenario.candidate = {
          status: AltCandidateStatus.INITIAL,
          missingReason: AltCandidateMissingReason.EMPTY,
        };
        scenario.draft = { finalText: null, expiresAt: SEED_DRAFT_ACTIVE };
      } else if (i <= 147) {
        // 草稿已写回过，随后线上 alt 被清空 → INITIAL + 草稿作废
        scenario.candidate = {
          status: AltCandidateStatus.GENERATED,
          missingReason: null,
        };
        scenario.draft = { finalText: `written-back-${i}`, expiresAt: SEED_DRAFT_ACTIVE };
      } else if (i <= 149) {
        // 草稿已过期 → INITIAL，草稿保留
        scenario.candidate = {
          status: AltCandidateStatus.GENERATED,
          missingReason: null,
        };
        scenario.draft = { finalText: null, expiresAt: SEED_DRAFT_EXPIRED };
      } else {
        // 写回失败可重试 + 有效草稿 → 保持 WRITEBACK_FAILED_RETRYABLE
        scenario.candidate = {
          status: AltCandidateStatus.WRITEBACK_FAILED_RETRYABLE,
          missingReason: null,
          errorCode: "E_WRITEBACK",
        };
        scenario.draft = { finalText: null, expiresAt: SEED_DRAFT_ACTIVE };
      }
    } else if (i >= 151 && i <= 160) {
      scenario.inputAlt = null;
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: null,
        currentAltEmpty: true,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.candidate = {
        status: AltCandidateStatus.INITIAL,
        missingReason: AltCandidateMissingReason.EMPTY,
      };
      scenario.mark = { isActive: true };
    } else if (i >= 161 && i <= 165) {
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: `alt-db-${i}`,
        currentAltEmpty: false,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.candidate = {
        status: AltCandidateStatus.DECORATIVE_SKIPPED,
        missingReason: null,
      };
      scenario.mark = { isActive: true };
    } else if (i >= 166 && i <= 175) {
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: null,
        currentAltEmpty: true,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.candidate = {
        status: AltCandidateStatus.GENERATED,
        missingReason: null,
      };
      scenario.projection = {
        groupType: CandidateGroupType.FILES,
        primaryUsageType: CandidateGroupPrimaryUsageType.SELF,
        primaryUsageId: gid,
        primaryTitle: `stale-files-title-${i}`,
        primaryHandle: null,
        primaryPositionIndex: null,
        additionalUsageCount: 0,
        usageCountPresent: 0,
        impactScopeSummary: {},
      };
    } else if (i >= 176 && i <= 185) {
      scenario.existingTarget = {
        displayTitle: `db-title-${i}`,
        displayHandle: `db-handle-${i}`,
        currentAltText: null,
        currentAltEmpty: true,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.existingUsage = {
        positionIndex: i,
        title: `db-title-${i}`,
        handle: `db-handle-${i}`,
        presentStatus: PresentStatus.PRESENT,
      };
      scenario.candidate = {
        status: AltCandidateStatus.GENERATED,
        missingReason: null,
      };
      scenario.otherProductUsage = { presentStatus: PresentStatus.PRESENT };
      scenario.projection = {
        groupType: CandidateGroupType.PRODUCT_MEDIA,
        primaryUsageType: CandidateGroupPrimaryUsageType.PRODUCT,
        primaryUsageId: OTHER_PRODUCT_ID,
        primaryTitle: `stale-primary-title-${i}`,
        primaryHandle: null,
        primaryPositionIndex: 42,
        additionalUsageCount: 7,
        usageCountPresent: 8,
        impactScopeSummary: { productUsageCountPresent: 8 },
      };
    }

    scenarios.push(scenario);
  }

  // 陈旧图 1：仍被另一商品引用 → 本商品 usage 变 NOT_FOUND，但 target 保持 PRESENT
  scenarios.push({
    gid: STALE_SHARED_GID,
    inputAlt: null,
    existingTarget: {
      displayTitle: "stale-shared",
      displayHandle: "stale-shared",
      currentAltText: "alt-stale-shared",
      currentAltEmpty: false,
      presentStatus: PresentStatus.PRESENT,
    },
    existingUsage: {
      positionIndex: 3,
      title: "stale-shared",
      handle: "stale-shared",
      presentStatus: PresentStatus.PRESENT,
    },
    otherProductUsage: { presentStatus: PresentStatus.PRESENT },
    candidate: {
      status: AltCandidateStatus.RESOLVED,
      missingReason: null,
    },
    projection: {
      groupType: CandidateGroupType.PRODUCT_MEDIA,
      primaryUsageType: CandidateGroupPrimaryUsageType.PRODUCT,
      primaryUsageId: PRODUCT_ID,
      primaryTitle: "stale-shared",
      primaryHandle: "stale-shared",
      primaryPositionIndex: 3,
      additionalUsageCount: 0,
      usageCountPresent: 1,
      impactScopeSummary: { productUsageCountPresent: 1 },
    },
  });

  // 陈旧图 2：只被本商品引用 → 收敛后 target / candidate / 投影全部 NOT_FOUND 或删除
  scenarios.push({
    gid: STALE_ONLY_GID,
    inputAlt: null,
    existingTarget: {
      displayTitle: "stale-only",
      displayHandle: "stale-only",
      currentAltText: null,
      currentAltEmpty: true,
      presentStatus: PresentStatus.PRESENT,
    },
    existingUsage: {
      positionIndex: 5,
      title: "stale-only",
      handle: "stale-only",
      presentStatus: PresentStatus.PRESENT,
    },
    candidate: {
      status: AltCandidateStatus.GENERATED,
      missingReason: null,
    },
    draft: { finalText: null, expiresAt: SEED_DRAFT_ACTIVE },
    projection: {
      groupType: CandidateGroupType.PRODUCT_MEDIA,
      primaryUsageType: CandidateGroupPrimaryUsageType.PRODUCT,
      primaryUsageId: PRODUCT_ID,
      primaryTitle: "stale-only",
      primaryHandle: "stale-only",
      primaryPositionIndex: 5,
      additionalUsageCount: 0,
      usageCountPresent: 1,
      impactScopeSummary: { productUsageCountPresent: 1 },
    },
  });

  return scenarios;
}

// ============================================================
// Prisma 客户端 + 往返计数代理
// ============================================================

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  options: "-c timezone=UTC",
  max: 10,
  connectionTimeoutMillis: 5_000,
});
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

interface QueryCounter {
  count: number;
}

/**
 * 把 Prisma 客户端（或事务客户端）包成计数代理：
 * 任何一次 `tx.xxx.yyy(...)` / `tx.$executeRaw(...)` 调用记 1 次往返。
 * 仅用于本次对照实验，生产代码不使用。
 */
function countingClient<T extends object>(target: T, counter: QueryCounter): T {
  return new Proxy(target, {
    get(rawTarget, property, receiver) {
      const value = Reflect.get(rawTarget, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          counter.count += 1;
          return (value as (...innerArgs: unknown[]) => unknown).apply(rawTarget, args);
        };
      }
      if (value !== null && typeof value === "object") {
        return countingClient(value as object, counter);
      }
      return value;
    },
  }) as T;
}

type ConvergeImpl = (
  tx: Prisma.TransactionClient,
  input: ConvergeProductInput,
) => Promise<ConvergeProductResult>;

interface RunOutcome {
  label: string;
  result: ConvergeProductResult;
  queryCount: number;
  durationMs: number;
  snapshot: Snapshot;
}

// ============================================================
// 快照
// ============================================================

interface Snapshot {
  altTarget: Record<string, unknown>[];
  imageUsage: Record<string, unknown>[];
  altCandidate: Record<string, unknown>[];
  projection: Record<string, unknown>[];
  altDraft: Record<string, unknown>[];
  decorativeMark: Record<string, unknown>[];
}

interface SnapshotContext {
  runStart: number;
  scanJobId: string;
  shopId: string;
  targetKeyById: Map<string, string>;
  candidateKeyById: Map<string, string>;
}

function normalizeDate(value: Date | null | undefined, ctx: SnapshotContext): string | null {
  if (!value) {
    return null;
  }
  const drift = Math.abs(value.getTime() - ctx.runStart);
  return drift < 10 * 60 * 1000 ? "<NOW>" : value.toISOString();
}

function normalizeJobId(value: string | null | undefined, ctx: SnapshotContext): string | null {
  if (!value) {
    return null;
  }
  return value === ctx.scanJobId ? "<JOB>" : value;
}

async function takeSnapshot(ctx: SnapshotContext): Promise<Snapshot> {
  const [targets, usages, candidates, projections, drafts, marks] = await Promise.all([
    prisma.altTarget.findMany({ where: { shopId: ctx.shopId } }),
    prisma.imageUsage.findMany({ where: { shopId: ctx.shopId } }),
    prisma.altCandidate.findMany({ where: { shopId: ctx.shopId } }),
    prisma.candidateGroupProjection.findMany({ where: { shopId: ctx.shopId } }),
    prisma.altDraft.findMany({ where: { shopId: ctx.shopId } }),
    prisma.decorativeMark.findMany({ where: { shopId: ctx.shopId } }),
  ]);

  return {
    altTarget: targets
      .map((row) => ({
        key: `${row.altPlane}|${row.writeTargetId}|${row.locale}`,
        displayTitle: row.displayTitle,
        displayHandle: row.displayHandle,
        previewUrl: row.previewUrl,
        currentAltText: row.currentAltText,
        currentAltEmpty: row.currentAltEmpty,
        lastPublishedScanJobId: normalizeJobId(row.lastPublishedScanJobId, ctx),
        lastSeenAt: normalizeDate(row.lastSeenAt, ctx),
        presentStatus: row.presentStatus,
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    imageUsage: usages
      .map((row) => ({
        key: `${ctx.targetKeyById.get(row.altTargetId) ?? `?${row.altTargetId}`}|${row.usageType}|${row.usageId}`,
        title: row.title,
        handle: row.handle,
        positionIndex: row.positionIndex,
        lastPublishedScanJobId: normalizeJobId(row.lastPublishedScanJobId, ctx),
        lastSeenAt: normalizeDate(row.lastSeenAt, ctx),
        lastSeenScanJobId: normalizeJobId(row.lastSeenScanJobId, ctx),
        presentStatus: row.presentStatus,
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    altCandidate: candidates
      .map((row) => ({
        key: ctx.targetKeyById.get(row.altTargetId) ?? `?${row.altTargetId}`,
        status: row.status,
        missingReason: row.missingReason,
        riskFlags: JSON.stringify(row.riskFlags),
        firstSeenAt: normalizeDate(row.firstSeenAt, ctx),
        lastSeenAt: normalizeDate(row.lastSeenAt, ctx),
        lastSeenScanJobId: normalizeJobId(row.lastSeenScanJobId, ctx),
        writtenAt: normalizeDate(row.writtenAt, ctx),
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    projection: projections
      .map((row) => ({
        key: `${ctx.candidateKeyById.get(row.altCandidateId) ?? `?${row.altCandidateId}`}|${row.groupType}`,
        altTargetKey: ctx.targetKeyById.get(row.altTargetId) ?? `?${row.altTargetId}`,
        primaryUsageType: row.primaryUsageType,
        primaryUsageId: row.primaryUsageId,
        primaryTitle: row.primaryTitle,
        primaryHandle: row.primaryHandle,
        primaryPositionIndex: row.primaryPositionIndex,
        additionalUsageCount: row.additionalUsageCount,
        usageCountPresent: row.usageCountPresent,
        impactScopeSummary: JSON.stringify(row.impactScopeSummary),
        lastPublishedScanJobId: normalizeJobId(row.lastPublishedScanJobId, ctx),
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    altDraft: drafts
      .map((row) => ({
        key: ctx.candidateKeyById.get(row.altCandidateId) ?? `?${row.altCandidateId}`,
        modelUsed: row.modelUsed,
        generatedText: row.generatedText,
        finalText: row.finalText,
        expiresAt: normalizeDate(row.expiresAt, ctx),
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
    decorativeMark: marks
      .map((row) => ({
        key: ctx.targetKeyById.get(row.altTargetId) ?? `?${row.altTargetId}`,
        isActive: row.isActive,
        markedAt: normalizeDate(row.markedAt, ctx),
        unmarkedAt: normalizeDate(row.unmarkedAt, ctx),
        updatedAt: normalizeDate(row.updatedAt, ctx),
      }))
      .sort((left, right) => left.key.localeCompare(right.key)),
  };
}

// ============================================================
// 播种 / 清理
// ============================================================

async function resetShop(): Promise<void> {
  const existing = await prisma.shop.findUnique({ where: { shopDomain: SHOP_DOMAIN }, select: { id: true } });
  if (existing) {
    await prisma.shop.delete({ where: { id: existing.id } });
  }
}

async function seed(now: Date): Promise<{ shopId: string; scanJobId: string }> {
  const shop = await prisma.shop.create({
    data: {
      shopDomain: SHOP_DOMAIN,
      accessTokenEncrypted: "verify-encrypted",
      accessTokenNonce: "verify-nonce",
      accessTokenTag: "verify-tag",
    },
    select: { id: true },
  });

  const scanJob = await prisma.scanJob.create({
    data: {
      shopId: shop.id,
      status: ScanJobStatus.SUCCESS,
      scopeFlags: { PRODUCT_MEDIA: true },
      noticeVersion: "verify-v1",
      successfulResourceTypes: ["PRODUCT_MEDIA"],
      finishedAt: SEED_OLD,
    },
    select: { id: true },
  });

  await prisma.shop.update({
    where: { id: shop.id },
    data: { lastPublishedScanJobId: scanJob.id, lastPublishedAt: SEED_OLD },
  });

  const scenarios = buildScenarios();

  // alt_target
  const targetRows = scenarios
    .filter((scenario) => scenario.existingTarget)
    .map((scenario) => ({
      shopId: shop.id,
      altPlane: AltPlane.FILE_ALT,
      writeTargetId: scenario.gid,
      locale: "default",
      displayTitle: scenario.existingTarget?.displayTitle ?? null,
      displayHandle: scenario.existingTarget?.displayHandle ?? null,
      previewUrl: `https://seed.local/${scenario.gid.split("/").pop()}.png`,
      currentAltText: scenario.existingTarget?.currentAltText ?? null,
      currentAltEmpty: scenario.existingTarget?.currentAltEmpty ?? true,
      lastPublishedScanJobId: scanJob.id,
      lastSeenAt: SEED_OLD,
      presentStatus: scenario.existingTarget?.presentStatus ?? PresentStatus.PRESENT,
      createdAt: SEED_OLD,
      updatedAt: SEED_OLD,
    }));

  if (targetRows.length > 0) {
    await prisma.altTarget.createMany({ data: targetRows });
  }

  const createdTargets = await prisma.altTarget.findMany({
    where: { shopId: shop.id },
    select: { id: true, writeTargetId: true },
  });
  const targetIdByGid = new Map(createdTargets.map((row) => [row.writeTargetId, row.id]));

  // image_usage
  const usageRows: Prisma.ImageUsageCreateManyInput[] = [];
  for (const scenario of scenarios) {
    const targetId = targetIdByGid.get(scenario.gid);
    if (!targetId) {
      continue;
    }
    if (scenario.existingUsage) {
      usageRows.push({
        shopId: shop.id,
        altTargetId: targetId,
        usageType: ImageUsageType.PRODUCT,
        usageId: PRODUCT_ID,
        title: scenario.existingUsage.title,
        handle: scenario.existingUsage.handle,
        positionIndex: scenario.existingUsage.positionIndex,
        lastPublishedScanJobId: scanJob.id,
        lastSeenAt: SEED_OLD,
        lastSeenScanJobId: scanJob.id,
        presentStatus: scenario.existingUsage.presentStatus,
        createdAt: SEED_OLD,
        updatedAt: SEED_OLD,
      });
    }
    if (scenario.otherProductUsage) {
      usageRows.push({
        shopId: shop.id,
        altTargetId: targetId,
        usageType: ImageUsageType.PRODUCT,
        usageId: OTHER_PRODUCT_ID,
        title: "other-product",
        handle: "other-product",
        positionIndex: 1,
        lastPublishedScanJobId: scanJob.id,
        lastSeenAt: SEED_OLD,
        lastSeenScanJobId: scanJob.id,
        presentStatus: scenario.otherProductUsage.presentStatus,
        createdAt: SEED_OLD,
        updatedAt: SEED_OLD,
      });
    }
  }
  if (usageRows.length > 0) {
    await prisma.imageUsage.createMany({ data: usageRows });
  }

  // alt_candidate
  const candidateRows = scenarios
    .filter((scenario) => scenario.candidate)
    .map((scenario) => ({
      shopId: shop.id,
      altTargetId: targetIdByGid.get(scenario.gid) as string,
      status: scenario.candidate?.status ?? AltCandidateStatus.INITIAL,
      missingReason: scenario.candidate?.missingReason ?? null,
      riskFlags: [] as Prisma.InputJsonValue,
      firstSeenAt: SEED_OLD,
      lastSeenAt: SEED_OLD,
      lastSeenScanJobId: scanJob.id,
      writtenAt: scenario.candidate?.writtenAt ?? null,
      errorCode: scenario.candidate?.errorCode ?? null,
      createdAt: SEED_OLD,
      updatedAt: SEED_OLD,
    }));
  if (candidateRows.length > 0) {
    await prisma.altCandidate.createMany({ data: candidateRows });
  }

  const createdCandidates = await prisma.altCandidate.findMany({
    where: { shopId: shop.id },
    select: { id: true, altTargetId: true },
  });
  const candidateIdByTargetId = new Map(createdCandidates.map((row) => [row.altTargetId, row.id]));

  // alt_draft / decorative_mark / candidate_group_projection
  const draftRows: Prisma.AltDraftCreateManyInput[] = [];
  const markRows: Prisma.DecorativeMarkCreateManyInput[] = [];
  const projectionRows: Prisma.CandidateGroupProjectionCreateManyInput[] = [];

  for (const scenario of scenarios) {
    const targetId = targetIdByGid.get(scenario.gid);
    if (!targetId) {
      continue;
    }
    const candidateId = candidateIdByTargetId.get(targetId);

    if (scenario.draft && candidateId) {
      draftRows.push({
        shopId: shop.id,
        altCandidateId: candidateId,
        modelUsed: "verify-model",
        contextMode: "RESOURCE_SPECIFIC",
        contextSnapshot: { seed: scenario.gid },
        generatedText: `generated-${scenario.gid.split("/").pop()}`,
        finalText: scenario.draft.finalText,
        expiresAt: scenario.draft.expiresAt,
        createdAt: SEED_OLD,
        updatedAt: SEED_OLD,
      });
    }

    if (scenario.mark) {
      markRows.push({
        shopId: shop.id,
        altTargetId: targetId,
        isActive: scenario.mark.isActive,
        markedAt: SEED_OLD,
        createdAt: SEED_OLD,
        updatedAt: SEED_OLD,
      });
    }

    if (scenario.projection && candidateId) {
      projectionRows.push({
        shopId: shop.id,
        groupType: scenario.projection.groupType,
        altCandidateId: candidateId,
        altTargetId: targetId,
        primaryUsageType: scenario.projection.primaryUsageType,
        primaryUsageId: scenario.projection.primaryUsageId,
        primaryTitle: scenario.projection.primaryTitle,
        primaryHandle: scenario.projection.primaryHandle,
        primaryPositionIndex: scenario.projection.primaryPositionIndex,
        additionalUsageCount: scenario.projection.additionalUsageCount,
        usageCountPresent: scenario.projection.usageCountPresent,
        impactScopeSummary: scenario.projection.impactScopeSummary,
        lastPublishedScanJobId: scanJob.id,
        createdAt: SEED_OLD,
        updatedAt: SEED_OLD,
      });
    }
  }

  if (draftRows.length > 0) {
    await prisma.altDraft.createMany({ data: draftRows });
  }
  if (markRows.length > 0) {
    await prisma.decorativeMark.createMany({ data: markRows });
  }
  if (projectionRows.length > 0) {
    await prisma.candidateGroupProjection.createMany({ data: projectionRows });
  }

  console.log(
    `[seed] shop=${shop.id} job=${scanJob.id} targets=${targetRows.length} usages=${usageRows.length} ` +
      `candidates=${candidateRows.length} drafts=${draftRows.length} marks=${markRows.length} projections=${projectionRows.length} (seedAt=${now.toISOString()})`,
  );

  return { shopId: shop.id, scanJobId: scanJob.id };
}

function buildMediaImages(imageLimit?: number): ConvergeMediaImage[] {
  const images = buildScenarios()
    .filter((scenario) => scenario.gid !== STALE_ONLY_GID && scenario.gid !== STALE_SHARED_GID)
    .map((scenario) => ({
      id: scenario.gid,
      alt: scenario.inputAlt,
      url: `https://input.local/${scenario.gid.split("/").pop()}.png`,
      ...(scenario.inputPositionIndex !== undefined
        ? { positionIndex: scenario.inputPositionIndex }
        : {}),
    }));

  return typeof imageLimit === "number" ? images.slice(0, imageLimit) : images;
}

// ============================================================
// 单轮执行
// ============================================================

async function runOnce(params: {
  label: string;
  impl: ConvergeImpl;
  withMeta: boolean;
  imageLimit?: number;
  emptyMedia?: boolean;
}): Promise<RunOutcome> {
  await resetShop();
  const runStart = Date.now();
  const { shopId, scanJobId } = await seed(new Date(runStart));

  const input: ConvergeProductInput = {
    shopId,
    productId: PRODUCT_ID,
    mediaImages: params.emptyMedia ? [] : buildMediaImages(params.imageLimit),
    ...(params.withMeta
      ? { productTitle: "商品标题 A", productHandle: "商品-handle-a" }
      : {}),
  };

  const counter: QueryCounter = { count: 0 };
  const startedAt = Date.now();
  const result = await prisma.$transaction(
    async (tx) => {
      const counted = countingClient(tx, counter);
      return params.impl(counted, input);
    },
    { timeout: TIMEOUT_MS, maxWait: 30_000 },
  );
  const durationMs = Date.now() - startedAt;

  const targets = await prisma.altTarget.findMany({
    where: { shopId },
    select: { id: true, altPlane: true, writeTargetId: true, locale: true },
  });
  const targetKeyById = new Map(
    targets.map((row) => [row.id, `${row.altPlane}|${row.writeTargetId}|${row.locale}`]),
  );

  const candidates = await prisma.altCandidate.findMany({
    where: { shopId },
    select: { id: true, altTargetId: true },
  });
  const candidateKeyById = new Map(
    candidates.map((row) => [row.id, targetKeyById.get(row.altTargetId) ?? `?${row.altTargetId}`]),
  );

  const snapshot = await takeSnapshot({
    runStart,
    scanJobId,
    shopId,
    targetKeyById,
    candidateKeyById,
  });

  console.log(
    `[run] ${params.label}: calls=${counter.count} durationMs=${durationMs} result=${JSON.stringify(result)}`,
  );

  return { label: params.label, result, queryCount: counter.count, durationMs, snapshot };
}

// ============================================================
// 差异比较
// ============================================================

function diffObjects(
  left: unknown,
  right: unknown,
  path: string,
  out: string[],
): void {
  if (left === right) {
    return;
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    out.push(`${path}: legacy=${JSON.stringify(left)} new=${JSON.stringify(right)}`);
    return;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  for (const key of keys) {
    diffObjects(leftRecord[key], rightRecord[key], `${path}.${key}`, out);
  }
}

function compareSnapshots(legacy: Snapshot, modern: Snapshot, title: string): string[] {
  const diffs: string[] = [];

  const countLine = (Object.keys(legacy) as Array<keyof Snapshot>)
    .map((table) => `${table}=${legacy[table].length}`)
    .join(" / ");
  console.log(`[snapshot] ${title}: ${countLine}（含 <NOW> 归一化时间戳）`);

  for (const table of Object.keys(legacy) as Array<keyof Snapshot>) {
    const legacyRows = legacy[table];
    const modernRows = modern[table];
    if (legacyRows.length !== modernRows.length) {
      diffs.push(`${table}: 行数不一致 legacy=${legacyRows.length} new=${modernRows.length}`);
    }
    const modernByKey = new Map(modernRows.map((row) => [String(row.key ?? row.id), row]));
    for (const legacyRow of legacyRows) {
      const key = String(legacyRow.key ?? legacyRow.id);
      const modernRow = modernByKey.get(key);
      if (!modernRow) {
        diffs.push(`${table}[${key}]: 仅 legacy 存在`);
        continue;
      }
      diffObjects(legacyRow, modernRow, `${table}[${key}]`, diffs);
    }
    const legacyKeys = new Set(legacyRows.map((row) => String(row.key ?? row.id)));
    for (const modernRow of modernRows) {
      const key = String(modernRow.key ?? modernRow.id);
      if (!legacyKeys.has(key)) {
        diffs.push(`${table}[${key}]: 仅 new 存在`);
      }
    }
  }

  console.log(
    diffs.length === 0
      ? `[compare] ${title}: 全表快照完全一致 ✅`
      : `[compare] ${title}: 发现 ${diffs.length} 处差异 ❌\n  ${diffs.slice(0, 40).join("\n  ")}`,
  );
  return diffs;
}

function compareResult(legacy: RunOutcome, modern: RunOutcome, title: string): string[] {
  const diffs: string[] = [];
  for (const key of Object.keys(legacy.result) as Array<keyof ConvergeProductResult>) {
    if (legacy.result[key] !== modern.result[key]) {
      diffs.push(`${title}.result.${key}: legacy=${legacy.result[key]} new=${modern.result[key]}`);
    }
  }
  return diffs;
}

// ============================================================
// main
// ============================================================

async function main(): Promise<void> {
  // 顺序跑：四个 run 各自重置并重新播种同一份种子，互不污染
  const legacyWithMeta = await runOnce({ label: "legacy/meta", impl: convergeProductLegacy, withMeta: true });
  const modernWithMeta = await runOnce({ label: "new/meta", impl: convergeProduct, withMeta: true });
  const legacyNoMeta = await runOnce({ label: "legacy/no-meta", impl: convergeProductLegacy, withMeta: false });
  const modernNoMeta = await runOnce({ label: "new/no-meta", impl: convergeProduct, withMeta: false });

  // 规模对照：媒体列表只取前 50 张，验证「往返次数与图片数解耦」
  const legacyScale = await runOnce({
    label: "legacy/scale-50",
    impl: convergeProductLegacy,
    withMeta: true,
    imageLimit: 50,
  });
  const modernScale = await runOnce({
    label: "new/scale-50",
    impl: convergeProduct,
    withMeta: true,
    imageLimit: 50,
  });

  // 空媒体列表：products/delete 与 publish 缺席商品 sweep 走的就是这条路
  const legacyEmpty = await runOnce({
    label: "legacy/empty-media",
    impl: convergeProductLegacy,
    withMeta: false,
    emptyMedia: true,
  });
  const modernEmpty = await runOnce({
    label: "new/empty-media",
    impl: convergeProduct,
    withMeta: false,
    emptyMedia: true,
  });

  const allDiffs = [
    ...compareResult(legacyWithMeta, modernWithMeta, "with-meta"),
    ...compareResult(legacyNoMeta, modernNoMeta, "no-meta"),
    ...compareResult(legacyEmpty, modernEmpty, "empty-media"),
    ...compareSnapshots(legacyWithMeta.snapshot, modernWithMeta.snapshot, "带商品元数据"),
    ...compareSnapshots(legacyNoMeta.snapshot, modernNoMeta.snapshot, "缺省商品元数据"),
    ...compareSnapshots(legacyEmpty.snapshot, modernEmpty.snapshot, "空媒体列表"),
  ];

  console.log(
    [
      "[summary]",
      `  193 图往返次数: legacy=${legacyWithMeta.queryCount} / new=${modernWithMeta.queryCount}`,
      `  193 图墙钟耗时: legacy=${legacyWithMeta.durationMs}ms / new=${modernWithMeta.durationMs}ms`,
      `  50 图往返次数:  legacy=${legacyScale.queryCount} / new=${modernScale.queryCount}`,
      `  空媒体往返次数: legacy=${legacyEmpty.queryCount} / new=${modernEmpty.queryCount}`,
      `  返回计数: legacy=${JSON.stringify(legacyWithMeta.result)}`,
      `            new   =${JSON.stringify(modernWithMeta.result)}`,
      `  结论: ${allDiffs.length === 0 ? "等价（0 差异）" : `${allDiffs.length} 处差异`}`,
    ].join("\n"),
  );

  await resetShop();
  console.log("[cleanup] 已删除对照实验店铺（级联清理 alt_target / image_usage / ...）");

  if (allDiffs.length > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error("[fatal]", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
