# seat-agent 生产镜像（tasks.md 4.2 / 实施计划 Task 12）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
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
#                     使上述相对 symlink 成立，且 AGY_AGENT_SHELL_ENTRY 缺省解析
#                     （dist/config.js 的 ../../agy-shell/dist/main.js，src/config.ts
#                     defaultShellEntry「同层部署」注释）正好落在挂载点，见 runbook。
#   agy-install     — 下载 agy CLI 发布物（linux-x64）到镜像内 /opt/agy，并按
#                     version-pin.ts 的收据格式写安装收据 receipt.json。镜像内置方案
#                     （add-seat-dispatch 4.2，2026-12-28 用户拍板，推翻 hostPath
#                     /opt/agy）：升级 agy = 改下面三个 ARG 重建镜像滚动即可。
#
# agy 发布物 ARG（默认值 = 知识库 paseo-agy-acp ensure-managed-kernel.ts 记录的
# OFFICIAL_KERNEL_VERSION 1.6.2 对应 linux-x64 发布物；tar 包内是单文件 antigravity）：
#   AGY_VERSION        版本串，写进收据 version 字段（诊断信息）
#   AGY_TARBALL_URL    发布物下载地址
#   AGY_TARBALL_SHA256 发布物 tar 包摘要，构建期强校验，不符即失败
# 构建机若需代理出海：--build-arg HTTPS_PROXY=…（BuildKit 预定义代理参数会注入 RUN 环境）。
ARG AGY_VERSION=1.6.2-5702762789470208
ARG AGY_TARBALL_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-x64/cli_linux_x64.tar.gz
ARG AGY_TARBALL_SHA256=5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS agy-install
ARG AGY_VERSION
ARG AGY_TARBALL_URL
ARG AGY_TARBALL_SHA256
# 下载（curl + sha256sum 复核）→ 解包单文件 antigravity → 对解包后二进制算摘要写收据
# （writeReceipt 同构：{version, sha256, installed_at}；readReceipt 只强校验 sha256 字段，
# version 允许任意字符串，installed_at 是诊断信息）。收据摘要是「解包后二进制」的摘要，
# 不是 tar 包摘要——verifyAgyBinary 启动校验算的是磁盘文件（二进制）本身。
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl ca-certificates; \
    curl -fsSL --retry 3 -o /tmp/agy.tar.gz "${AGY_TARBALL_URL}"; \
    echo "${AGY_TARBALL_SHA256}  /tmp/agy.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/agy; \
    tar -xzf /tmp/agy.tar.gz -C /opt/agy; \
    rm -f /tmp/agy.tar.gz; \
    chmod 755 /opt/agy/antigravity; \
    printf '{"version":"%s","sha256":"%s","installed_at":"%s"}\n' \
      "${AGY_VERSION}" \
      "$(sha256sum /opt/agy/antigravity | cut -d" " -f1)" \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      > /opt/agy/receipt.json; \
    cat /opt/agy/receipt.json

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS contracts-build
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析；
# WORKDIR 提到 /srv 建根清单，dist 仍落在 /srv/shared/contracts（下游拷贝路径不变）
WORKDIR /srv
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/tsconfig.json shared/contracts/
COPY shared/contracts/src shared/contracts/src
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts && npm run build --workspace @jupiter/contracts

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /srv/services/seat-agent
# contracts-build 的产物先落位：npm ci 建立的相对 symlink 指向 /srv/shared/contracts，
# 不先放好会让本层 tsc 报 TS2307（Cannot find module '@jupiter/contracts'）。
COPY --from=contracts-build /srv/shared/contracts /srv/shared/contracts
COPY services/seat-agent/package.json services/seat-agent/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/seat-agent/tsconfig.json ./
COPY services/seat-agent/src ./src
RUN npm run build

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime-deps
# 按根 package-lock 锁定安装（workspace 过滤），替代原裸 npm install 浮动解析：
# contracts 的 zod 被 hoist 到 /srv/node_modules，运行层整树拷 /srv 自动带上
WORKDIR /srv
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/
RUN npm ci --omit=dev --no-audit --no-fund --workspace @jupiter/contracts
WORKDIR /srv/services/seat-agent
COPY services/seat-agent/package.json services/seat-agent/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
WORKDIR /srv/services/seat-agent
COPY --from=runtime-deps /srv /srv
COPY --from=contracts-build /srv/shared/contracts/dist /srv/shared/contracts/dist
COPY --from=build /srv/services/seat-agent/dist ./dist
# agy CLI 与安装收据进镜像（只读根文件系统下只读使用，无写需求）。
COPY --from=agy-install /opt/agy /opt/agy

ENV NODE_ENV=production
# #27 容器 init（harden-agy-runtime 2.6，design D3）：tini 作 ENTRYPOINT（PID 1），
# 回收 agy-shell/agy 孤儿子进程并转发 SIGTERM（排空编排依赖信号可达）。
# 保持 USER node 非 root：k8s securityContext runAsUser=1000 与镜像 USER 一致，
# tini 以 uid 1000 运行仍可回收孤儿（reparent 到 PID 1 的进程由 tini wait 收尸）。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
USER node
# 冒烟：验证运行层依赖可解析（fastify 是本服务除 contracts 外的全部生产依赖）。
# 期望输出「seat-agent runtime deps OK」；报 ERR_MODULE_NOT_FOUND 即构建失败。
RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('fastify'); console.log('seat-agent runtime deps OK')"
# tini 冒烟（构建机执行；本机无 docker，验证标 BLOCKED-ON-构建机，见 tasks 2.6）：
#   docker build -f services/seat-agent/Dockerfile -t jupiter-seat-agent:harden-test .
#   docker run --rm --entrypoint sh jupiter-seat-agent:harden-test -c 'test -x /usr/bin/tini && tini --version'
#   （期望输出 tini 版本串；docker run ... id 期望 uid=1000(node)。）

# 本镜像不包含 agy-shell 运行树：seat-agent 拉起的 agy-shell 子进程入口由
# AGY_AGENT_SHELL_ENTRY 指定（缺省解析兄弟目录 services/agy-shell/dist/main.js），
# 部署时须把 agy-shell 的 dist 与 node_modules 挂到 /srv/services/agy-shell，
# 具体挂载方案与升级陷阱见 services/seat-agent/docs/runbook.md。
# 对比：agy CLI 本体与安装收据已内置在镜像 /opt/agy（agy-install 层），
# 部署不再依赖主机 /opt/agy（deploy/k8s/seat-agent.yaml 已删 hostPath）。
# seat-agent 自身管理接口缺省端口 8790（AGENT_PORT）；未配置 AGENT_SERVICE_TOKEN 时
# 强制 127.0.0.1 监听，EXPOSE 不代表可从宿主直达。其拉起的 agy-shell 子进程一律
# AGY_SHELL_PORT=0 内核分配端口（src/shell-process.ts），不走本容器的 EXPOSE。
EXPOSE 8790
# #27：tini 作 PID 1（回收孤儿子进程、转发 SIGTERM 到 node），真正的服务进程仍是 CMD。
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
