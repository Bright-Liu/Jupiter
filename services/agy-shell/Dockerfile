# agy-shell 生产镜像（tasks.md 4.2 / 实施计划 Task 12）。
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
#   contracts-build — 构建 @jupiter/contracts（它没有 lockfile，用 npm install）
#   build           — 完整依赖 + tsc 编译本服务
#   runtime-deps    — 生产依赖树。contracts 经 symlink
#                     （node_modules/@jupiter/contracts -> ../../../../shared/contracts）
#                     接入，npm ci 只建链、不安装 contracts 自己的依赖，其 zod 必须由
#                     contracts 目录内 npm install --omit=dev 提供，否则运行期
#                     ERR_MODULE_NOT_FOUND（已在本仓容器布局模拟中实测确认）。
#   runtime         — 非 root 运行层，镜像内布局与仓库一致（/srv 根），
#                     使上述相对 symlink 与 seat-agent 的兄弟目录缺省解析都成立。

FROM node:22-bookworm-slim AS contracts-build
WORKDIR /srv/shared/contracts
COPY shared/contracts/package.json shared/contracts/tsconfig.json ./
COPY shared/contracts/src ./src
RUN npm install --no-audit --no-fund && npm run build

FROM node:22-bookworm-slim AS build
WORKDIR /srv/services/agy-shell
# contracts-build 的产物先落位：npm ci 建立的相对 symlink 指向 /srv/shared/contracts，
# 不先放好会让本层 tsc 报 TS2307（Cannot find module '@jupiter/contracts'）。
COPY --from=contracts-build /srv/shared/contracts /srv/shared/contracts
COPY services/agy-shell/package.json services/agy-shell/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/agy-shell/tsconfig.json ./
COPY services/agy-shell/src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime-deps
WORKDIR /srv/shared/contracts
COPY shared/contracts/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
WORKDIR /srv/services/agy-shell
COPY services/agy-shell/package.json services/agy-shell/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
WORKDIR /srv/services/agy-shell
COPY --from=runtime-deps /srv /srv
COPY --from=contracts-build /srv/shared/contracts/dist /srv/shared/contracts/dist
COPY --from=build /srv/services/agy-shell/dist ./dist
# fixtures/fake-agy.mjs 仅离线冒烟用（测试把 AGY_BIN 指向它）；生产镜像可删除本行。
COPY services/agy-shell/fixtures ./fixtures

ENV NODE_ENV=production
USER node
# 冒烟：验证运行层依赖可解析。期望输出「agy-shell runtime deps OK」；
# 报 ERR_MODULE_NOT_FOUND 即 contracts symlink 或生产依赖树断了，构建必须判失败。
RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('zod'); await import('@deepseek-ai/dsh-llm'); await import('@deepseek-ai/dsh-attachment'); console.log('agy-shell runtime deps OK')"

# agy-shell 实际监听地址硬编码 127.0.0.1（services/agy-shell/src/server.ts listen 调用），
# EXPOSE 只是文档声明；跨容器/宿主访问需先改监听地址，见 runbook 遗留事项。
EXPOSE 8787
CMD ["node", "dist/main.js"]
