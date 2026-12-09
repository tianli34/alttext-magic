# ============================================================================
# alttext-magic 生产镜像（Railway 部署用）
# 说明：
#   - pnpm-lock.yaml 已提交进仓库，安装阶段强制 --frozen-lockfile。
#     原因：曾用 --no-frozen-lockfile，每次构建都会重新解析传递依赖，
#     一旦解析到「刚发布、tarball 尚未同步到 CDN」的版本（如
#     electron-to-chromium@1.5.497），构建就会 ERR_PNPM_FETCH_404 失败。
#     改了 package.json 依赖后必须本地重跑 pnpm install 并提交锁文件，
#     否则构建会在 deps 阶段直接失败（这是有意的：宁可失败也不要静默漂移）。
#   - 同一镜像内含两套入口：
#       web    → dist-worker/server/web-server.js（默认 CMD）
#       worker → dist-worker/worker/bootstrap.js
#                 （由 scripts/start.mjs 以 `--import scripts/esm-resolve-hook.mjs` 拉起：
#                   tsc 产物保留了无扩展名的相对导入，需要一个 ESM 解析兜底。
#                   2026-12-09 由 tsx 换成该同步解析钩子，省掉 tsx/esbuild 约 23MB 常驻内存）
#   - server/web-server.ts 以 `../build/server/index.js` 载入 RR 构建产物，
#     故编译产物需落在 dist-worker/build 下。
# ============================================================================

FROM node:22-bookworm-slim AS base

ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    CI=true

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable \
    && corepack prepare pnpm@10.32.1 --activate

WORKDIR /app

# ── 依赖安装 ────────────────────────────────────────────────
FROM base AS deps

# prisma generate 需要读取 prisma.config.ts 中的 DATABASE_URL，
# 构建期用占位值即可，不会真正连接数据库。
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"

# 锁文件必须存在：缺失时让 COPY 直接失败，而不是退化成重新解析依赖。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY prisma ./prisma
COPY prisma.config.ts ./

RUN pnpm install --frozen-lockfile

# ── 构建 ────────────────────────────────────────────────────
FROM deps AS build

COPY . .

# dist-worker/build 供 web-server 用 `../build/server/index.js` 载入 RR 产物；
# 同一份 build/client 由 web-server 作为静态资源根目录，缺它会导致 /assets/* 全 404。
RUN pnpm exec prisma generate \
    && pnpm run build \
    && pnpm run build:worker \
    && mkdir -p dist-worker/build \
    && cp -r build/. dist-worker/build/ \
    && test -d dist-worker/build/client/assets \
    && test -f dist-worker/build/server/index.js

# ── 运行时 ──────────────────────────────────────────────────
FROM base AS runner

ENV NODE_ENV=production \
    PORT=3000

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/dist-worker ./dist-worker
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/prisma.config.ts ./prisma.config.ts
COPY scripts/start.mjs ./scripts/start.mjs
# worker 的 ESM 解析钩子：start.mjs 以 --import 传入，缺它 worker 会 ERR_MODULE_NOT_FOUND
COPY scripts/esm-resolve-hook.mjs ./scripts/esm-resolve-hook.mjs

EXPOSE 3000

# 默认入口：迁移 + web + worker 三合一（Railway 免费计划仅 3 个服务名额）
CMD ["node", "./scripts/start.mjs"]
