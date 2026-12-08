/**
 * File: scripts/perf/seed-store-media.mjs
 * Purpose: 把店铺里指定 handle 前缀的压测商品，用 Admin API 补齐到每商品固定图片数。
 *
 * 为什么不用 CSV 导入：2026-12-08 实测，5000 行 / 5000 图的 CSV 导入只落地 1185 张
 * （全部 READY、无失败空壳，创建集中在 2 分 25 秒后停止），而同样的 placehold.co
 * 源改用 Admin API 单商品一次挂 200 张，15 秒内 200/200 READY。即瓶颈在 CSV 导入的
 * 批量行为，不在图片来源。故压测数据改由 API 灌。
 *
 * 为什么是 .mjs 而不是 .ts：本脚本必须在 Railway 生产容器内执行（offline session 的
 * accessToken 只存在于生产库），容器里只有 node + pg，没有 tsx / typescript。
 *
 * 用法（在容器内 /app 下）:
 *   node scripts/perf/seed-store-media.mjs --prefix perf5k2- --images-per-product 200 --dry-run
 *   node scripts/perf/seed-store-media.mjs --prefix perf5k2- --images-per-product 200
 *   node scripts/perf/seed-store-media.mjs --prefix perf5k2- --handle perf5k2-0001 --images-per-product 200
 *
 * 幂等：每次都按「当前 mediaCount → 目标值」计算缺口，重复执行只会补差，不会超挂。
 */
import { Client } from "pg";

const API_VERSION = "2026-04";
const MAX_MEDIA_PER_CALL = 250;

/** 占位图背景色轮转，保证补进来的图与存量图内容不同 */
const COLORS = ["2E86C1", "27AE60", "8E44AD", "D35400", "16A085", "C0392B", "2C3E50", "F39C12", "7F8C8D", "B03A2E"];

