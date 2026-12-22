# seat-router 生产镜像。
#
# 构建上下文必须是仓库根，不是本目录：
#   cd <仓库根> && docker build -f services/seat-router/Dockerfile -t seat-router:<tag> .
# 原因：package.json 里 @jupiter/contracts 是 file:../../shared/contracts 依赖，
# npm 会在 node_modules/@jupiter/contracts 写入指向仓库根 shared/contracts 的相对符号链接，
# 上下文不含 shared/contracts 时 npm ci 直接失败（Task 8 报告遗留项 5）。
#
# 镜像内容约束（Task 10 brief）：
# - 基础镜像 node:22-slim（Node 22 LTS，满足 engines >=22.13.0 <23）；
# - 非 root 用户 node 运行；
# - 只装生产依赖（npm ci --omit=dev），不含 vitest/typescript 等开发依赖与 .env；
# - 三个准入 Lua 脚本（rpm.lua、concurrency.lua、concurrency-renew.lua）显式拷进
#   dist/admission/scripts/：tsc 只编译 .ts，不会复制 .lua（Task 6/7 遗留）；
# - migrations/ 随镜像携带，可用一次性容器执行 `npm run migrate`。

# ---- 阶段 1：构建产物（含 devDependencies，跑 tsc）----
FROM node:22-slim AS build
WORKDIR /build
# 共享契约包先装先编：seat-router 的运行时类型与指标名校验来自它的 dist/
COPY shared/contracts/ shared/contracts/
RUN cd shared/contracts && npm install --no-audit --no-fund && npm run build
# 服务依赖按 package-lock.json 锁定安装
COPY services/seat-router/package.json services/seat-router/package-lock.json services/seat-router/
COPY services/seat-router/tsconfig.json services/seat-router/
RUN cd services/seat-router && npm ci --no-audit --no-fund
COPY services/seat-router/src/ services/seat-router/src/
COPY services/seat-router/migrations/ services/seat-router/migrations/
RUN cd services/seat-router && npm run build \
    && mkdir -p dist/admission/scripts \
    && cp src/admission/scripts/*.lua dist/admission/scripts/ \
    && ls dist/admission/scripts

# ---- 阶段 2：生产依赖（不含 devDependencies）----
FROM node:22-slim AS prod-deps
WORKDIR /build
COPY shared/contracts/ shared/contracts/
COPY services/seat-router/package.json services/seat-router/package-lock.json services/seat-router/
RUN cd services/seat-router && npm ci --omit=dev --no-audit --no-fund

# ---- 阶段 3：运行镜像 ----
FROM node:22-slim
ENV NODE_ENV=production
# 目录布局必须维持 <root>/services/seat-router 与 <root>/shared/contracts 的相对关系：
# 阶段 2 的 node_modules/@jupiter/contracts 是相对符号链接（../../../../shared/contracts），
# 换任何布局都会断链，@jupiter/contracts 解析失败。
WORKDIR /app/services/seat-router
COPY --from=prod-deps /build/services/seat-router/node_modules ./node_modules
COPY --from=build /build/services/seat-router/dist ./dist
COPY --from=build /build/services/seat-router/migrations ./migrations
COPY --from=build /build/services/seat-router/package.json ./package.json
COPY --from=build /build/shared/contracts /app/shared/contracts
# 官方镜像内置的非 root 用户；生产进程不以 root 运行
USER node
EXPOSE 3000
# 就绪探针：依赖（PG/Redis）任一不可用时容器转 unhealthy，编排平台据此摘流量
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
