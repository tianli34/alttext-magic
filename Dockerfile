# ============================================================================
# alttext-magic 生产镜像（Railway 部署用）
# 说明：
#   - 仓库只提交 pnpm-lock 之外的锁文件（.gitignore 忽略 pnpm-lock.yaml），
#     因此安装阶段使用 --no-frozen-lockfile。
#   - 同一镜像内含两套入口：
#       web    → dist-worker/server/web-server.js（默认 CMD）
#       worker → dist-worker/worker/bootstrap.js
#                 （部署平台覆盖为 `node --import tsx ./dist-worker/worker/bootstrap.js`，
#                   因 tsc 产物保留了无扩展名的相对导入，需 tsx 的 ESM 解析兜底）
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

COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml .npmrc ./
COPY prisma ./prisma
COPY prisma.config.ts ./

RUN pnpm install --no-frozen-lockfile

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

EXPOSE 3000

# 默认入口：迁移 + web + worker 三合一（Railway 免费计划仅 3 个服务名额）
CMD ["node", "./scripts/start.mjs"]
