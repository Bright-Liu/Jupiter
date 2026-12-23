# seat-agent 生产镜像（tasks.md 4.2 / 实施计划 Task 12）。
#
# 构建命令（必须在仓库根执行）：
#   docker build -f services/seat-agent/Dockerfile -t jupiter-seat-agent:dev .
#
# 为什么 context 是仓库根：本服务依赖 @jupiter/contracts = file:../../shared/contracts，
# 相对路径与 contracts 的 dist 构建产物都要进构建上下文，services/seat-agent 单目录
# context 覆盖不到。配套的 services/seat-agent/Dockerfile.dockerignore（BuildKit 按本
# Dockerfile 自动加载）把上下文裁剪到只含本服务与 shared/contracts 的源文件，
# node_modules/dist 都不进上下文，不影响仓库内其他构建。
#
# 与计划文字的偏差：计划原文写「构建层 npm ci --omit=dev + tsc」，但 typescript 是
# devDependency，字面执行找不到 tsc。实际落法：构建层完整 npm ci（含 dev），运行层
# 才 npm ci --omit=dev。
#
# 阶段说明（与 services/agy-shell/Dockerfile 同构）：
#   contracts-build — 构建 @jupiter/contracts（它没有 lockfile，用 npm install）
#   build           — 完整依赖 + tsc 编译本服务
#   runtime-deps    — 生产依赖树。contracts 经 symlink
#                     （node_modules/@jupiter/contracts -> ../../../../shared/contracts）
#                     接入，npm ci 只建链、不安装 contracts 自己的依赖，其 zod 必须由
#                     contracts 目录内 npm install --omit=dev 提供，否则运行期
#                     ERR_MODULE_NOT_FOUND（已在本仓容器布局模拟中实测确认）。
#   runtime         — 非 root 运行层，镜像内布局与仓库一致（/srv 根），
#                     使上述相对 symlink 成立，且 AGY_AGENT_SHELL_ENTRY 缺省解析
#                     （dist/config.js 的 ../../agy-shell/dist/main.js，src/config.ts
#                     defaultShellEntry「同层部署」注释）正好落在挂载点，见 runbook。

FROM node:22-bookworm-slim AS contracts-build
WORKDIR /srv/shared/contracts
COPY shared/contracts/package.json shared/contracts/tsconfig.json ./
COPY shared/contracts/src ./src
RUN npm install --no-audit --no-fund && npm run build

FROM node:22-bookworm-slim AS build
WORKDIR /srv/services/seat-agent
# contracts-build 的产物先落位：npm ci 建立的相对 symlink 指向 /srv/shared/contracts，
# 不先放好会让本层 tsc 报 TS2307（Cannot find module '@jupiter/contracts'）。
COPY --from=contracts-build /srv/shared/contracts /srv/shared/contracts
COPY services/seat-agent/package.json services/seat-agent/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/seat-agent/tsconfig.json ./
COPY services/seat-agent/src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime-deps
WORKDIR /srv/shared/contracts
COPY shared/contracts/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
WORKDIR /srv/services/seat-agent
COPY services/seat-agent/package.json services/seat-agent/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
WORKDIR /srv/services/seat-agent
COPY --from=runtime-deps /srv /srv
COPY --from=contracts-build /srv/shared/contracts/dist /srv/shared/contracts/dist
COPY --from=build /srv/services/seat-agent/dist ./dist

ENV NODE_ENV=production
USER node
# 冒烟：验证运行层依赖可解析（fastify 是本服务除 contracts 外的全部生产依赖）。
# 期望输出「seat-agent runtime deps OK」；报 ERR_MODULE_NOT_FOUND 即构建失败。
RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('fastify'); console.log('seat-agent runtime deps OK')"

# 本镜像不包含 agy-shell 运行树：seat-agent 拉起的 agy-shell 子进程入口由
# AGY_AGENT_SHELL_ENTRY 指定（缺省解析兄弟目录 services/agy-shell/dist/main.js），
# 部署时须把 agy-shell 的 dist 与 node_modules 挂到 /srv/services/agy-shell，
# 具体挂载方案与升级陷阱见 services/seat-agent/docs/runbook.md。
# seat-agent 自身管理接口缺省端口 8790（AGENT_PORT）；未配置 AGENT_SERVICE_TOKEN 时
# 强制 127.0.0.1 监听，EXPOSE 不代表可从宿主直达。其拉起的 agy-shell 子进程一律
# AGY_SHELL_PORT=0 内核分配端口（src/shell-process.ts），不走本容器的 EXPOSE。
EXPOSE 8790
CMD ["node", "dist/main.js"]