function parseArgs(argv) {
  const map = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) throw new Error(`参数格式错误: ${key}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      map.set(key.slice(2), "true");
    } else {
      map.set(key.slice(2), next);
      i += 1;
    }
  }
  return {
    prefix: map.get("prefix") ?? "perf5k2-",
    handle: map.get("handle") ?? null,
    imagesPerProduct: Number(map.get("images-per-product") ?? "200"),
    imageHost: map.get("image-host") ?? "placehold.co",
    dryRun: map.get("dry-run") === "true",
    /** 补图 URL 的序号段，避免与 CSV 批次（-iN）撞 URL */
    fillTag: map.get("fill-tag") ?? "g",
  };
}

async function resolveShopToken() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const { rows } = await client.query(
    `select shop, "accessToken" from "Session" where "isOnline" = false order by "updatedAt" desc limit 1`,
  );
  await client.end();
  if (rows.length === 0) throw new Error("生产库里没有 offline session，无法取 Admin API token");
  return rows[0];
}

function createClient({ shop, accessToken }) {
  return async function gql(query, variables) {
    const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": accessToken },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) throw new Error(`GraphQL 错误: ${JSON.stringify(json.errors)}`);
    if (json.data?.errors) throw new Error(`GraphQL 业务错误: ${JSON.stringify(json.data.errors)}`);
    return json.data;
  };
}

/** 列出目标商品（handle + 当前 mediaCount + media id 列表用于去重校验） */
async function listProducts(gql, { prefix, handle }) {
  const collected = [];
  let cursor = null;
  for (let page = 0; page < 40; page += 1) {
    const data = await gql(
      `query ($cursor: String) {
        products(first: 100, after: $cursor, query: "vendor:PerfTest") {
          pageInfo { hasNextPage endCursor }
          nodes { id handle mediaCount { count } }
        }
      }`,
      { cursor },
    );
    for (const node of data.products.nodes) {
      if (!node.handle.startsWith(prefix)) continue;
      if (handle && node.handle !== handle) continue;
      collected.push({ id: node.id, handle: node.handle, mediaCount: node.mediaCount.count });
    }
    if (!data.products.pageInfo.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }
  collected.sort((a, b) => a.handle.localeCompare(b.handle));
  return collected;
}

/** 追加 media（单次上限 250），返回 userErrors */
async function appendMedia(gql, productId, media) {
  const data = await gql(
    `mutation ($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
      productUpdate(product: $product, media: $media) {
        product { id mediaCount { count } }
        userErrors { field message }
      }
    }`,
    { product: { id: productId }, media },
  );
  return data.productUpdate;
}

async function readMediaStatus(gql, productId) {
  const data = await gql(
    `query ($id: ID!) {
      product(id: $id) {
        mediaCount { count }
        media(first: 250) { nodes { ... on MediaImage { id status image { url } } } }
      }
    }`,
    { id: productId },
  );
  return data.product;
}

/** 轮询直到全部 READY 或超时 */
async function waitReady(gql, productId, expected, timeoutMs) {
  const startedAt = Date.now();
  let last = null;
  while (Date.now() - startedAt < timeoutMs) {
    const product = await readMediaStatus(gql, productId);
    const nodes = product.media.nodes;
    const ready = nodes.filter((n) => n.status === "READY").length;
    const failed = nodes.filter((n) => n.status === "FAILED").length;
    last = { mediaCount: product.mediaCount.count, returned: nodes.length, ready, failed };
    if (last.mediaCount >= expected && ready + failed >= expected) return last;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return last;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!Number.isInteger(options.imagesPerProduct) || options.imagesPerProduct <= 0) {
    throw new Error(`--images-per-product 非法: ${options.imagesPerProduct}`);
  }

  const session = await resolveShopToken();
  const gql = createClient(session);
  const products = await listProducts(gql, options);

  if (products.length === 0) throw new Error(`没有匹配前缀 ${options.prefix} 的 PerfTest 商品`);

  const plan = products.map((p) => ({
    handle: p.handle,
    id: p.id,
    before: p.mediaCount,
    deficit: Math.max(0, options.imagesPerProduct - p.mediaCount),
  }));

  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          shop: session.shop,
          dryRun: true,
          products: plan.length,
          totalBefore: plan.reduce((s, p) => s + p.before, 0),
          totalDeficit: plan.reduce((s, p) => s + p.deficit, 0),
          plan,
        },
        null,
        2,
      ),
    );
    return;
  }

  const results = [];
  for (const item of plan) {
    if (item.deficit === 0) {
      results.push({ handle: item.handle, before: item.before, added: 0, after: item.before, note: "已达标" });
      continue;
    }

    /** 一次调用最多 250，这里按上限切片（本场景缺口 ≤ 200，通常一次到位） */
    let added = 0;
    const chunks = [];
    for (let i = 0; i < item.deficit; i += MAX_MEDIA_PER_CALL) {
      chunks.push(Math.min(MAX_MEDIA_PER_CALL, item.deficit - i));
    }

    let offset = 0;
    for (const size of chunks) {
      const media = [];
      for (let i = 0; i < size; i += 1) {
        const seq = offset + i + 1;
        const color = COLORS[seq % COLORS.length];
        const text = encodeURIComponent(`${item.handle}-${options.fillTag}${seq}`);
        media.push({
          originalSource: `https://${options.imageHost}/1200x1200/${color}/FFFFFF.png?text=${text}`,
          mediaContentType: "IMAGE",
        });
      }
      const outcome = await appendMedia(gql, item.id, media);
      if (outcome.userErrors.length > 0) {
        throw new Error(`${item.handle} 追加 media 失败: ${JSON.stringify(outcome.userErrors)}`);
      }
      added += size;
      offset += size;
      await new Promise((r) => setTimeout(r, 400));
    }

    const settled = await waitReady(gql, item.id, options.imagesPerProduct, 180_000);
    results.push({
      handle: item.handle,
      before: item.before,
      added,
      after: settled?.mediaCount ?? null,
      ready: settled?.ready ?? null,
      failed: settled?.failed ?? null,
    });
  }

  const summary = {
    shop: session.shop,
    prefix: options.prefix,
    imagesPerProduct: options.imagesPerProduct,
    products: results.length,
    totalBefore: results.reduce((s, r) => s + r.before, 0),
    totalAdded: results.reduce((s, r) => s + r.added, 0),
    totalAfter: results.reduce((s, r) => s + (r.after ?? 0), 0),
    totalFailed: results.reduce((s, r) => s + (r.failed ?? 0), 0),
    shortOf: results.filter((r) => r.after !== options.imagesPerProduct).map((r) => `${r.handle}=${r.after}`),
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error("[seed-store-media] 失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
