# assistant-adapter 生产镜像（p0-adapter-deploy）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建上下文必须是仓库根，不是本目录：
#   cd <仓库根> && docker buildx build --platform linux/amd64 \
#     -f services/assistant-adapter/Dockerfile -t assistant-adapter:<tag> .
# 原因与 seat-ledger/seat-router 相同：@jupiter/contracts 与 @jupiter/admission 都是
# file: 相对路径依赖，npm ci 建立的 symlink 指向仓库布局里的 shared/ 目录，
# 上下文不含 shared/ 时安装直接失败。配套 Dockerfile.dockerignore 把上下文裁剪到
# 本服务与三个 shared 包（contracts/admission/ledger-client）的源文件。
#
# 阶段结构沿用 seat-ledger 已实测的同构模式（services/seat-ledger/Dockerfile）：
#   contracts-build — 按根 package-lock 锁定安装并构建 @jupiter/contracts
#                     （npm ci --workspace，替代原裸 npm install 浮动解析）
#   admission-build — 按根 package-lock 锁定安装并构建 @jupiter/admission
#                     （npm ci --workspace）。现状 admission 的 package.json 与源码
#                     都不依赖 contracts（错误码/关联 ID 只靠字面量文本对齐），
#                     contracts 先落位属前瞻性排序：admission 日后引入
#                     @jupiter/contracts 时本层免重排。
#   ledger-client-build — 按自身锁文件安装并构建 @jupiter/ledger-client
#                     （依赖 contracts 的 dist 类型，contracts 先落位；
#                     complete-ledger-pipeline 引入，缺它容器内 tsc 报 TS2307）
#   build           — 完整依赖 + tsc 编译本服务（typescript 是 devDependency，
#                     构建层必须含 dev，运行层才 --omit=dev）
#   runtime-deps    — 生产依赖树。contracts/admission/ledger-client 三包按根锁
#                     workspace 一起安装（--omit=dev），依赖全 hoist 到
#                     /build/node_modules（运行层随拷 /srv/node_modules）；本服务
#                     按自身锁文件 npm ci --omit=dev。
#                     npm ci 对 file: 依赖只建 symlink、不安装被链接包自己的依赖
#                     （seat-agent 实测确认）。shared 三包从构建阶段整树拷入
#                     （含 dist）；只拷 package.json 的话 dist 不在本层，运行层
#                     @jupiter/*/dist 断链（2026-12-26 首次构建实测失败点）。
#   runtime         — 非 root 运行层。镜像内布局与仓库同构（/srv 根），
#                     node_modules/@jupiter/* 的相对 symlink 才能成立。
#                     只拷包根（package.json + dist + 生产 node_modules），
#                     src/test/devDependencies 一律不进运行层。
#
# 与 assistant-adapter 源码的对接事实：
# - 进程入口是 dist/index.js（src/index.ts；tsconfig rootDir=src、outDir=dist），
#   index.ts 自带 main() 装配与 SIGTERM/SIGINT 优雅关闭，exec 形式 CMD 信号可达，
#   不需要 seat-ledger 那样的 docker/start.mjs 启动垫片；
# - 无 migrations：准入数据复用 seat-router 管理面同一套 control-plane PostgreSQL
#   （只读查询），服务自身不建表不迁移，迁移 Job 不适用；
# - 健康端点 GET /health/live（恒 200）与 GET /health/ready（PG SELECT 1 + Redis
#   PING，任一失败 503），见 shared/admission registerHealthRoutes（app.ts 接线）；
# - 配置全部来自环境变量（必填：GE_PROJECT_ID、GE_APP_ID、ADAPTER_DATABASE_URL、
#   ADAPTER_REDIS_URL），缺失时 fail-fast，错误信息只含变量名。

# ---- 阶段 1：构建 @jupiter/contracts ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS contracts-build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析；
# WORKDIR 提到 /build 建根清单，dist 仍落在 /build/shared/contracts（下游拷贝路径不变）
WORKDIR /build
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/tsconfig.json shared/contracts/
COPY shared/contracts/src shared/contracts/src
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts && npm run build --workspace @jupiter/contracts

# ---- 阶段 2：构建 @jupiter/admission ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS admission-build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析
WORKDIR /build
# contracts 先落位（现状无代码依赖，见文件头说明）
COPY --from=contracts-build /build/shared/contracts /build/shared/contracts
COPY package.json package-lock.json ./
COPY shared/admission/package.json shared/admission/tsconfig.json shared/admission/
COPY shared/admission/src shared/admission/src
RUN npm ci --no-audit --no-fund --workspace @jupiter/admission && npm run build --workspace @jupiter/admission

# ---- 阶段 3：构建 @jupiter/ledger-client（依赖 contracts 的 dist 类型）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS ledger-client-build
# contracts 先落位：npm ci 建立的 file:../contracts symlink 指向 /build/shared/contracts
COPY --from=contracts-build /build/shared/contracts /build/shared/contracts
WORKDIR /build/shared/ledger-client
COPY shared/ledger-client/package.json shared/ledger-client/package-lock.json ./
COPY shared/ledger-client/tsconfig.json ./
COPY shared/ledger-client/src ./src
RUN npm ci --no-audit --no-fund && npm run build

