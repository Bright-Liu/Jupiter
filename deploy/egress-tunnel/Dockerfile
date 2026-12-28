# egress-tunnel 轻量 SSH 隧道镜像（harden-egress-network design D5 方案 A）。
#
# 组件职责：只含 openssh-client 与极简入口脚本，跑 `ssh -N -L 0.0.0.0:3128:...`
# 到出海服务器 43.163.112.48:22 的受限隧道。镜像约 15-25MB；节点拉取走 Harbor，
# 不需要访问 Docker Hub。
#
# 构建（独立 buildx 命令，不并入 deploy/scripts/buildx-push.sh——该脚本只认五个
# node 服务且上下文固定仓库根，特判不如独立命令简单，见 design D5）：
#   docker buildx build --platform linux/amd64 --push \
#     -t <REGISTRY>/<PROJECT>/egress-tunnel:<GIT_SHA> deploy/egress-tunnel
# 构建前先核对基础镜像 digest（docker buildx imagetools inspect alpine:3.20），
# 把下方 <ALPINE_320_DIGEST> 换成实际 digest；部署清单按 harden-delivery-baseline
# 的 digest 方向钉死镜像。
#
# 本镜像不做本地冒烟构建（实施期无构建机条件，task 1.6 构建推送 BLOCKED-ON-构建机）；
# 现场构建后核验：docker run --rm <image> ssh -V 输出 OpenSSH 客户端版本，
# 且容器以非 root（uid 1000）运行。
FROM alpine:3.20@sha256:<ALPINE_320_DIGEST>

RUN apk add --no-cache openssh-client && \
    adduser -D -u 1000 jupiter

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh

USER jupiter
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
