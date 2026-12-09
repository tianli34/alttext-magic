/**
 * File: scripts/esm-resolve-hook.mjs
 * Purpose: 生产 worker 的 ESM 解析兜底 —— 取代 tsx。
 *
 * 背景（2026-12-09 内存治理）：
 * - `tsconfig.json` 用 `moduleResolution: "Bundler"`，`tsc` 不对说明符做任何重写，
 *   因此 `dist-worker/` 里保留了形如 `import ... from "./prisma.server"` 的无扩展名
 *   相对导入（worker 入口可达图中 434 条相对导入里 301 条无扩展名，分布 96 个文件）。
 *   Node 的 ESM 解析器不做「补后缀」推断，直接跑 `node dist-worker/worker/bootstrap.js`
 *   会 `ERR_MODULE_NOT_FOUND`，所以线上一直用 `--import tsx` 兜底。
 * - 代价是 tsx（内含 esbuild）在 worker 进程里常驻堆外内存：本机实测裸 node RSS 52MB、
 *   `--import tsx` 75MB，加载同一模块图 116MB vs 90MB ⇒ 约 23MB，全部计入 cgroup
 *   的 488MB 预算，是 OOM 的直接压力源之一。
 *
 * 本钩子只做一件事：无扩展名的**相对**导入，按 `.js` → `.mjs` → `/index.js` 补齐后重试。
 * 裸规范符（包名）与已带扩展名的导入原样交给 Node 默认解析，行为完全不变。
 *
 * 实测开销：`module.registerHooks` 是同线程同步钩子，钩子本身 RSS 增量 0MB
 * （裸 node 52MB vs 带钩子 52MB）；作为对比，`module.register()` 走独立 loader 线程
 * 约 +12MB。故这里强制使用同步钩子。
 *
 * 版本要求：`module.registerHooks` 自 Node 22.15.0 / 23.5.0 起提供。生产镜像为
 * `node:22-bookworm-slim`（22.x 最新，满足）。低版本直接快速失败并提示改回 tsx，
 * 而不是静默降级成一个"看起来能跑"的解析器。
 */
import * as nodeModule from "node:module";

/**
 * 解析钩子：先走 Node 默认解析，失败且是「无扩展名相对导入」时才补后缀重试。
 *
 * 必须是**同步**函数（registerHooks 的契约）；`nextResolve` 在此模式下同步抛错，
 * 因此 try/catch 能真正捕获。
 *
 * 注意：扩展名判定用白名单而不是「最后一个点后是字母」——本项目存在
 * `prisma.server`、`scan-lifecycle.service` 这类**文件名自带点**的模块，
 * 用后者会把它们误判成"已带扩展名"而放弃重试。
 */
function resolveWithExtensionFallback(specifier, context, nextResolve) {
  const KNOWN_EXTENSIONS = /\.(js|mjs|cjs|json|css|node|ts)$/;

  try {
    return nextResolve(specifier, context);
  } catch (error) {
    const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
    if (!isRelative || KNOWN_EXTENSIONS.test(specifier)) {
      throw error;
    }

    for (const candidate of [`${specifier}.js`, `${specifier}.mjs`, `${specifier}/index.js`]) {
      try {
        return nextResolve(candidate, context);
      } catch {
        /* 该候选不存在，继续尝试下一个 */
      }
    }

    // 三个候选都不存在：说明确实缺文件，抛原始错误（保留真实路径与调用栈）
    throw error;
  }
}

if (typeof nodeModule.registerHooks !== "function") {
  console.error(
    `[esm-resolve-hook] 当前 Node ${process.versions.node} 不支持 module.registerHooks（需 >=22.15）；` +
      "请升级 Node，或把启动参数改回 `--import tsx`。",
  );
  process.exit(1);
}

nodeModule.registerHooks({ resolve: resolveWithExtensionFallback });
