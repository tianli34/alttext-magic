/**
 * 生成 Shopify 产品导入 CSV（含占位图片公网 URL），用于在真实店铺造压测数据。
 *
 * 为什么需要这个脚本：
 *   浏览器路径的扫描取自店铺真实目录，无法注入假数据。要测 5000 张图，
 *   必须先在店铺里造出 5000 条真实产品媒体记录。Shopify 的 CSV 导入支持
 *   在 Image Src 列填公开 HTTPS 链接，由 Shopify 侧下载并转存到自家 CDN，
 *   因此图片内容可以用占位图，记录本身是真实的。
 *
 * 格式要点（依据 Shopify 产品 CSV 导入规则）：
 *   - 一个商品多张图 = 同一 Handle 的多行，每行一个 Image Src + Image Position
 *   - 首行带商品与变体字段，后续行只保留 Handle + 图片字段（变体字段留空即不新增变体）
 *   - 单商品媒体上限 250（图片/视频/3D 合计，硬限制，不可提高）
 *
 * 用法:
 *   npx tsx scripts/perf/gen-shopify-import-csv.ts --products 1 --images-per-product 5 --out fixtures/import/perf-pilot.csv
 *   npx tsx scripts/perf/gen-shopify-import-csv.ts --products 20 --images-per-product 250 --out fixtures/import/perf-5k.csv
 *   npx tsx scripts/perf/gen-shopify-import-csv.ts --products 1 --images-per-product 200 \
 *     --handle-prefix perfvfy --sku-prefix PERFVFY --out fixtures/import/perf-verify-p1-i200.csv
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Shopify 单商品媒体数量硬上限，超出会被导入拒绝 */
const MAX_IMAGES_PER_PRODUCT = 250;

interface CliOptions {
  products: number;
  imagesPerProduct: number;
  out: string;
  handlePrefix: string;
  imageHost: string;
  /** 变体 SKU 前缀。分批导入时需区分, 避免与既有商品重复(Shopify 不校验唯一, 但重复会干扰库存/对账) */
  skuPrefix: string;
  /** 起始序号(0 基)。分批导入时用同一 handle/sku 前缀 + 递增 start-index, 保持命名连号 */
  startIndex: number;
}

const HEADER = [
  "Handle",
  "Title",
  "Body (HTML)",
  "Vendor",
  "Type",
  "Tags",
  "Published",
  "Option1 Name",
  "Option1 Value",
  "Variant SKU",
  "Variant Grams",
  "Variant Inventory Tracker",
  "Variant Inventory Qty",
  "Variant Inventory Policy",
  "Variant Fulfillment Service",
  "Variant Price",
  "Variant Requires Shipping",
  "Variant Taxable",
  "Image Src",
  "Image Position",
  "Image Alt Text",
  "Status",
] as const;

type Column = (typeof HEADER)[number];
type RowValues = Partial<Record<Column, string>>;

/** 占位图背景色轮转，确保每张图内容互不相同（避免被内容去重合并） */
const COLORS = [
  "2E86C1",
  "27AE60",
  "8E44AD",
  "D35400",
  "16A085",
  "C0392B",
  "2C3E50",
  "F39C12",
  "7F8C8D",
  "B03A2E",
];

function parseArgs(argv: string[]): CliOptions {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === undefined || value === undefined || !key.startsWith("--")) {
      throw new Error(`参数格式错误: ${key ?? "(空)"}`);
    }
    map.set(key.slice(2), value);
  }

  const products = Number(map.get("products") ?? "1");
  const imagesPerProduct = Number(map.get("images-per-product") ?? "5");
  const startIndex = Number(map.get("start-index") ?? "0");

  if (!Number.isInteger(products) || products <= 0) {
    throw new Error(`--products 必须是正整数，收到: ${products}`);
  }
  if (!Number.isInteger(imagesPerProduct) || imagesPerProduct <= 0) {
    throw new Error(`--images-per-product 必须是正整数，收到: ${imagesPerProduct}`);
  }
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    throw new Error(`--start-index 必须是非负整数，收到: ${startIndex}`);
  }
  if (imagesPerProduct > MAX_IMAGES_PER_PRODUCT) {
    throw new Error(
      `--images-per-product 不能超过 ${MAX_IMAGES_PER_PRODUCT}（Shopify 单商品媒体硬上限），收到: ${imagesPerProduct}`,
    );
  }

  return {
    products,
    imagesPerProduct,
    out: resolve(map.get("out") ?? "fixtures/import/perf-import.csv"),
    handlePrefix: map.get("handle-prefix") ?? "perf-import",
    imageHost: map.get("image-host") ?? "placehold.co",
    skuPrefix: map.get("sku-prefix") ?? "PERF",
    startIndex,
  };
}

