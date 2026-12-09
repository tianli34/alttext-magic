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
import { readFileSync } from "node:fs";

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
/**
 * V8 老生代堆上限（MB），可用环境变量覆盖。
 *
 * 由来（2026-12-08 生产 OOM 事故，实测数据）：
 * - 容器 cgroup 上限 488MB，但 /proc/meminfo 报的是宿主机 492GB；
 * - Node 通过 cgroup v2 读到 488MB，于是给**每个** Node 进程各分 259MB 堆上限；
 * - web + worker 合计 518MB > 488MB 容器上限 ⇒ 结构性超卖；
 * - 实测空闲基线 373MB（76%），一次全量扫描再涨 110MB ⇒ cgroup 冲到 472MB（97%），
 *   只剩 16MB，任何抖动都会触发 cgroup OOM（SIGKILL，无 JS 错误日志）。
 *
 * 为什么敢压低：实测存活对象远小于上限——
 * - parse 阶段（7250 图 + 7133 文件，并发）RSS 增量仅 +4MB；
 * - publish 全量读结果（7163 行）约 10MB；
 * - 259MB 里绝大部分是 V8「接近上限才 GC」囤下的垃圾。
 * 显式压低上限会让 GC 更早介入，直接砍掉 RSS 峰值，业务语义不变。
 *
 * 参数有效性已在容器内验证（v8.getHeapStatistics().heap_size_limit）：
 *   默认 → 259MB；=96 → 99MB；=160 → 163MB。
 *
 * 取值依据（2026-12-08 生产实测，四轮扫描）：
 * - 首轮 112/144: worker 峰值 369→318MB，cgroup 463/488MB（95%）；
 * - 二轮 112/112: cgroup 峰值降到 330MB（67%），但 worker 连续两次
 *   `FATAL ERROR: Reached heap limit` 崩溃 ⇒ **112MB 低于 worker 真实堆需求**；
 * - 四轮（worker 144 + parse 并发 1）: web 与 worker 先后被 SIGKILL，容器整体重启；
 * - **web 侧不再限制**：设为 112MB 后 RSS 反而由 178MB 涨到 220MB（堆打满 115MB
 *   后溢出到堆外），属负优化，故 web 不传该参数、沿用 Node 默认。
 */
const WEB_MAX_OLD_SPACE_MB = process.env.WEB_MAX_OLD_SPACE_MB ?? "";
const WORKER_MAX_OLD_SPACE_MB = process.env.WORKER_MAX_OLD_SPACE_MB ?? "144";

/** web：React Router 生产服务，关键进程 */
const WEB_ARGS = [
  ...(WEB_MAX_OLD_SPACE_MB ? [`--max-old-space-size=${WEB_MAX_OLD_SPACE_MB}`] : []),
  "dist-worker/server/web-server.js",
];
/**
 * worker：BullMQ 消费者 + 调度器，非关键进程。
 *
 * tsc 产物保留了无扩展名的相对导入，Node ESM 无法解析，因此需要解析兜底。
 * 兜底方式由 tsx 换成本仓库的 `scripts/esm-resolve-hook.mjs`（2026-12-09）：
 * - tsx 含 esbuild，在 worker 进程里常驻约 23MB 堆外内存（本机实测 75MB vs 裸 node 52MB），
 *   这部分直接计入 cgroup 的 488MB 预算；钩子用同线程 `module.registerHooks`，实测增量 0MB。
 * - 钩子必须以 file:// URL 传入：Windows 下 `--import C:\...` 会被当成 scheme 为 `c:` 的 URL。
 */
const WORKER_ARGS = [
  `--max-old-space-size=${WORKER_MAX_OLD_SPACE_MB}`,
  "--import",
  new URL("./esm-resolve-hook.mjs", import.meta.url).href,
  "dist-worker/worker/bootstrap.js",
];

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
/** 当前存活的 web / worker 子进程，供内存采样读取 RSS */
/** @type {import("node:child_process").ChildProcess | null} */
let webChild = null;
/** @type {import("node:child_process").ChildProcess | null} */
let workerChild = null;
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
  workerChild = child;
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

// ── 6. 内存水位采样 ──────────────────────────────────────────
/**
 * 周期性打印 cgroup 内存与两个子进程 RSS。
 *
 * 由来（2026-12-08 生产事故）：容器内存被 oom_kill 三次，日志里没有任何错误
 * （SIGKILL 不会留下 JS 异常），事后只能靠 `/sys/fs/cgroup/memory.events` 反推，
 * 无法回答「是谁在涨、涨多快」。免费计划 cgroup 上限 512MB，而 web 与 worker 各占
 * 约 250MB —— 只有把曲线打出来，下次才能判断是基线过高还是某个作业尖峰。
 *
 * 间隔取 15s：全量扫描实测只跑 36 秒，30s 采样会漏掉整个峰值窗口。
 * 同时打印 cgroup memory.peak —— 它是内核记录的真实历史最高，
 * 可用来判断两次采样之间是否发生过更高尖峰。
 */
const MEMORY_SAMPLE_INTERVAL_MS = 15_000;
/** 超过该比例打印 warn，便于在日志里快速定位尖峰时刻 */
const MEMORY_WARN_RATIO = 0.8;

/** 读取文件，失败返回 null（非 Linux 环境或文件不存在） */
function readTextOrNull(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** 字节字符串转 MB，非法值返回 null */
function toMb(raw) {
  if (!raw || !/^\d+$/.test(raw)) return null;
  return Math.round(Number(raw) / (1024 * 1024));
}

/** 读取进程 RSS（MB），进程已退出返回 null */
function rssMb(pid) {
  if (!pid) return null;
  const status = readTextOrNull(`/proc/${pid}/status`);
  if (!status) return null;
  const matched = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  return matched ? Math.round(Number(matched[1]) / 1024) : null;
}

function logMemory() {
  const currentMb = toMb(readTextOrNull("/sys/fs/cgroup/memory.current"));
  const maxMb = toMb(readTextOrNull("/sys/fs/cgroup/memory.max"));
  if (currentMb === null) return; // 非 cgroup 环境不采样

  const parts = [`cgroup=${currentMb}${maxMb ? `/${maxMb}` : ""}MB`];
  const webRss = rssMb(webChild?.pid);
  const workerRss = rssMb(workerChild?.pid);
  if (webRss !== null) parts.push(`web=${webRss}MB`);
  if (workerRss !== null) parts.push(`worker=${workerRss}MB`);

  // 内核记录的历史峰值：两次采样之间若发生过更高尖峰，这里会高于 cgroup 当前值
  const peakMb = toMb(readTextOrNull("/sys/fs/cgroup/memory.peak"));
  if (peakMb !== null) parts.push(`peak=${peakMb}MB`);

  const ratio = maxMb ? currentMb / maxMb : null;
  if (ratio !== null && ratio >= MEMORY_WARN_RATIO) {
    log(`memory.high ${parts.join(" ")} (${Math.round(ratio * 100)}% of limit)`);
    return;
  }
  log(`memory ${parts.join(" ")}`);
}

function startMemorySampler() {
  const timer = setInterval(logMemory, MEMORY_SAMPLE_INTERVAL_MS);
  timer.unref?.();
}

// ── 7. 启动 ──────────────────────────────────────────────────
// 把堆上限打进启动日志：改参数后必须能在日志里确认它真的生效（否则可能改的是死代码）
log(
  `heap limit: web=${WEB_MAX_OLD_SPACE_MB || "default"} worker=${WORKER_MAX_OLD_SPACE_MB}MB`,
);
webChild = startCritical("web", WEB_ARGS);
startWorker();
startMemorySampler();
