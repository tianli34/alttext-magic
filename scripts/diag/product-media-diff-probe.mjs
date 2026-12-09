/**
 * File: scripts/diag/product-media-diff-probe.mjs
 * Purpose: 诊断「同一个商品在没有任何人工/App 编辑的情况下，Shopify 仍持续推送
 *          products/update」的真实原因。
 *
 * 设计（避免触发 GraphQL 限流）：
 *   - 观测对象：该店铺近 3 小时收到过 products/update 的全部商品（动态从 DB 取）
 *   - 每轮对全部商品做「轻查询」：updatedAt / status / title / mediaCount / variantsCount
 *   - 仅当某商品 updatedAt 变化时，才记录该轮的商品级字段差异；
 *     若该商品同时属于 MEDIA_TRACKED（前若干个），再拉全量 media 与上次快照逐字段 diff
 *   - 同时统计这些商品在 DB 中最近 90 秒收到的 webhook 条数 / payload.updated_at
 *
 * 关键判据：
 *   - updatedAt 变 + 商品级字段无变化 + media 无 diff  → 变化来自系统内部字段（媒体处理等）
 *   - updatedAt 变 + media 有 diff                     → 变化来自 media（看 alt/status/preview）
 *   - updatedAt 不变 但收到 webhook                    → 事件是重投/延迟，不是新的商品变更
 *
 * 必须在生产容器内运行（offline token 只在生产库的 Session 表）：
 *   1. 传脚本   Get-Content -Raw .\scripts\diag\product-media-diff-probe.mjs |
 *               npx --yes @railway/cli ssh 'cat > /app/_probe_media_diff.mjs'
 *   2. 运行     npx --yes @railway/cli ssh 'cd /app && node --import file:///app/scripts/esm-resolve-hook.mjs _probe_media_diff.mjs 600'
 *   3. 清理     npx --yes @railway/cli ssh 'rm -f /app/_probe_media_diff.mjs'
 *
 * 用法: node _probe_media_diff.mjs [持续秒数，默认 600]
 */
import { Client } from "pg";
import { getOfflineAccessTokenByShopId } from "file:///app/dist-worker/server/shopify/offline-admin.server.js";

/** 目标店铺内部 ID（magic-ai-test-01） */
const SHOP_ID = "969aa3bd-cc00-4beb-b588-e67322958f90";
/** 总时长（秒），默认 10 分钟 */
const DURATION_SEC = Number(process.argv[2] ?? 600);
/** 轻查询采样间隔（毫秒） */
const INTERVAL_MS = 10_000;
/** 轻查询并发度 */
const CONCURRENCY = 8;
/** 做全量 media diff 的商品数量（取最近最活跃的前 N 个） */
const MEDIA_TRACK_LIMIT = 8;
/** media 单页条数 */
const MEDIA_PAGE_SIZE = 125;

const LIGHT_QUERY = `query($id: ID!) {
  product(id: $id) {
    id
    updatedAt
    status
    title
    mediaCount { count }
    variantsCount { count }
  }
}`;

