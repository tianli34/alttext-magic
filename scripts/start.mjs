/**
 * File: scripts/start.mjs
 * Purpose: 容器启动入口。
 *
 * 背景：
 * - Railway 免费计划限制每个项目最多 3 个服务，本项目已占用 Postgres + Redis + web，
 *   因此 worker 与 web 共用一个容器进程组（而非独立服务）。
 * - 生产环境表结构必须由迁移建立，故启动前先执行 `prisma migrate deploy`。
 *
 * 行为：
 * 1. 执行数据库迁移，失败即退出（交由平台重启并暴露日志）。
 * 2. 并行拉起 web-server（React Router 生产服务）与 worker（BullMQ 消费者 + 调度器）。
 * 3. 任一子进程退出或收到 SIGTERM/SIGINT 时，整体退出，避免半死状态继续接流。
 */
import { spawn, spawnSync } from "node:child_process";

const log = (msg) => console.error(`[start] ${msg}`);

// ── 1. 数据库迁移 ────────────────────────────────────────────
const migrate = spawnSync(
  process.execPath,
  ["node_modules/prisma/build/index.js", "migrate", "deploy"],
  { stdio: "inherit", env: process.env }
);

if (migrate.status !== 0) {
  log(`prisma migrate deploy failed (status=${migrate.status}, signal=${migrate.signal})`);
  process.exit(1);
}
log("prisma migrate deploy done");

// ── 2. 拉起子进程 ────────────────────────────────────────────
/** @type {import("node:child_process").ChildProcess[]} */
const children = [];
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (code=${code})`);
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* 进程可能已退出 */
    }
  }
  // 给子进程 5s 优雅退出窗口，超时强制结束
  const timer = setTimeout(() => process.exit(code), 5000);
  timer.unref();
}

function start(name, args) {
  const child = spawn(process.execPath, args, { stdio: "inherit", env: process.env });
  child.on("exit", (code, signal) => {
    log(`${name} exited (code=${code}, signal=${signal})`);
    shutdown(code ?? 1);
  });
  children.push(child);
  log(`${name} started (pid=${child.pid})`);
  return child;
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

start("web", ["dist-worker/server/web-server.js"]);
start("worker", ["--import", "tsx", "dist-worker/worker/bootstrap.js"]);
