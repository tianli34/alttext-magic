# AGENTS.md
项目: Shopify自动生成图片Alt Text应用
技术栈: TS · React Router v7 · Prisma+PG · Redis+BullMQ · Polaris Web Components · App Bridge

## 架构

三层分离:
- `app/` — React Router 前端, 路由定义在 `app/routes/`, 入口 `app/root.tsx`
- `server/` — 服务端业务逻辑: 模块(`server/modules/`), 队列定义(`server/queues/`), AI 网关(`server/ai/`), SSE, 计费
- `worker/` — BullMQ 工作者: `worker/index.ts` 注册 16 个 Worker + 8 个调度机制(5 个 BullMQ repeatable 调度器: quota-grant-scheduled/reservation-reaper-scheduled/billing-sync-scheduled/cleanup-scheduled/lock-reaper-scheduled + 3 个 setInterval 扫描: scan-timeout/bulk-attempt-reaper/discovery-progress)
- `shared/` — 跨层常量
- Prisma 单例: `server/db/prisma.server.ts`, `app/db.server.ts` 仅 re-export
- 双构建目标: web (Vite/RR 打包) + worker (tsc → `dist-worker/`)

## 设置

- 本地依赖: `docker compose up -d` (PG 18 + Redis 8 + pgAdmin)
- `dev:web` 实际由 `shopify.web.toml` 驱动: predev 自动 `prisma generate`, dev 自动 `prisma migrate deploy`

## 测试

- 单元测试: `vitest` (`vitest.config.ts`, 仅收集 `tests/unit/**/*.test.ts`, 如 `tests/unit/billing/`), 命令 `npm run test` / `npm run test:watch`
- 旧式集成脚本: `tests/` 根目录下大量 `*.test.ts` 为手写断言脚本(`node:assert` + `process.exit`), 通过 `tsx` 单独运行(如 `npm run testpublish`), 不纳入 Vitest

## 工作流限制

- 严格纪律: 禁脑补; 须报告文档/代码冲突; 未经明确指示严禁读取其他文档(.md/.txt/.pdf 等)
- 使用技能: 需要读取 schema.prisma 时使用 `pq` 命令 (详见 `.agents/skills/prisma-query/SKILL.md`)
- Shell: 一律使用 PowerShell, 禁止用 bash/Git Bash/POSIX sh 语法(如 `/dev/null`、`$VAR`、`export`、`ls -la`)作为默认; 确需 POSIX shell 时先说明理由。原因: 本机为 Windows, 用户日常环境是 PowerShell
- 提交推送: 每次任务完成(代码/配置/文档有实际改动)后, 必须 `git add` + `git commit`(中文提交信息, 说明改了什么与为什么) + `git push` 到当前分支, 无需另行询问; 仅当改动为空、或用户明确要求不提交时才跳过, 并在回复中说明原因

## 编码规范

- 全中文注释/文档; 严格 TS 模式, 禁用 `any`
- 服务端代码必放 `server/*.server.ts`, 严禁泄露至客户端
- 单一职责(文件/函数), 复杂文件加头部说明
- `zod` 校验 env, `pino` 结构化日志
- 禁止代码降级或负优化
- 如任务中路径、文件名与项目实际存在偏差，以项目实际为准

## Webhook

- Handler 极简, 仅执行: 鉴权 → 幂等持久化 → 入列 BullMQ → 返 200
- 严禁在 Handler 写业务逻辑, 业务全交由 Worker 异步处理
