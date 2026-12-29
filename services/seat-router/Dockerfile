# seat-router 生产镜像。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建上下文必须是仓库根，不是本目录：
#   cd <仓库根> && docker build -f services/seat-router/Dockerfile -t seat-router:<tag> .
# 原因：package.json 里 @jupiter/contracts 是 file:../../shared/contracts 依赖，
# npm 会在 node_modules/@jupiter/contracts 写入指向仓库根 shared/contracts 的相对符号链接，
# 上下文不含 shared/contracts 时 npm ci 直接失败（Task 8 报告遗留项 5）；
# @jupiter/admission（file:../../shared/admission）同理，上下文必须携带 shared/admission；
# @jupiter/ledger-client（file:../../shared/ledger-client）同理，上下文必须携带
# shared/ledger-client（complete-ledger-pipeline 引入，缺它容器内 tsc 报 TS2307）。
#
# 镜像内容约束（Task 10 brief）：
# - 基础镜像 node:22-slim（钉 digest 见上；Node 22 LTS，满足 engines >=22.13.0 <23）；
# - 非 root 用户 node 运行；
# - 只装生产依赖（npm ci --omit=dev），不含 vitest/typescript 等开发依赖与 .env；
# - 准入脚本已内联于 @jupiter/admission（随其 dist 交付，镜像内不再有独立 .lua 文件）；
# - migrations/ 随镜像携带，可用一次性容器执行 `npm run migrate`。

# ---- 阶段 1：构建产物（含 devDependencies，跑 tsc）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析
COPY package.json package-lock.json ./
# 共享契约包先装先编：seat-router 的运行时类型与指标名校验来自它的 dist/
COPY shared/contracts/ shared/contracts/
COPY shared/admission/ shared/admission/
COPY shared/ledger-client/ shared/ledger-client/
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/admission \
  --workspace @jupiter/ledger-client \
  && npm run build --workspace @jupiter/contracts && npm run build --workspace @jupiter/admission \
  && npm run build --workspace @jupiter/ledger-client
# 服务依赖按 package-lock.json 锁定安装
COPY services/seat-router/package.json services/seat-router/package-lock.json services/seat-router/
COPY services/seat-router/tsconfig.json services/seat-router/
RUN cd services/seat-router && npm ci --no-audit --no-fund
COPY services/seat-router/src/ services/seat-router/src/
COPY services/seat-router/migrations/ services/seat-router/migrations/
RUN cd services/seat-router && npm run build

# ---- 阶段 2：运行时依赖（不含 devDependencies）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime-deps
WORKDIR /build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析。
# shared 生产依赖按根锁 workspace 安装并 hoist 到 /build/node_modules
# （含 @jupiter/* 相对 symlink 与 zod/fastify 等），运行层须随拷 /build/node_modules。
COPY package.json package-lock.json ./
# shared 三包整树取自 build 阶段（含 dist），只拷 package.json 的话运行层 dist 断链
COPY --from=build /build/shared/contracts /build/shared/contracts
COPY --from=build /build/shared/admission /build/shared/admission
COPY --from=build /build/shared/ledger-client /build/shared/ledger-client
COPY services/seat-router/package.json services/seat-router/package-lock.json services/seat-router/
RUN npm ci --omit=dev --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/admission \
  --workspace @jupiter/ledger-client \
  && cd services/seat-router && npm ci --omit=dev --no-audit --no-fund

# ---- 阶段 3：运行镜像 ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ENV NODE_ENV=production
# 目录布局必须维持 /app/services/seat-router 与 /app/shared/{contracts,admission,ledger-client}
# 的相对关系：
# /app/node_modules/@jupiter/* 与 services/seat-router/node_modules/@jupiter/* 都是相对符号链接
# 指向 ../../shared/*，与仓库布局同构；换任何布局都会断链，
# 三个 @jupiter 包解析失败。准入脚本内联在 @jupiter/admission 的 dist 里，随包携带。
WORKDIR /app/services/seat-router
COPY --from=runtime-deps /build/services/seat-router/node_modules ./node_modules
# shared 生产依赖树 hoist 在 /build/node_modules（zod/fastify 等 + @jupiter/* symlink）
COPY --from=runtime-deps /build/node_modules /app/node_modules
COPY --from=runtime-deps /build/shared/contracts /app/shared/contracts
COPY --from=runtime-deps /build/shared/admission /app/shared/admission
COPY --from=runtime-deps /build/shared/ledger-client /app/shared/ledger-client
COPY --from=build /build/services/seat-router/dist ./dist
COPY --from=build /build/services/seat-router/migrations ./migrations
COPY --from=build /build/services/seat-router/package.json ./package.json
# 冒烟：验证运行层依赖可解析。期望输出「seat-router runtime deps OK」；
# 报 ERR_MODULE_NOT_FOUND 即 @jupiter/* symlink 或 hoist 依赖树断了，构建必须判失败。
RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('@jupiter/admission'); await import('@jupiter/ledger-client'); console.log('seat-router runtime deps OK')"
# 官方镜像内置的非 root 用户；生产进程不以 root 运行
USER node
EXPOSE 3000
# 就绪探针：依赖（PG/Redis）任一不可用时容器转 unhealthy，编排平台据此摘流量
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
