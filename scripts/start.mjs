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
 * 2. 拉起 web-server（关键进程）与 worker（可重启进程）。
 * 3. 关键性分级：
 *    - web 退出 → 整容器退出（没有 web 就没有服务入口，留着 worker 无意义）；
 *    - worker 退出 → 按指数退避单独重启 worker，不中断 web。
 *      例外：短时间内反复崩溃达到阈值，判定为不可恢复（如配置错误、依赖缺失），
 *      此时整容器退出，交给平台重建，避免无限重启烧资源。
 * 4. 收到 SIGTERM/SIGINT 时停止重启调度，向所有存活子进程发送 SIGTERM，5s 后强制退出。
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

// ── 2. 进程参数与重启策略 ────────────────────────────────────
/** web：React Router 生产服务，关键进程 */
const WEB_ARGS = ["dist-worker/server/web-server.js"];
/** worker：BullMQ 消费者 + 调度器，非关键进程（tsc 产物保留无扩展名相对导入，需 tsx 兜底） */
const WORKER_ARGS = ["--import", "tsx", "dist-worker/worker/bootstrap.js"];

/** 首次重试间隔 */
const RESTART_BASE_MS = 1_000;
/** 退避上限，避免长时间崩溃后等待过久 */
const RESTART_MAX_MS = 30_000;
/** 单次存活超过该时长即视为「已稳定」，退避与崩溃计数归零 */
const STABLE_RESET_MS = 60_000;
/** 崩溃频率熔断窗口 */
const CRASH_WINDOW_MS = 5 * 60_000;
/** 窗口内崩溃次数达到该值即判定不可恢复 */
const CRASH_LIMIT = 8;

/** @type {Set<import("node:child_process").ChildProcess>} */
const children = new Set();
/** 已进入关闭流程：此后任何子进程退出都不再重启 */
let shuttingDown = false;
/** 连续重启次数，用于计算退避 */
let workerRestarts = 0;
/** @type {NodeJS.Timeout | null} */
let workerRetryTimer = null;
/** @type {number[]} 最近崩溃时间戳，用于频率熔断 */
const crashTimes = [];
/** 关闭流程的最终退出码（子进程全部退出后立即使用） */
let exitCode = 0;

// ── 3. 关闭流程 ──────────────────────────────────────────────
/**
 * 关闭容器：停止重试调度，向所有存活子进程发 SIGTERM，5s 后强制退出。
 * 退出码必须如实传递（如 1），否则平台侧 ON_FAILURE 重启策略不会生效。
 * @param {number} code 进程退出码
 */
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCode = code;
  log(`shutting down (code=${code})`);

  if (workerRetryTimer) {
    clearTimeout(workerRetryTimer);
    workerRetryTimer = null;
  }

  if (children.size === 0) {
    process.exit(code);
    return;
  }

  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* 进程可能已退出 */
    }
  }
  // 给子进程 5s 优雅退出窗口，超时强制结束。
  // 此处刻意不 unref：定时器需在子进程全部退出后仍能兜底执行 process.exit(code)。
  setTimeout(() => process.exit(exitCode), 5000);
}

/** 处于关闭流程且子进程已全部退出时，立即按既定退出码结束，无需等满 5s */
function exitIfDrained() {
  if (shuttingDown && children.size === 0) process.exit(exitCode);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

// ── 4. 关键进程：退出即整体退出 ──────────────────────────────
/**
 * 启动关键子进程，其退出会触发整容器关闭。
 * @param {string} name 日志标识
 * @param {string[]} args node 参数
 */
function startCritical(name, args) {
  const child = spawn(process.execPath, args, { stdio: "inherit", env: process.env });
  children.add(child);
  log(`${name} started (pid=${child.pid})`);

  child.on("exit", (code, signal) => {
    children.delete(child);
    if (shuttingDown) {
      log(`${name} exited after shutdown (code=${code}, signal=${signal})`);
      exitIfDrained();
      return;
    }
    log(`${name} exited (code=${code}, signal=${signal}) — critical process, stopping container`);
    shutdown(code ?? 1);
  });

  return child;
}

// ── 5. 可重启进程：退避重启 + 频率熔断 ──────────────────────
/**
 * 启动 worker，并在其退出后按指数退避重启。
 * 连续崩溃超过阈值时改为整容器退出，交给平台重建。
 */
function startWorker() {
  const startedAt = Date.now();
  const child = spawn(process.execPath, WORKER_ARGS, { stdio: "inherit", env: process.env });
  children.add(child);
  log(`worker started (pid=${child.pid}, restarts=${workerRestarts})`);

  child.on("exit", (code, signal) => {
    children.delete(child);

    if (shuttingDown) {
      log(`worker exited after shutdown (code=${code}, signal=${signal})`);
      exitIfDrained();
      return;
    }

    const aliveMs = Date.now() - startedAt;
    log(`worker exited (code=${code}, signal=${signal}, alive=${aliveMs}ms)`);

    // 稳定运行过一段时间：视为已恢复，清空退避与崩溃计数
    if (aliveMs >= STABLE_RESET_MS) {
      workerRestarts = 0;
      crashTimes.length = 0;
    }

    // 频率熔断：窗口内崩溃次数过多，说明不是偶发抖动
    const now = Date.now();
    crashTimes.push(now);
    while (crashTimes.length > 0 && now - crashTimes[0] > CRASH_WINDOW_MS) crashTimes.shift();
    if (crashTimes.length >= CRASH_LIMIT) {
      log(
        `worker crashed ${crashTimes.length} times within ${Math.round(CRASH_WINDOW_MS / 1000)}s — ` +
          "unrecoverable, stopping container for platform restart"
      );
      shutdown(1);
      return;
    }

    const delay = Math.min(RESTART_BASE_MS * 2 ** workerRestarts, RESTART_MAX_MS);
    workerRestarts += 1;
    log(`worker restarting in ${delay}ms (attempt ${workerRestarts})`);

    workerRetryTimer = setTimeout(() => {
      workerRetryTimer = null;
      if (!shuttingDown) startWorker();
    }, delay);
    // 重试计时器不应单独阻止进程退出
    workerRetryTimer.unref?.();
  });

  return child;
}

// ── 6. 启动 ──────────────────────────────────────────────────
startCritical("web", WEB_ARGS);
startWorker();
