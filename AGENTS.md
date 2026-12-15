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
- AI 生成走 OpenAI 兼容端点；接 Arena 时设 `AI_PRIMARY_PROVIDER=arena` + `ARENA_API_KEY`，模型可用 `AI_<n>_MODEL` 按档位指定（未指定则用 `ARENA_MODEL`，默认 `arena-auto`）；细节见 `docs/Arena API 接入.md`

## 测试

- 单元测试: `vitest` (`vitest.config.ts`, 仅收集 `tests/unit/**/*.test.ts`, 如 `tests/unit/billing/`), 命令 `npm run test` / `npm run test:watch`
- 旧式集成脚本: `tests/` 根目录下大量 `*.test.ts` 为手写断言脚本(`node:assert` + `process.exit`), 通过 `tsx` 单独运行(如 `npm run testpublish`), 不纳入 Vitest

## 工作流限制

- 严格纪律: 禁脑补; 须报告文档/代码冲突; 未经明确指示严禁读取其他文档(.md/.txt/.pdf 等)
- 使用技能: 需要读取 schema.prisma 时使用 `pq` 命令 (详见 `.agents/skills/prisma-query/SKILL.md`)
- Shell: 一律使用 PowerShell, 禁止用 bash/Git Bash/POSIX sh 语法(如 `/dev/null`、`$VAR`、`export`、`ls -la`)作为默认; 确需 POSIX shell 时先说明理由。原因: 本机为 Windows, 用户日常环境是 PowerShell
- 提交推送: 每次任务完成(代码/配置/文档有实际改动)后, 必须 `git add` + `git commit`(中文提交信息, 说明改了什么与为什么) + `git push` 到当前分支, 无需另行询问; 仅当改动为空、或用户明确要求不提交时才跳过, 并在回复中说明原因。修复类提交信息必须写清 **现象 → 根因 → 证据 → 改法**

## 排查与验证纪律（前端交互类强制）

> 由来: 2026-12-05 修「候选列表距底部 N 条预加载」时连续两版判断错误——先把「提前量无效」误判为「生效但体验不到」，再把根因误判为「Polaris 行元素不触发回调」。真因是 IntersectionObserver 先按祖先 overflow 裁剪目标、`rootMargin` 只能扩展视口。两次都是用机制推断代替实测。

- **调参类需求，先证明参数是「活的」**: 改常数/阈值/开关前，必须有运行时证据证明该值被读取并生效（`data-*` 属性、日志、断点、Network 时序）。没有这一步就不要改值后宣布完成——改的可能是一段死代码。
- **浏览器行为不靠推断下结论**: IntersectionObserver / 滚动 / 布局 / 事件 / 裁剪 / 渲染时序 等结论，必须来自可执行验证或实测数据。没有证据时只能表述为「假设」，并同时给出验证手段，不得当作结论陈述。
- **连续 2 次修复无效 → 停止改代码，先做最小对照实验**: 用真实浏览器 fixture 对照多个候选实现并打印量化结果（触发点、距离、时序）。本项目范式: `scripts/verify-prefetch-scroll.ts`（真实 Chromium，内层滚动/窗口滚动两种场景）。
- **验证脚本必须跑线上真实代码**: 通过 esbuild 编译注入 `app/lib/*` 的真实模块，不得另抄一份逻辑，否则验的不是同一个东西。
- **「已修复」必须有用户可自测的二值判定**: 交付说明要写清「在哪一步、应看到什么、不符合说明什么」。预取/缓存这类**无感优化必须有可见反馈**（提示条、计数、`data-*`），否则无法区分「没生效」与「生效但不可感知」。
- **归因要有证据，不甩锅第三方**: 无证据时不得把问题归给框架/组件库（如「某某自定义元素不触发回调」）。反例脚本与结论一并留档，便于复跑。

### 已知陷阱（本项目）

- 列表滚动发生在**内层容器**，`IntersectionObserver` + `rootMargin` 的提前量会被祖先 overflow 裁剪吃掉，永远只在贴底时触发。提前加载一律用 `app/lib/scroll-prefetch.ts` 的 `getDistanceToVisibleBottom()` 几何测量（`getBoundingClientRect` 不受裁剪影响），滚动通知在 `document` 上用捕获阶段监听。
- **React 19 起 JSX 类型只走 `React.JSX`，全局 `JSX` 命名空间不再参与检查。** Polaris Web Components 的 `s-*` 元素由 `@shopify/polaris-types`（以及 `@shopify/app-bridge-types`）声明在**全局** `JSX.IntrinsicElements` 上，必须在 `app/globals.d.ts` 里把它桥接进 `react` 模块的 `JSX`；不桥接会让所有 `s-*` 元素属性集体报 TS2322。官方类型包未收录的 `s-toast` 也在同一文件手写声明。
- **React 19 的 `useRef<T>(null)` 返回 `RefObject<T | null>`**（React 18 返回 `RefObject<T>`）。凡是把 ref 当 prop 往下传的类型，都要写成 `RefObject<T | null>`，否则报 TS2322。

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
