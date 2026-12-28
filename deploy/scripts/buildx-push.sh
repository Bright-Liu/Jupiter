#!/usr/bin/env bash
# 六镜像交叉构建发布脚本（add-k8s-deployment，assistant-adapter 于 2026-12-26 追加，
# state-sync 于 add-identity-state-store 2026-12-28 追加）。
#
# 用途：从仓库根把六个服务镜像构建为 linux/amd64 并打 git-sha tag，
# 供九江 k8s 现场拉取。构建机是 arm64 macOS，靠 buildx + QEMU/Rosetta
# 模拟目标平台，首次构建较慢属预期。
#
# 用法：
#   cd <仓库根>
#   deploy/scripts/buildx-push.sh <service> [--push] [--allow-dirty]
#   <service> ∈ seat-router | seat-ledger | seat-agent | agy-shell | web-console
#
# 必填环境变量（缺失即报错退出，不给默认值——镜像仓库地址现场未定）：
#   JUPITER_REGISTRY   镜像仓库地址，如 registry.example.com:5000
#   JUPITER_PROJECT    仓库内项目/命名空间名，如 jupiter
#
# 可选环境变量：
#   JUPITER_PLATFORM   目标平台，默认 linux/amd64（九江节点是 amd64）
#   JUPITER_PUSH=1     等价于 --push；两者都给以 --push 为准
#
# 产物 tag：$JUPITER_REGISTRY/$JUPITER_PROJECT/<service>:<git-sha>
# 禁用 latest：tag 一律取 HEAD 短 sha，回滚时可精确对齐提交。
#
# 脏工作区守卫（harden-delivery-baseline）：git status --porcelain 非空即拒绝构建——
# tag 仅为 HEAD 短 sha，不能唯一对应未提交内容。确认要继续加 --allow-dirty
# （只打 WARN，tag 仍取 HEAD 短 sha，不加 dirty 后缀），或先提交/清理。
# 不提供环境变量逃生口。
#
# 成功判据：buildx 退出码 0，末行输出「OK <tag>」。失败时 buildx 自带
# 错误输出，脚本随 set -e 非零退出。
#
# 上下文裁剪：services/* 与 deploy/docker/* 的 Dockerfile 都由 BuildKit
# 自动加载同名 .dockerignore（<Dockerfile 路径>.dockerignore），本脚本
# 不额外传 --ignorefile；web-console 的 ignore 文件随其 Dockerfile 提供。
set -euo pipefail

usage() {
  echo "用法: $0 <seat-router|seat-ledger|seat-agent|agy-shell|web-console|assistant-adapter|state-sync> [--push] [--allow-dirty]" >&2
  echo "必填环境变量: JUPITER_REGISTRY JUPITER_PROJECT（缺失即退出）" >&2
  exit 2
}

# 参数解析：service 取第一个非 flag 位置参数；两 flag 任意顺序
SERVICE=""
PUSH_FLAG=""
ALLOW_DIRTY=""
for arg in "$@"; do
  case "$arg" in
    --push)
      PUSH_FLAG="--push"
      ;;
    --allow-dirty)
      ALLOW_DIRTY=1
      ;;
    --*)
      echo "未知参数: $arg" >&2
      usage
      ;;
    *)
      if [ -n "$SERVICE" ]; then
        echo "service 位置参数只能有一个，多余的: $arg" >&2
        usage
      fi
      SERVICE="$arg"
      ;;
  esac
done
[ -n "$SERVICE" ] || usage
# JUPITER_PUSH=1 等价 --push；与 --push 同给时 PUSH_FLAG 已是 --push，语义一致
if [ "${JUPITER_PUSH:-}" = "1" ]; then
  PUSH_FLAG="--push"
fi

case "$SERVICE" in
  seat-router)  DOCKERFILE="services/seat-router/Dockerfile" ;;
  seat-ledger)  DOCKERFILE="services/seat-ledger/Dockerfile" ;;
  seat-agent)   DOCKERFILE="services/seat-agent/Dockerfile" ;;
  agy-shell)    DOCKERFILE="services/agy-shell/Dockerfile" ;;
  web-console)  DOCKERFILE="deploy/docker/web-console.Dockerfile" ;;
  assistant-adapter) DOCKERFILE="services/assistant-adapter/Dockerfile" ;;
  state-sync)   DOCKERFILE="deploy/docker/state-sync.Dockerfile" ;;
  *) echo "未知服务: $SERVICE（可选值见 usage）" >&2; usage ;;
esac

: "${JUPITER_REGISTRY:?缺少 JUPITER_REGISTRY（镜像仓库地址）}"
: "${JUPITER_PROJECT:?缺少 JUPITER_PROJECT（仓库内项目名）}"
PLATFORM="${JUPITER_PLATFORM:-linux/amd64}"

GIT_SHA="$(git rev-parse --short HEAD)"
IMAGE_TAG="${JUPITER_REGISTRY}/${JUPITER_PROJECT}/${SERVICE}:${GIT_SHA}"

# 脏工作区守卫：tag 只是 HEAD 短 sha，不唯一对应未提交内容
DIRTY="$(git status --porcelain)"
if [ -n "$DIRTY" ]; then
  if [ "$ALLOW_DIRTY" = "1" ]; then
    echo "WARN: 脏树构建，tag=${GIT_SHA} 不唯一对应内容"
  else
    echo "工作区不干净：共 $(printf '%s\n' "$DIRTY" | wc -l | tr -d ' ') 个改动文件，前 10 条："
    printf '%s\n' "$DIRTY" | head -10
    echo "工作区不干净；镜像 tag 仅为 HEAD 短 sha，不能唯一对应内容。确认要继续请加 --allow-dirty（产物将带 -dirty 警告语义但 tag 不变），或先提交/清理。"
    exit 1
  fi
fi

echo "构建 ${SERVICE}"
echo "  Dockerfile: ${DOCKERFILE}"
echo "  platform:   ${PLATFORM}"
echo "  tag:        ${IMAGE_TAG}"
[ -n "$PUSH_FLAG" ] || echo "  (不推送，仅本地镜像；要推送加 --push 或 JUPITER_PUSH=1)"

docker buildx build \
  --platform "$PLATFORM" \
  -f "$DOCKERFILE" \
  $PUSH_FLAG \
  -t "$IMAGE_TAG" \
  .

echo "OK ${IMAGE_TAG}"
