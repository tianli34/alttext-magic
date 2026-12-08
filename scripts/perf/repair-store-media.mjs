/**
 * File: scripts/perf/repair-store-media.mjs
 * Purpose: 修复压测商品里的 FAILED（无 url）媒体：删掉空壳 → 补同数量新图 → 校验。
 *
 * 背景（2026-12-08 实测）：
 *   - 5000 行 CSV 导入只落地 1185 张，之后停止；
 *   - 改用 Admin API 单商品挂 200 张，15 秒内 200/200 READY，说明图片源与 API 都正常；
 *   - 但连续灌 25 个商品（3815 张）时，从第 9 个商品起开始成批 FAILED，累计 982 张；
 *   - 失败后立刻再挂 20 张仍 20/20 READY ⇒ 是「短时间大量抓取」的瞬时压制，不是持续封禁。
 * 因此修复策略是「小批量 + 轮间退避 + 多轮重试」，直到每商品 FAILED 归零。
 *
 * 为什么用 fileDelete 删媒体：2026-04 已移除 productDeleteMedia，实测 fileDelete 可删
 * MediaImage（mediaCount 随之减一），是当前唯一可编程的删除通道。
 *
 * 用法（生产容器 /app 下）:
 *   node scripts/perf/repair-store-media.mjs --prefix perf5k2- --images-per-product 200
 *   node scripts/perf/repair-store-media.mjs --prefix perf5k2- --handle perf5k2-0023 \
 *     --images-per-product 200 --rounds 3 --pause-ms 8000
 */
import { Client } from "pg";

const API_VERSION = "2026-04";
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
    rounds: Number(map.get("rounds") ?? "4"),
    pauseMs: Number(map.get("pause-ms") ?? "8000"),
    imageHost: map.get("image-host") ?? "placehold.co",
    dryRun: map.get("dry-run") === "true",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function resolveShopToken() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const { rows } = await client.query(
    `select shop, "accessToken" from "Session" where "isOnline" = false order by "updatedAt" desc limit 1`,
  );
  await client.end();
  if (rows.length === 0) throw new Error("生产库里没有 offline session");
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
    return json.data;
  };
}

async function listProducts(gql, { prefix, handle }) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 40; page += 1) {
    const data = await gql(
      `query ($cursor: String) {
        products(first: 100, after: $cursor, query: "vendor:PerfTest") {
          pageInfo { hasNextPage endCursor }
          nodes { id handle }
        }
      }`,
      { cursor },
    );
    for (const node of data.products.nodes) {
      if (!node.handle.startsWith(prefix)) continue;
      if (handle && node.handle !== handle) continue;
      out.push({ id: node.id, handle: node.handle });
    }
    if (!data.products.pageInfo.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }
  out.sort((a, b) => a.handle.localeCompare(b.handle));
  return out;
}

async function readMedia(gql, productId) {
  const data = await gql(
    `query ($id: ID!) {
      product(id: $id) {
        mediaCount { count }
        media(first: 250) { nodes { ... on MediaImage { id status image { url } } } }
      }
    }`,
    { id: productId },
  );
  const nodes = data.product.media.nodes;
  return {
    mediaCount: data.product.mediaCount.count,
    nodes,
    ready: nodes.filter((n) => n.status === "READY").length,
    failedIds: nodes.filter((n) => n.status === "FAILED").map((n) => n.id),
    processing: nodes.filter((n) => n.status === "PROCESSING").length,
  };
}

async function deleteMedia(gql, ids) {
  const data = await gql(
    `mutation ($ids: [ID!]!) { fileDelete(fileIds: $ids) { deletedFileIds userErrors { field message } } }`,
    { ids },
  );
  return data.fileDelete;
}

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

