# agy-shell 生产镜像（tasks.md 4.2 / 实施计划 Task 12）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建命令（必须在仓库根执行）：
#   docker build -f services/agy-shell/Dockerfile -t jupiter-agy-shell:dev .
#
# 为什么 context 是仓库根：本服务依赖 @jupiter/contracts = file:../../shared/contracts，
# 相对路径与 contracts 的 dist 构建产物都要进构建上下文，services/agy-shell 单目录
# context 覆盖不到。配套的 services/agy-shell/Dockerfile.dockerignore（BuildKit 按本
# Dockerfile 自动加载）把上下文裁剪到只含本服务与 shared/contracts 的源文件，
# node_modules/dist 都不进上下文，不影响仓库内其他构建。
#
# 与计划文字的偏差：计划原文写「构建层 npm ci --omit=dev + tsc」，但 typescript 是
# devDependency，字面执行找不到 tsc。实际落法：构建层完整 npm ci（含 dev），运行层
# 才 npm ci --omit=dev。
#
# 阶段说明：
#   contracts-build — 按根 package-lock 锁定安装并构建 @jupiter/contracts
#                     （npm ci --workspace，替代原裸 npm install 浮动解析）
#   build           — 完整依赖 + tsc 编译本服务
#   runtime-deps    — 生产依赖树。contracts 走根锁 workspace 安装（--omit=dev），
#                     其 zod 被 hoist 到 /srv/node_modules；本服务按自身锁文件
#                     npm ci --omit=dev。contracts 经 symlink
#                     （node_modules/@jupiter/contracts -> ../../../../shared/contracts）
#                     接入，npm 只建链、不安装被链接包自己的依赖，
#                     否则运行期 ERR_MODULE_NOT_FOUND（已在本仓容器布局模拟中实测确认）。
#   runtime         — 非 root 运行层，镜像内布局与仓库一致（/srv 根），
#                     使上述相对 symlink 与 seat-agent 的兄弟目录缺省解析都成立。

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS contracts-build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析；
# WORKDIR 提到 /srv 建根清单，dist 仍落在 /srv/shared/contracts（下游拷贝路径不变）
WORKDIR /srv
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/tsconfig.json shared/contracts/
COPY shared/contracts/src shared/contracts/src
# ledger-client 同法构建（complete-ledger-pipeline 后 agy-shell 依赖它；漏拷会让
# 本服务 tsc 报 TS2307——2026-12-29 首次重建实锤）
COPY shared/ledger-client/package.json shared/ledger-client/tsconfig.json shared/ledger-client/
COPY shared/ledger-client/src shared/ledger-client/src
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/ledger-client && npm run build --workspace @jupiter/contracts && npm run build --workspace @jupiter/ledger-client

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /srv/services/agy-shell
# contracts-build 的产物先落位：npm ci 建立的相对 symlink 指向 /srv/shared/contracts，
# 不先放好会让本层 tsc 报 TS2307（Cannot find module '@jupiter/contracts'）。
COPY --from=contracts-build /srv/shared/contracts /srv/shared/contracts
COPY --from=contracts-build /srv/shared/ledger-client /srv/shared/ledger-client
COPY services/agy-shell/package.json services/agy-shell/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/agy-shell/tsconfig.json ./
COPY services/agy-shell/src ./src
# contracts dist 的 d.ts 以裸 'zod' 引用类型；本层 /srv 上没有根 node_modules，
# TS7 对该引用的解析不稳定（2026-12-29 真机实锤：ModalityCounts 推断丢字段）。
# 在 contracts 包旁显式放置 zod，让解析确定性命中本服务同一份 zod。
RUN mkdir -p /srv/shared/contracts/node_modules /srv/shared/ledger-client/node_modules && \
    ln -s /srv/services/agy-shell/node_modules/zod /srv/shared/contracts/node_modules/zod && \
    ln -s /srv/services/agy-shell/node_modules/zod /srv/shared/ledger-client/node_modules/zod && \
    ln -s /srv/node_modules/pg /srv/shared/ledger-client/node_modules/pg 2>/dev/null || true
RUN npm run build

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime-deps
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析：
# contracts 的 zod 被 hoist 到 /srv/node_modules，运行层整树拷 /srv 自动带上
WORKDIR /srv
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/
COPY shared/ledger-client/package.json shared/ledger-client/
RUN npm ci --omit=dev --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/ledger-client
WORKDIR /srv/services/agy-shell
COPY services/agy-shell/package.json services/agy-shell/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
WORKDIR /srv/services/agy-shell
COPY --from=runtime-deps /srv /srv
COPY --from=contracts-build /srv/shared/contracts/dist /srv/shared/contracts/dist
COPY --from=contracts-build /srv/shared/ledger-client/dist /srv/shared/ledger-client/dist
COPY --from=build /srv/services/agy-shell/dist ./dist
# fixtures/fake-agy.mjs 仅宿主机测试经源码相对路径使用，不进生产镜像。
# 物化 @jupiter/{contracts,ledger-client}：service node_modules 里它们是相对路径
# symlink（../../../../shared/…），运行树会被 seed-agy-shell 整目录 cp 进 seat-agent
# Pod 的 emptyDir，symlink 在那边解析到 seat-agent 镜像的 /srv/shared——seat-agent
# 不依赖 ledger-client，命中不存在（2026-12-29 真机实锤 ERR_MODULE_NOT_FOUND）。
# 物化后运行树自包含，不依赖宿主镜像布局；# 根 hoist 树（/srv/node_modules：zod/pg 及 pg 传递依赖）整树并入 service
# node_modules——seed 后 pg 等仍可解析（2026-12-29 二次实锤 pg 缺席）。
RUN rm -f /srv/services/agy-shell/node_modules/@jupiter/contracts \
 && rm -f /srv/services/agy-shell/node_modules/@jupiter/ledger-client \
 && cp -rL /srv/node_modules/. /srv/services/agy-shell/node_modules/ \
 && cp -rL /srv/shared/contracts /srv/services/agy-shell/node_modules/@jupiter/contracts \
 && cp -rL /srv/shared/ledger-client /srv/services/agy-shell/node_modules/@jupiter/ledger-client \
 && rm -rf /srv/services/agy-shell/node_modules/@jupiter/contracts/node_modules \
 && rm -rf /srv/services/agy-shell/node_modules/@jupiter/ledger-client/node_modules
# 冒烟：seed 物化树形态下依赖可解析（不依赖任何 symlink）。
RUN cd /srv/services/agy-shell && node --input-type=module -e "await import('@jupiter/ledger-client'); await import('@jupiter/contracts'); await import('pg'); console.log('agy-shell seed-selfcontained OK')"

ENV NODE_ENV=production
USER node
# 冒烟：验证运行层依赖可解析。期望输出「agy-shell runtime deps OK」；
# 报 ERR_MODULE_NOT_FOUND 即 contracts symlink 或生产依赖树断了，构建必须判失败。
RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('@jupiter/ledger-client'); await import('zod'); await import('@deepseek-ai/dsh-llm'); await import('@deepseek-ai/dsh-attachment'); console.log('agy-shell runtime deps OK')"

# agy-shell 实际监听地址硬编码 127.0.0.1（services/agy-shell/src/server.ts listen 调用），
# EXPOSE 只是文档声明；跨容器/宿主访问需先改监听地址，见 runbook 遗留事项。
EXPOSE 8787
CMD ["node", "dist/main.js"]
