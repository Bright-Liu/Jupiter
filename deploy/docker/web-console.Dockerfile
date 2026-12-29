# web-console 镜像（add-k8s-deployment）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建上下文必须是仓库根（console 依赖根 workspaces 里的 @jupiter/contracts）：
#   cd <仓库根> && docker buildx build --platform linux/amd64 \
#     -f deploy/docker/web-console.Dockerfile -t web-console:<tag> .
# 上下文裁剪靠同目录 web-console.Dockerfile.dockerignore（BuildKit 按本
# Dockerfile 路径自动加载同名 ignore 文件）。
#
# 依赖安装走根锁文件：根 package.json 的 workspaces 含 shared/* 与 web/*，
# console 声明 "@jupiter/contracts": "*"。若走 console 目录内 npm install 会
# 去 registry 拉不存在的 @jupiter/contracts 包；根锁文件锁住全部 workspace
# 依赖，npm ci --workspace 只装两个需要的 workspace，不碰仓库内任何文件。
#
# 构建期变量（vite 在 build 时读环境变量，产物里固化）：
#   VITE_API_MODE=live            admin-client 走真实 API（经 nginx 反代）
#
# ⚠️ 不要注入 VITE_ADMIN_API_BASE=/admin/v1：现行 admin-client 的每个请求路径
# 已含完整 /admin/v1 前缀（如 '/admin/v1/callers'），base 默认空串；再注入 base
# 会在运行时拼出 /admin/v1/admin/v1/*，router 404（Fastify 默认错误体），
# console 各管理页全部报「没有契约定义的错误对象」（2026-12-29 九江实测）。
# ledger-client 的 VITE_LEDGER_API_BASE 同理保持不设。
#
# 风险登记：根 package-lock.json 正被另一会话演进，本镜像的可复现构建锚定
# 构建时的提交态锁文件；合并对齐后再构建（deploy/k8s/README.md 有说明）。
#
# 运行层 nginxinc/nginx-unprivileged:stable-alpine（官方镜像、默认非 root、
# 监听 8080），配合 k8s 模板 ConfigMap 提供的 nginx.conf：SPA try_files
# 回落 index.html；/admin/v1/ 反代 seat-router:3000，免浏览器 CORS。

# ---- 阶段 1：按根锁文件安装 contracts 与 console 两个 workspace ----
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS deps
WORKDIR /build
COPY package.json package-lock.json ./
COPY shared/contracts/package.json shared/contracts/
COPY shared/contracts/tsconfig.json shared/contracts/
COPY web/console/package.json web/console/
RUN npm ci --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/console

# ---- 阶段 2：构建 contracts dist，再构建 console 静态产物 ----
FROM deps AS build
COPY shared/contracts/src shared/contracts/src
COPY web/console/src web/console/src
COPY web/console/tsconfig.json web/console/tsconfig.json
COPY web/console/vite.config.ts web/console/vite.config.ts
COPY web/console/index.html web/console/index.html
RUN npm run build --workspace @jupiter/contracts \
  && VITE_API_MODE=live npm run build --workspace @jupiter/console

# ---- 阶段 3：nginx 非 root 托管静态产物 ----
# 镜像默认 USER 101（nginx-unprivileged），无需再显式声明。
FROM nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
COPY --from=build /build/web/console/dist /usr/share/nginx/html
# CSP 与反代 conf（complete-console-operations task 3.5）：与 k8s ConfigMap
# 的 default.conf 同一 server 段；k8s 挂载 ConfigMap 会覆盖镜像内文件，
# 两处内容必须同步修改，测试以 ConfigMap 为部署准绳。
COPY deploy/docker/web-console.nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
# 托管纯静态文件，无内部状态；k8s 模板用 tcpSocket 8080 探针
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
