// server/web-server.ts
//
// 生产 Web 入口。
// 职责：
//   1. 提供 Vite 构建产物（build/client）的静态文件服务
//   2. 将业务请求委托给 React Router 的请求处理器
//   3. 统一 pino-http 访问日志
//
// 注意：@react-router/node 的 createRequestListener 只负责 SSR / 数据请求，
// 不会代理静态资源。若缺失静态文件服务，浏览器会拿到 HTML 却加载不到
// /assets/*.js|css（全部 404），表现为页面白屏、一直转圈。
import http from "http";
import { createReadStream } from "fs";
import { stat } from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import pinoHttp from "pino-http";
import { createRequestListener } from "@react-router/node";
import { rootLogger } from "../shared/logger/index.js";
import { getBuildInfo } from "./utils/build-info.js";
import { v4 as uuidv4 } from "uuid";

// 1. 动态载入 React Router 构建产物
// @ts-ignore
const build = await import("../build/server/index.js");

// 2. 创建 React Router 请求监听器（build 产物类型在运行时满足 ServerBuild 契约）
// @ts-ignore
const handleRequest = createRequestListener({ build });

// 3. 前端静态资源目录
//    源码位于 server/，编译后位于 dist-worker/server/；
//    两种位置的上一级都指向同一份 build/client（Dockerfile 中 `cp -r build dist-worker/build`）。
const clientDir = fileURLToPath(new URL("../build/client/", import.meta.url));

// Vite 产物扩展名 → MIME 映射，避免额外引入 mime 依赖
const MIME_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

/**
 * 尝试以静态文件响应请求。
 * 返回 true 表示已处理（含 404 的静态路径），false 表示应交由 React Router 处理。
 */
async function tryServeStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<boolean> {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }

  const rawUrl = req.url ?? "/";
  const queryIndex = rawUrl.indexOf("?");
  let pathname: string;
  try {
    pathname = decodeURIComponent(queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex));
  } catch {
    // 畸形百分号编码：直接交给 React Router 走 400/404 分支
    return false;
  }

  // 仅接管构建产物目录与根级静态文件，其余路径（含 /__manifest）保持原有 SSR 行为
  if (!pathname.startsWith("/assets/") && pathname !== "/favicon.ico") {
    return false;
  }

  const resolved = path.resolve(clientDir, `.${pathname}`);
  // 目录穿越防护：解析结果必须仍在 clientDir 之内
  if (!resolved.startsWith(clientDir)) {
    return false;
  }

  let fileStat;
  try {
    fileStat = await stat(resolved);
  } catch {
    // 文件不存在 → 交由 React Router 返回 404 页面
    return false;
  }
  if (!fileStat.isFile()) {
    return false;
  }

  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
    "Content-Length": fileStat.size,
    "Last-Modified": fileStat.mtime.toUTCString(),
    // /assets/* 文件名含内容哈希，可长期强缓存；favicon 等保持短缓存便于替换
    "Cache-Control": pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "public, max-age=3600",
  });

  if (method === "HEAD") {
    res.end();
    return true;
  }

  await new Promise<void>((resolve) => {
    const stream = createReadStream(resolved);
    stream.on("error", (error) => {
      rootLogger.error({ err: error, file: resolved }, "static.serve.stream.failed");
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end();
      resolve();
    });
    stream.on("end", () => resolve());
    stream.pipe(res);
  });

  return true;
}

// 4. 配置生产环境的 pino-http 中间件
const httpLogger = pinoHttp({
  logger: rootLogger,
  genReqId(req, res) {
    const id = req.headers["x-request-id"] || req.headers["x-shopify-request-id"] || uuidv4();
    if (res) {
      res.setHeader("x-request-id", id as string);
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

// 5. 创建原生 Node.js HTTP 服务器
const port = Number(process.env.PORT || 3222);
const server = http.createServer((req, res) => {
  // 先应用日志拦截器
  httpLogger(req, res, () => {
    void (async () => {
      try {
        if (await tryServeStatic(req, res)) {
          return;
        }
      } catch (error) {
        rootLogger.error({ err: error, url: req.url }, "static.serve.failed");
      }
      // 委托给 React Router 的请求处理器
      handleRequest(req, res);
    })();
  });
});

// 6. 启动监听
server.listen(port, () => {
  // 启动即自证构建来源: 排查「改动已 push 但线上行为未变」时, 先看这一行的 commit
  rootLogger.info({ port, clientDir, build: getBuildInfo() }, "production.web-server.started");
});