# ---- 阶段 4：编译本服务（含 devDependencies，跑 tsc）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /build/services/assistant-adapter
# 三个 shared 包（含 dist）先落位，npm ci 建立的相对 symlink 才能解析 @jupiter/*
# 的类型，否则 tsc 报 TS2307（Cannot find module '@jupiter/contracts'）。
COPY --from=contracts-build /build/shared/contracts /build/shared/contracts
COPY --from=admission-build /build/shared/admission /build/shared/admission
COPY --from=ledger-client-build /build/shared/ledger-client /build/shared/ledger-client
# admission 的 dist d.ts 引用 fastify/ioredis 类型（含 declare module 'fastify' 增强），
# 其依赖已按根锁 hoist 到 admission-build 的 /build/node_modules；本阶段只拷包目录的话
# tsc 解析不到这些类型，服务编译报 TS2339/TS2741（2026-12-28 本地构建实测失败点）。
COPY --from=admission-build /build/node_modules /build/node_modules
COPY services/assistant-adapter/package.json services/assistant-adapter/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/assistant-adapter/tsconfig.json ./
COPY services/assistant-adapter/src ./src
RUN npm run build

# ---- 阶段 5：运行时依赖树（不含 devDependencies）----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime-deps
WORKDIR /build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析。
# shared 三包从各自构建阶段整树拷入（含 dist），随后 --omit=dev 剪掉 devDependencies；
# 只拷 package.json 的话 dist 不在本层，运行层 @jupiter/*/dist 断链（首次构建实测失败点）。
# contracts/admission/ledger-client 三包生产依赖按根锁 workspace 一起安装并 hoist 到
# /build/node_modules（ipaddr.js/fastify/ioredis/zod/pg 全在根，@jupiter/* 三 symlink
# 同层）。不要在 /build/shared/ledger-client 里单独 npm ci：npm 会把 workspace 根
# /build/node_modules 重装成 ledger-client 单包依赖树，剪掉 admission 的提升依赖
# （2026-12-29 构建实测：冒烟报 Cannot find package 'ipaddr.js' from
# shared/admission/dist/ip.js）。
COPY package.json package-lock.json ./
COPY --from=contracts-build /build/shared/contracts /build/shared/contracts
COPY --from=admission-build /build/shared/admission /build/shared/admission
COPY --from=ledger-client-build /build/shared/ledger-client /build/shared/ledger-client
COPY services/assistant-adapter/package.json services/assistant-adapter/package-lock.json ./services/assistant-adapter/
RUN rm -rf /build/shared/ledger-client/node_modules \
    && npm ci --omit=dev --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/admission \
    --workspace @jupiter/ledger-client \
    && cd /build/services/assistant-adapter && npm ci --omit=dev --no-audit --no-fund

# ---- 阶段 6：运行镜像 ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ENV NODE_ENV=production
# 目录布局必须维持 /srv/services/assistant-adapter 与
# /srv/shared/{contracts,admission,ledger-client}
# 的相对关系：node_modules/@jupiter/* 是相对符号链接（../../../../shared/*），换布局即断链；
# shared 生产依赖 hoist 在根 /srv/node_modules，不随拷则运行层 import zod/fastify 断链。
WORKDIR /srv/services/assistant-adapter
COPY --from=runtime-deps /build/node_modules /srv/node_modules
COPY --from=runtime-deps /build/shared/contracts /srv/shared/contracts
COPY --from=runtime-deps /build/shared/admission /srv/shared/admission
COPY --from=runtime-deps /build/shared/ledger-client /srv/shared/ledger-client
COPY --from=runtime-deps /build/services/assistant-adapter/node_modules ./node_modules
COPY --from=build /build/services/assistant-adapter/dist ./dist
COPY services/assistant-adapter/package.json ./package.json
USER node
# 冒烟：验证运行层依赖可解析。dist/config.js 引 zod 与 @jupiter/contracts 链路，
# @jupiter/admission 引 fastify/ioredis/ipaddr.js，@jupiter/ledger-client 是台账
# 上报依赖，pg 是本服务准入存储依赖。
# 期望输出「assistant-adapter runtime deps OK」；报 ERR_MODULE_NOT_FOUND 即构建失败。
# 不 import dist/index.js：入口会执行 loadConfig，缺环境变量即退出并弄红构建。
RUN node --input-type=module -e "await import('./dist/config.js'); await import('@jupiter/admission'); await import('@jupiter/ledger-client'); await import('pg'); console.log('assistant-adapter runtime deps OK')"
EXPOSE 3000
# 存活探针：/health/live 恒 200，进程可响应即通过。依赖故障不在此反映（摘流量交给
# k8s readinessProbe 的 /health/ready），与 k8s 清单的 liveness/readiness 分工一致。
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# exec 形式：SIGTERM 直达 node 进程，index.ts 的优雅关闭序列（server.close →
# app.close → redis.close → pool.end）可达。
CMD ["node", "dist/index.js"]
