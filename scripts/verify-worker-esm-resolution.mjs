/**
 * File: scripts/verify-worker-esm-resolution.mjs
 * Purpose: 静态校验 worker 产物里每一条相对导入都能被 `scripts/esm-resolve-hook.mjs` 解析。
 *
 * 由来（2026-12-09）：worker 用同步 ESM 解析钩子取代 tsx 之后，启动路径上多了一段
 * 自定义解析逻辑。loader 出错的表现是进程直接 ERR_MODULE_NOT_FOUND 崩掉，
 * 而 worker 崩溃会被 start.mjs 的熔断机制判成"不可恢复"并整容器退出 —— 代价很高。
 * 所以在改代码后、部署前，用静态图遍历把「所有会发生的解析」先跑一遍：
 *
 * - 从 `dist-worker/worker/bootstrap.js` 出发做可达性 BFS（含 `import()` 动态导入的字面量）；
 * - 对每条相对导入套用与钩子**完全相同**的候选顺序（原样 → .js → .mjs → /index.js）；
 * - 任何一条无解即退出码 1，并打印文件 + 说明符。
 *
 * 注意：这不是替代运行时验证，而是给运行时验证兜底 —— 静态可证「不存在解析失败」，
 * 运行时再证「加载与链接（导出名是否匹配）无误」。
 *
 * 用法：`node scripts/verify-worker-esm-resolution.mjs`
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** 视为「已带扩展名」的后缀白名单，必须与钩子里的判定保持一致 */
const KNOWN_EXTENSIONS = /\.(js|mjs|cjs|json|css|node|ts)$/;

const ENTRY = path.resolve("dist-worker/worker/bootstrap.js");
/** 与钩子一致的候选补齐顺序 */
const CANDIDATE_SUFFIXES = ["", ".js", ".mjs", "/index.js"];

/**
 * 静态解析一个说明符：返回命中的文件绝对路径，全未命中返回 null。
 * @param {string} fromFile 发起导入的文件
 * @param {string} specifier 原始说明符
 */
function resolveStatic(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

if (!existsSync(ENTRY)) {
  console.error(`[verify-esm] 找不到产物入口 ${ENTRY}，先跑 npm run build:worker`);
  process.exit(1);
}

/** @type {string[]} */
const queue = [ENTRY];
const visited = new Set(queue);
const failures = [];
let edges = 0;
let extensionlessEdges = 0;
/** 无法静态解析的动态导入（模板字符串拼接），只报数量不判失败 */
let dynamicUnknown = 0;

const STATIC_IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g;
const DYNAMIC_TEMPLATE_RE = /import\s*\(\s*`/g;

while (queue.length > 0) {
  const file = queue.pop();
  const source = readFileSync(file, "utf8");

  for (const match of source.matchAll(STATIC_IMPORT_RE)) {
    edges += 1;
    const specifier = match[1];
    if (!KNOWN_EXTENSIONS.test(specifier)) {
      extensionlessEdges += 1;
    }

    const resolved = resolveStatic(file, specifier);
    if (resolved === null) {
      failures.push(`${path.relative("dist-worker", file)} -> ${specifier}`);
      continue;
    }

    if (!visited.has(resolved)) {
      visited.add(resolved);
      queue.push(resolved);
    }
  }

  dynamicUnknown += (source.match(DYNAMIC_TEMPLATE_RE) ?? []).length;
}

console.log(`[verify-esm] 可达文件 ${visited.size}`);
console.log(`[verify-esm] 相对导入 ${edges}（其中无扩展名 ${extensionlessEdges}）`);
console.log(`[verify-esm] 模板字符串动态导入 ${dynamicUnknown}（无法静态判定，运行时验证）`);

if (failures.length > 0) {
  console.error(`[verify-esm] 失败 ${failures.length} 条：`);
  for (const line of failures) {
    console.error(`  ${line}`);
  }
  process.exit(1);
}

console.log("[verify-esm] 全部相对导入可解析");