const MEDIA_QUERY = `query($id: ID!, $cursor: String) {
  product(id: $id) {
    media(first: ${MEDIA_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        alt
        mediaContentType
        status
        createdAt
        preview { image { url } }
      }
    }
  }
}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 输出一行带北京时间戳的日志 */
function out(message) {
  const ts = new Date().toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
  console.log(`[${ts}] ${message}`);
}

const shortId = (gid) => gid.split("/").pop();

/**
 * 带限流重试的并发映射。
 * Shopify GraphQL 被限流时返回 errors[].extensions.code === "THROTTLED"，等待后重试。
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function main() {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();

  // 观测对象：近 3 小时有 products/update 的商品，按事件数降序
  const { rows: productRows } = await db.query(
    `select resource_id, count(*)::int as cnt, max(received_at) as last
       from webhook_events
      where topic = 'PRODUCTS_UPDATE'
        and resource_id is not null
        and received_at > now() - interval '3 hours'
      group by resource_id
      order by last desc
      limit 80`,
  );
  const PRODUCT_GIDS = productRows.map((r) => r.resource_id);
  const MEDIA_TRACKED = new Set(PRODUCT_GIDS.slice(0, MEDIA_TRACK_LIMIT));

  const { shopDomain, accessToken } = await getOfflineAccessTokenByShopId(SHOP_ID);
  const endpoint = `https://${shopDomain}/admin/api/2026-07/graphql.json`;

  out(
    `probe start: products=${PRODUCT_GIDS.length} mediaTracked=${MEDIA_TRACKED.size} duration=${DURATION_SEC}s interval=${INTERVAL_MS}ms`,
  );

  async function gql(query, variables, attempt = 1) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json();
    const throttled =
      res.status === 429 ||
      (Array.isArray(body.errors) &&
        body.errors.some((e) => e?.extensions?.code === "THROTTLED"));
    if (throttled && attempt <= 4) {
      await sleep(1500 * attempt);
      return gql(query, variables, attempt + 1);
    }
    if (!res.ok || body.errors) {
      throw new Error(`graphql ${res.status}: ${JSON.stringify(body.errors).slice(0, 300)}`);
    }
    return body.data.product;
  }

  const lightQuery = (gid) => gql(LIGHT_QUERY, { id: gid });

  async function mediaSnapshot(gid) {
    let cursor = null;
    const media = [];
    for (let page = 0; page < 6; page += 1) {
      const product = await gql(MEDIA_QUERY, { id: gid, cursor });
      media.push(...product.media.nodes);
      if (!product.media.pageInfo.hasNextPage) break;
      cursor = product.media.pageInfo.endCursor;
    }
    return media;
  }

  function diffMedia(prevMedia, nextMedia) {
    const prevMap = new Map(prevMedia.map((m) => [m.id, m]));
    const nextMap = new Map(nextMedia.map((m) => [m.id, m]));
    const added = [];
    const removed = [];
    const changed = [];
    for (const [id, m] of nextMap) {
      const before = prevMap.get(id);
      if (!before) {
        added.push(id);
        continue;
      }
      const deltas = [];
      if (before.alt !== m.alt) {
        deltas.push(`alt: ${JSON.stringify(before.alt)} → ${JSON.stringify(m.alt)}`);
      }
      if (before.status !== m.status) deltas.push(`status: ${before.status} → ${m.status}`);
      if (before.mediaContentType !== m.mediaContentType) {
        deltas.push(`type: ${before.mediaContentType} → ${m.mediaContentType}`);
      }
      if ((before.preview?.image?.url ?? null) !== (m.preview?.image?.url ?? null)) {
        deltas.push("preview.url changed");
      }
      if (deltas.length > 0) changed.push({ id, deltas });
    }
    for (const id of prevMap.keys()) {
      if (!nextMap.has(id)) removed.push(id);
    }
    return { added, removed, changed };
  }

  // 轻基线（全部商品）
  const lightState = new Map();
  await mapLimit(PRODUCT_GIDS, CONCURRENCY, async (gid) => {
    const light = await lightQuery(gid);
    lightState.set(gid, light);
  });
  const sample = PRODUCT_GIDS.slice(0, 3).map((gid) => {
    const l = lightState.get(gid);
    return `${shortId(gid)}(${l?.updatedAt})`;
  });
  out(`light baseline done: ${PRODUCT_GIDS.length} products, sample ${sample.join(", ")}`);

  // media 基线（仅跟踪商品）
  const mediaState = new Map();
  for (const gid of MEDIA_TRACKED) {
    const media = await mediaSnapshot(gid);
    mediaState.set(gid, media);
    out(`media baseline ${shortId(gid)}: fetched=${media.length}`);
  }

  const startedAt = Date.now();
  let round = 0;
  const summary = {
    updatedAtChanges: 0,
    mediaChanges: 0,
    fieldChanges: 0,
    webhookCount: 0,
    hookWithoutUpdate: 0,
    errors: 0,
  };

  while (Date.now() - startedAt < DURATION_SEC * 1000) {
    await sleep(INTERVAL_MS);
    round += 1;

    try {
      // 最近 90 秒的 webhook（按商品）
      const { rows: hookRows } = await db.query(
        `select resource_id, count(*)::int as cnt,
                to_char(max(received_at) at time zone 'Asia/Shanghai','HH24:MI:SS') as last
           from webhook_events
          where resource_id = any($1::text[])
            and received_at > now() - interval '90 seconds'
          group by resource_id`,
        [PRODUCT_GIDS],
      );
      const hookMap = new Map(hookRows.map((h) => [h.resource_id, h]));
      summary.webhookCount += hookRows.reduce((acc, h) => acc + h.cnt, 0);

      const lines = [];
      let changedCount = 0;

      await mapLimit(PRODUCT_GIDS, CONCURRENCY, async (gid) => {
        const prev = lightState.get(gid);
        const light = await lightQuery(gid);
        const hook = hookMap.get(gid);

        if (light.updatedAt === prev.updatedAt) {
          if (hook) {
            summary.hookWithoutUpdate += 1;
            lines.push(`${shortId(gid)} 收到webhook(${hook.cnt}) 但 updatedAt 未变`);
          }
          return;
        }

        changedCount += 1;
        summary.updatedAtChanges += 1;

        const fieldDeltas = [];
        if (prev.status !== light.status) fieldDeltas.push(`status: ${prev.status} → ${light.status}`);
        if (prev.title !== light.title) fieldDeltas.push("title changed");
        if (prev.mediaCount.count !== light.mediaCount.count) {
          fieldDeltas.push(`mediaCount: ${prev.mediaCount.count} → ${light.mediaCount.count}`);
        }
        if (prev.variantsCount.count !== light.variantsCount.count) {
          fieldDeltas.push(`variantsCount: ${prev.variantsCount.count} → ${light.variantsCount.count}`);
        }
        if (fieldDeltas.length > 0) summary.fieldChanges += 1;

        let mediaDiffText = "not-tracked";
        if (MEDIA_TRACKED.has(gid)) {
          const media = await mediaSnapshot(gid);
          const d = diffMedia(mediaState.get(gid) ?? [], media);
          mediaState.set(gid, media);
          if (d.added.length + d.removed.length + d.changed.length > 0) {
            summary.mediaChanges += 1;
            mediaDiffText = `added:${d.added.length},removed:${d.removed.length},changed:${d.changed.length}`;
            for (const c of d.changed.slice(0, 2)) {
              mediaDiffText += ` | ${c.id}::${c.deltas.join("; ")}`;
            }
          } else {
            mediaDiffText = "none";
          }
        }

        lines.push(
          `${shortId(gid)} updatedAt ${prev.updatedAt} → ${light.updatedAt} ` +
            `| 商品字段=[${fieldDeltas.join("; ") || "none"}] | media=[${mediaDiffText}] | hook=${hook ? hook.cnt : 0}`,
        );

        lightState.set(gid, light);
      });

      out(
        `round ${round}: changed=${changedCount}` + (lines.length > 0 ? `\n  ${lines.join("\n  ")}` : ""),
      );
    } catch (err) {
      summary.errors += 1;
      out(`round ${round} ERROR: ${err.message}`);
    }
  }

  out(
    `probe done: rounds=${round} updatedAtChanges=${summary.updatedAtChanges} ` +
      `fieldChanges=${summary.fieldChanges} mediaChanged=${summary.mediaChanges} ` +
      `hookWithoutUpdate=${summary.hookWithoutUpdate} webhookSum=${summary.webhookCount} errors=${summary.errors}`,
  );
  await db.end();
}

main().catch((err) => {
  console.error("probe fatal:", err);
  process.exit(1);
});
