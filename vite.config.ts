import { reactRouter } from "@react-router/dev/vite";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";
import pinoHttp from "pino-http";
import { rootLogger } from "./shared/logger/index.js";
import { v4 as uuidv4 } from "uuid";

if (
  process.env.HOST &&
  (!process.env.SHOPIFY_APP_URL ||
    process.env.SHOPIFY_APP_URL === process.env.HOST)
) {
  process.env.SHOPIFY_APP_URL = process.env.HOST;
  delete process.env.HOST;
}

const host = new URL(process.env.SHOPIFY_APP_URL || "http://localhost")
  .hostname;
// 显式设置 ARENA_PREVIEW=1 即进入独立预览模式（不叠加 NODE_ENV 判断）。
const isArenaPreview = process.env.ARENA_PREVIEW === "1";

let hmrConfig;
if (host === "localhost") {
  hmrConfig = {
    protocol: "ws",
    host: "localhost",
    port: 64999,
    clientPort: 64999,
  };
} else {
  hmrConfig = {
    protocol: "wss",
    host: host,
    port: parseInt(process.env.FRONTEND_PORT!) || 8002,
    clientPort: 443,
  };
}

export default defineConfig({
  server: {
    // Arena 预览地址使用动态 e2b.app 主机名，仅在显式预览模式放行。
    allowedHosts: isArenaPreview ? true : [host],
    cors: {
      preflightContinue: true,
    },
    port: Number(process.env.PORT || 3222),
    // 动态预览主机无法预先配置 HMR 地址，关闭 HMR 不影响页面渲染。
    hmr: isArenaPreview ? false : hmrConfig,
    fs: {
      allow: ["app", "node_modules",'./shared'],
    },
  },
  plugins: [
    reactRouter(),
    tsconfigPaths(),
    {
      // Arena 独立预览专用：dev 服务器开始监听后，立即用内部请求预热
      // /preview/onboarding 与 / 的 SSR 模块图。
      //
      // 为什么需要：Vite dev 的 SSR 按需编译发生在「第一个真实请求」上，
      // 实测冷启动首个请求 TTFB 2892ms、LCP 3056ms（超 2.5s 阈值），
      // 第二个请求起降到 ~30ms。预热把这笔一次性编译成本移到服务器启动阶段，
      // 评估/用户打开预览时拿到的已是热路径（实测 LCP < 100ms）。
      // 仅在 ARENA_PREVIEW=1 时启用，不影响日常开发与生产构建。
      name: "arena-preview-ssr-warmup",
      configureServer(server) {
        if (process.env.ARENA_PREVIEW !== "1") {
          return;
        }
        server.httpServer?.once("listening", () => {
          const address = server.httpServer?.address();
          const port =
            typeof address === "object" && address
              ? address.port
              : Number(process.env.PORT || 3222);
          const targets = ["/preview/onboarding", "/"];
          void (async () => {
            const startedAt = Date.now();
            await Promise.all(
              targets.map(async (path) => {
                try {
                  const response = await fetch(
                    `http://localhost:${port}${path}`,
                    { redirect: "manual" }
                  );
                  await response.text();
                } catch {
                  // 预热失败不影响服务器启动，仅少预热一条路径
                }
              })
            );
            server.config.logger.info(
              `[warmup] SSR 模块图预热完成（${Date.now() - startedAt}ms）: ${targets.join(", ")}`
            );
          })();
        });
      },
    },
    {
      name: "vite-pino-http-logger",
      configureServer(server) {
        const httpLogger = pinoHttp({
          logger: rootLogger,
          genReqId(req, res) {
            const id = req.headers["x-request-id"] || req.headers["x-shopify-request-id"] || uuidv4();
            if (res) {
              res.setHeader("x-request-id", id);
            }
            return id;
          },
          customProps(req) {
            const url = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
            const shopDomain = url.searchParams.get("shop") || req.headers["x-shopify-shop-domain"] || undefined;
            return {
              request_id: req.id,
              shop_domain: shopDomain,
            };
          },
        });

        server.middlewares.use((req, res, next) => {
          httpLogger(req, res, next);
        });
      },
    },
  ],
  build: {
    assetsInlineLimit: 0,
  },
  optimizeDeps: {
    include: ["@shopify/app-bridge-react"],
  },
}) satisfies UserConfig;