/** CSV 单元格转义：含逗号/双引号/换行时加引号 */
function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function buildRow(values: RowValues): string {
  return HEADER.map((column) => csvCell(values[column] ?? "")).join(",");
}

/**
 * 生成占位图 URL。
 * 用 globalIndex 轮转颜色 + Handle 前缀隔离的唯文字，保证任意两张图内容不同。
 * 文字里带 handle 前缀，避免不同批次（试点 / 批量）生成出相同 URL。
 */
function buildImageUrl(
  imageHost: string,
  globalIndex: number,
  handle: string,
  imageIndex: number,
): string {
  const color = COLORS[globalIndex % COLORS.length] ?? COLORS[0];
  const text = encodeURIComponent(`${handle}-i${imageIndex}`);
  return `https://${imageHost}/1200x1200/${color}/FFFFFF.png?text=${text}`;
}

function generate(options: CliOptions): { csv: string; imageCount: number; rowCount: number } {
  const lines: string[] = [HEADER.join(",")];
  let globalIndex = 0;

  for (let p = 0; p < options.products; p++) {
    // 序号 = 起始偏移 + 批内序号, 让多批导入的 handle/SKU 保持连号且互不冲突
    const seq = String(options.startIndex + p + 1).padStart(4, "0");
    const handle = `${options.handlePrefix}-${seq}`;
    const sku = `${options.skuPrefix}-${seq}`;

    for (let i = 0; i < options.imagesPerProduct; i++) {
      const imageSrc = buildImageUrl(options.imageHost, globalIndex, handle, i + 1);
      globalIndex += 1;

      if (i === 0) {
        // 商品行：带商品与变体字段，同时承载第一张图
        lines.push(
          buildRow({
            Handle: handle,
            Title: `Perf Import ${seq}`,
            "Body (HTML)": "<p>Automated performance test product.</p>",
            Vendor: "PerfTest",
            Type: "Perf",
            Tags: "perf-test",
            Published: "TRUE",
            "Option1 Name": "Title",
            "Option1 Value": "Default Title",
            "Variant SKU": sku,
            "Variant Grams": "0",
            "Variant Inventory Tracker": "shopify",
            "Variant Inventory Qty": "0",
            "Variant Inventory Policy": "deny",
            "Variant Fulfillment Service": "manual",
            "Variant Price": "9.99",
            "Variant Requires Shipping": "FALSE",
            "Variant Taxable": "FALSE",
            "Image Src": imageSrc,
            "Image Position": "1",
            "Image Alt Text": "",
            Status: "active",
          }),
        );
      } else {
        // 图片行：只保留 Handle + 图片字段，变体字段留空即不新增变体
        lines.push(
          buildRow({
            Handle: handle,
            "Image Src": imageSrc,
            "Image Position": String(i + 1),
            "Image Alt Text": "",
          }),
        );
      }
    }
  }

  return {
    csv: `${lines.join("\n")}\n`,
    imageCount: globalIndex,
    rowCount: lines.length - 1,
  };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const result = generate(options);

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, result.csv, "utf8");

  const sizeKb = (Buffer.byteLength(result.csv, "utf8") / 1024).toFixed(1);

  console.log(
    JSON.stringify(
      {
        out: options.out,
        products: options.products,
        imagesPerProduct: options.imagesPerProduct,
        images: result.imageCount,
        dataRows: result.rowCount,
        sizeKb: Number(sizeKb),
        imageHost: options.imageHost,
        sampleImageUrl: buildImageUrl(
          options.imageHost,
          0,
          `${options.handlePrefix}-0001`,
          1,
        ),
      },
      null,
      2,
    ),
  );
}

main();