/** 轮询到没有 PROCESSING 或超时 */
async function settle(gql, productId, timeoutMs) {
  const startedAt = Date.now();
  let state = await readMedia(gql, productId);
  while (state.processing > 0 && Date.now() - startedAt < timeoutMs) {
    await sleep(5000);
    state = await readMedia(gql, productId);
  }
  return state;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const session = await resolveShopToken();
  const gql = createClient(session);
  const products = await listProducts(gql, options);
  if (products.length === 0) throw new Error(`没有匹配前缀 ${options.prefix} 的商品`);

  if (options.dryRun) {
    const snapshot = [];
    for (const p of products) {
      const state = await readMedia(gql, p.id);
      snapshot.push({ handle: p.handle, mediaCount: state.mediaCount, ready: state.ready, failed: state.failedIds.length });
    }
    console.log(
      JSON.stringify(
        {
          shop: session.shop,
          dryRun: true,
          products: snapshot.length,
          totalMedia: snapshot.reduce((s, x) => s + x.mediaCount, 0),
          totalReady: snapshot.reduce((s, x) => s + x.ready, 0),
          totalFailed: snapshot.reduce((s, x) => s + x.failed, 0),
          snapshot,
        },
        null,
        2,
      ),
    );
    return;
  }

  const results = [];

  for (const product of products) {
    let state = await readMedia(gql, product.id);
    const rounds = [];

    /** 先补足数量（例如上一次删掉空壳后没补回），再修失败 */
    if (state.mediaCount < options.imagesPerProduct) {
      const need = options.imagesPerProduct - state.mediaCount;
      const media = [];
      for (let i = 0; i < need; i += 1) {
        const text = encodeURIComponent(`${product.handle}-topup${i + 1}`);
        media.push({
          originalSource: `https://${options.imageHost}/1200x1200/${COLORS[i % COLORS.length]}/FFFFFF.png?text=${text}`,
          mediaContentType: "IMAGE",
        });
      }
      const outcome = await appendMedia(gql, product.id, media);
      if (outcome.userErrors.length > 0) {
        throw new Error(`${product.handle} 补数量出错: ${JSON.stringify(outcome.userErrors)}`);
      }
      state = await settle(gql, product.id, 150_000);
      rounds.push({ round: 0, note: `补足数量 +${need}`, mediaCount: state.mediaCount, failedAfter: state.failedIds.length });
    }

    for (let round = 1; round <= options.rounds && state.failedIds.length > 0; round += 1) {
      const toDelete = state.failedIds;
      const deleted = await deleteMedia(gql, toDelete);
      if (deleted.userErrors.length > 0) {
        throw new Error(`${product.handle} 删除失败空壳出错: ${JSON.stringify(deleted.userErrors)}`);
      }

      const media = [];
      for (let i = 0; i < toDelete.length; i += 1) {
        const seq = i + 1;
        const text = encodeURIComponent(`${product.handle}-r${round}n${seq}`);
        media.push({
          originalSource: `https://${options.imageHost}/1200x1200/${COLORS[seq % COLORS.length]}/FFFFFF.png?text=${text}`,
          mediaContentType: "IMAGE",
        });
      }

      const outcome = await appendMedia(gql, product.id, media);
      if (outcome.userErrors.length > 0) {
        throw new Error(`${product.handle} 补图出错: ${JSON.stringify(outcome.userErrors)}`);
      }

      state = await settle(gql, product.id, 150_000);
      rounds.push({
        round,
        deleted: deleted.deletedFileIds.length,
        added: media.length,
        failedAfter: state.failedIds.length,
        readyAfter: state.ready,
        mediaCount: state.mediaCount,
      });

      if (state.failedIds.length > 0) {
        /** 轮间退避：让抓取侧的瞬时压制有机会恢复 */
        await sleep(options.pauseMs * round);
      }
    }

    results.push({
      handle: product.handle,
      mediaCount: state.mediaCount,
      ready: state.ready,
      failed: state.failedIds.length,
      shortOf: options.imagesPerProduct - state.mediaCount,
      rounds,
    });

    await sleep(options.pauseMs);
  }

  console.log(
    JSON.stringify(
      {
        shop: session.shop,
        prefix: options.prefix,
        imagesPerProduct: options.imagesPerProduct,
        products: results.length,
        totalMedia: results.reduce((s, r) => s + r.mediaCount, 0),
        totalReady: results.reduce((s, r) => s + r.ready, 0),
        totalFailed: results.reduce((s, r) => s + r.failed, 0),
        stillShort: results.filter((r) => r.mediaCount !== options.imagesPerProduct).map((r) => `${r.handle}=${r.mediaCount}`),
        stillFailed: results.filter((r) => r.failed > 0).map((r) => `${r.handle}=${r.failed}`),
        results,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error("[repair-store-media] 失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
