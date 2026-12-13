/**
 * File: scripts/scan-timing-report.mjs
 * Purpose: 量化扫描的时间构成，回答「展示数据已就绪，扫描还要多久才结束」。
 *          只读，不写任何表。
 *
 * 口径说明（与落库字段的对应关系）：
 *   - startedAt   = scan_job.started_at            提交 Bulk 查询的时刻
 *   - lastFetchAt = scan_task_attempt.result_url_fetched_at
 *                                                   每类资源拿到 Bulk 结果文件的时刻，
 *                                                   此后才是解析写 staging（环形图三段分布
 *                                                   在解析期间持续增长、解析结束即定型）
 *   - finishedAt  = scan_job.finished_at           全部 task 进入终态、publish 入队的时刻
 *   - publishedAt = scan_job.published_at          publish finalize 完成、结果对用户可见
 *
 * 因此：
 *   publishTail = publishedAt - finishedAt        发布阶段实际耗时
 *   readyToEnd  = publishedAt - lastFetchAt       从「数据基本读齐」到作业结束的窗口，
 *                                                 也就是用户感知的「数据出来了还在转」时长
 *
 * 运行位置：生产容器（/app）。生产库只有内网入口，本机无法直连。
 *   Get-Content -Raw .\scripts\scan-timing-report.mjs | railway ssh 'cat > /app/_timing.mjs'
 *   railway ssh 'cd /app && node _timing.mjs --days 10 --limit 15'
 *
 * 参数：
 *   --days <n>   统计窗口（默认 10 天）
 *   --limit <n>  时间线样本数（默认 15）
 */
import { Client } from "pg";

/** 读取 `--name value` 形式的命令行参数 */
function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const days = Number(argValue("--days") ?? 10);
const limit = Number(argValue("--limit") ?? 15);

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

/** 两个时间点之间的秒数（任一为空返回 null） */
function sec(a, b) {
  if (!a || !b) return null;
  return Math.round(((new Date(b) - new Date(a)) / 1000) * 10) / 10;
}

/* 1. 分布：发布阶段与总时长的分位数，按 2026-12-09（publish 分块事务优化）前后分组 */
const dist = await client.query(
  `
  SELECT CASE WHEN started_at >= '2026-12-09T00:00:00Z' THEN 'after_1209' ELSE 'before_1209' END AS era,
         count(*)::int AS n,
         round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (published_at - finished_at)))::numeric, 2) AS publish_p50,
         round(percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (published_at - finished_at)))::numeric, 2) AS publish_p90,
         round(max(extract(epoch FROM (published_at - finished_at)))::numeric, 2) AS publish_max,
         round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (published_at - started_at)))::numeric, 1) AS total_p50,
         round(percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (published_at - started_at)))::numeric, 1) AS total_p90
    FROM scan_job
   WHERE published_at IS NOT NULL
   GROUP BY 1
   ORDER BY 1
`,
);
for (const row of dist.rows) {
  console.log(JSON.stringify({ kind: "distribution", ...row }));
}

/* 2. 时间线：最近 limit 次扫描，逐资源拆出耗时与「抓取后等待」 */
const jobs = await client.query(
  `
  SELECT sj.id, s.shop_domain, sj.status, sj.publish_status,
         sj.started_at, sj.finished_at, sj.published_at
    FROM scan_job sj
    JOIN shops s ON s.id = sj.shop_id
   WHERE sj.started_at > now() - ($1 || ' days')::interval
   ORDER BY sj.started_at DESC
   LIMIT $2
`,
  [days, limit],
);

for (const job of jobs.rows) {
  const tasks = await client.query(
    `
    SELECT st.resource_type, st.status, st.started_at, st.finished_at,
           sum(a.total_images)::int AS images,
           max(a.result_url_fetched_at) AS last_fetch_at
      FROM scan_task st
      LEFT JOIN scan_task_attempt a ON a.scan_task_id = st.id
     WHERE st.scan_job_id = $1
     GROUP BY st.id, st.resource_type, st.status, st.started_at, st.finished_at
     ORDER BY st.resource_type
  `,
    [job.id],
  );

  const lastFetch = tasks.rows
    .map((t) => t.last_fetch_at)
    .filter(Boolean)
    .sort((a, b) => new Date(b) - new Date(a))[0] ?? null;

  console.log(
    JSON.stringify({
      kind: "timeline",
      jobId: job.id.slice(-8),
      shop: job.shop_domain,
      status: job.status,
      publishStatus: job.publish_status,
      images: tasks.rows.reduce((n, t) => n + Number(t.images ?? 0), 0),
      totalSec: sec(job.started_at, job.published_at),
      analysisSec: sec(job.started_at, job.finished_at),
      publishTailSec: sec(job.finished_at, job.published_at),
      readyToEndSec: sec(lastFetch, job.published_at),
      tasks: tasks.rows.map((t) => ({
        resourceType: t.resource_type,
        status: t.status,
        images: Number(t.images ?? 0),
        durationSec: sec(t.started_at, t.finished_at),
        afterFetchSec: sec(t.last_fetch_at, t.finished_at),
      })),
    }),
  );
}

/* 3. 慢样本：发布超过 3 秒或总时长超过 120 秒的作业，用于区分「发布长尾」与「分析长尾」 */
const slow = await client.query(
  `
  SELECT sj.id, sj.status, sj.publish_status, sj.error,
         sj.started_at, sj.finished_at, sj.published_at,
         round(extract(epoch FROM (sj.published_at - sj.started_at))::numeric, 1) AS total_sec,
         round(extract(epoch FROM (sj.finished_at - sj.started_at))::numeric, 1) AS analysis_sec,
         round(extract(epoch FROM (sj.published_at - sj.finished_at))::numeric, 2) AS publish_sec,
         (SELECT sum(a.total_images) FROM scan_task st JOIN scan_task_attempt a ON a.scan_task_id = st.id WHERE st.scan_job_id = sj.id)::int AS images
    FROM scan_job sj
   WHERE sj.published_at IS NOT NULL
     AND sj.started_at > now() - ($1 || ' days')::interval
     AND (extract(epoch FROM (sj.published_at - sj.finished_at)) > 3
          OR extract(epoch FROM (sj.published_at - sj.started_at)) > 120)
   ORDER BY publish_sec DESC
`,
  [days],
);
for (const row of slow.rows) {
  console.log(
    JSON.stringify({
      kind: "slow",
      jobId: row.id.slice(-8),
      status: row.status,
      images: row.images,
      totalSec: Number(row.total_sec),
      analysisSec: Number(row.analysis_sec),
      publishTailSec: Number(row.publish_sec),
      error: row.error ? String(row.error).slice(0, 160) : null,
    }),
  );
}

/* 4. 未发布：status 已终态但 publish_status 仍为 PENDING，说明发布作业未跑或失败 */
const pending = await client.query(
  `
  SELECT id, status, started_at, finished_at, error
    FROM scan_job
   WHERE publish_status = 'PENDING'
     AND status IN ('SUCCESS', 'PARTIAL_SUCCESS')
   ORDER BY started_at DESC
   LIMIT 10
`,
);
for (const row of pending.rows) {
  console.log(
    JSON.stringify({
      kind: "pendingPublish",
      jobId: row.id.slice(-8),
      status: row.status,
      startedAt: row.started_at,
      error: row.error ? String(row.error).slice(0, 160) : null,
    }),
  );
}

await client.end();
