# seat-ledger 生产镜像（add-k8s-deployment）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建上下文必须是仓库根，不是本目录：
#   cd <仓库根> && docker buildx build --platform linux/amd64 \
#     -f services/seat-ledger/Dockerfile -t seat-ledger:<tag> .
# 原因与 seat-router/seat-agent 相同：@jupiter/contracts 与 @jupiter/ledger-client
# 都是 file: 相对路径依赖，npm ci 建立的 symlink 指向仓库布局里的 shared/ 目录，
# 上下文不含 shared/ 时安装直接失败。配套 Dockerfile.dockerignore 把上下文裁剪到
# 本服务与两个 shared 包的源文件。
#
# 阶段结构沿用 seat-agent 已实测的同构模式（services/seat-agent/Dockerfile）：
#   contracts-build — 按根 package-lock 锁定安装并构建 @jupiter/contracts
#                     （npm ci --workspace，替代原裸 npm install 浮动解析）
#   ledger-client-build — 构建 @jupiter/ledger-client（有自己的 package-lock.json，
#                         npm ci 建立对 contracts 的 file:../contracts symlink）
#   build           — 完整依赖 + tsc 编译本服务（typescript 是 devDependency，
#                     构建层必须含 dev，运行层才 --omit=dev）
#   runtime-deps    — 生产依赖树。contracts 走根锁 workspace 安装（--omit=dev），
#                     zod hoist 到 /build/node_modules（运行层随拷 /srv/node_modules）；
#                     ledger-client 与本服务按各自锁文件 npm ci --omit=dev。
#                     npm ci 对 file: 依赖只建 symlink、不安装被链接包自己的依赖
#                     （seat-agent 实测确认），所以 ledger-client 的 pg、本服务自身
#                     pg 都在各自目录内显式装齐。
#   runtime         — 非 root 运行层。镜像内布局与仓库同构（/srv 根），
#                     node_modules/@jupiter/* 的相对 symlink 才能成立。
#
# 与 seat-ledger 源码的对接事实：
# - 服务没有 CLI 入口（src/index.ts 只是 re-export），启动垫片 docker/start.mjs
#   接线 loadConfig + startLedgerServer，不碰 src/、不新增依赖；
# - startLedgerServer 启动时自动跑迁移（src/server.ts），migrations/ 必须随镜像；
# - 健康端点 GET /health/live（恒 200）与 GET /health/ready（SELECT 1 + 迁移
#   pending，失败 503），HEALTHCHECK 用后者对齐 seat-router 模式；
# - 配置全部来自环境变量（DATABASE_URL、ADMIN_TOKENS/OPS_TOKENS 至少一组非空），
#   缺失时 fail-fast，错误信息只含变量名。

# ---- 阶段 1：构建 @jupiter/contracts ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS contracts-build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析；
# WORKDIR 提到 /build 建根清单，dist 仍落在 /build/shared/contracts（下游拷贝路径不变）
WORKDIR /build
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/tsconfig.json shared/contracts/
COPY shared/contracts/src shared/contracts/src
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts && npm run build --workspace @jupiter/contracts

# ---- 阶段 2：构建 @jupiter/ledger-client（依赖 contracts 的 dist 类型）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS ledger-client-build
WORKDIR /build/shared/ledger-client
# contracts 先落位：npm ci 建立的 file:../contracts symlink 指向 /build/shared/contracts
COPY --from=contracts-build /build/shared/contracts /build/shared/contracts
COPY shared/ledger-client/package.json shared/ledger-client/package-lock.json ./
COPY shared/ledger-client/tsconfig.json ./
COPY shared/ledger-client/src ./src
RUN npm ci --no-audit --no-fund && npm run build

# ---- 阶段 3：编译本服务（含 devDependencies，跑 tsc）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /build/services/seat-ledger
# 两个 shared 包（含 dist）先落位，tsc 才能解析 @jupiter/* 的类型
COPY --from=ledger-client-build /build/shared /build/shared
COPY services/seat-ledger/package.json services/seat-ledger/package-lock.json ./
COPY services/seat-ledger/tsconfig.json ./
COPY services/seat-ledger/src ./src
RUN npm ci --no-audit --no-fund && npm run build

# ---- 阶段 4：运行时依赖树（不含 devDependencies）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime-deps
WORKDIR /build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析：
# contracts 走根锁 workspace（zod hoist 到 /build/node_modules）；
# ledger-client 与本服务保持各自锁文件 npm ci
COPY package.json package-lock.json ./
COPY --from=ledger-client-build /build/shared /build/shared
COPY services/seat-ledger/package.json services/seat-ledger/package-lock.json ./services/seat-ledger/
RUN npm ci --omit=dev --no-audit --no-fund --workspace @jupiter/contracts \
    && cd /build/shared/ledger-client && npm ci --omit=dev --no-audit --no-fund \
    && cd /build/services/seat-ledger && npm ci --omit=dev --no-audit --no-fund

# ---- 阶段 5：运行镜像 ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ENV NODE_ENV=production
# 目录布局必须维持 /srv/services/seat-ledger 与 /srv/shared/{contracts,ledger-client}
# 的相对关系：node_modules/@jupiter/* 是相对符号链接，换布局即断链；
# contracts 的 zod hoist 在根 /srv/node_modules，不随拷则运行层 import zod 断链。
WORKDIR /srv/services/seat-ledger
COPY --from=runtime-deps /build/node_modules /srv/node_modules
COPY --from=runtime-deps /build/shared/contracts /srv/shared/contracts
COPY --from=runtime-deps /build/shared/ledger-client /srv/shared/ledger-client
COPY --from=runtime-deps /build/services/seat-ledger/node_modules ./node_modules
COPY --from=build /build/services/seat-ledger/dist ./dist
COPY services/seat-ledger/migrations ./migrations
COPY services/seat-ledger/package.json ./package.json
COPY services/seat-ledger/docker/start.mjs ./docker/start.mjs
USER node
# 冒烟：验证运行层依赖可解析（config.js 引 zod 与 @jupiter/contracts 链路）。
# 期望输出「seat-ledger runtime deps OK」；报 ERR_MODULE_NOT_FOUND 即构建失败。
RUN node --input-type=module -e "await import('./dist/config.js'); await import('pg'); console.log('seat-ledger runtime deps OK')"
EXPOSE 3100
# 就绪探针：SELECT 1 失败或迁移 pending 非空时 /health/ready 返回 503，编排平台据此摘流量
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "docker/start.mjs"]
