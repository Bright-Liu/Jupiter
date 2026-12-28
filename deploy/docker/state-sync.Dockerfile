# state-sync 生产镜像（add-identity-state-store 任务 1.1）。
# 基础镜像 digest 取值日 2026-12-28（docker buildx imagetools inspect），
# 更新方式见 openspec/changes/harden-delivery-baseline design D3。
#
# 构建命令（必须在仓库根执行，buildx-push.sh 已收录）：
#   JUPITER_REGISTRY=… JUPITER_PROJECT=… deploy/scripts/buildx-push.sh state-sync --push
#
# 用途：身份授权态的拉取/回写同步器（initContainer / sidecar / preStop 共用）。
# 选 rclone 不选 mc：开源 MinIO 归档后 mc 二进制全线下架（dl.min.io 410），
# rclone 活跃维护且 `rclone copy` 天然「只新增/更新、不删除」，与回写不传播
# 删除的语义一致（见 design D2）。
#
# 版本策略：alpine 钉次版本 tag（3.22），rclone 取该仓库当时的包版本并在
# 构建日志与 README 记录；换 alpine 基线 = 显式升 rclone，升级动作可追溯。
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
# ca-certificates：若现场把端点换成 https（MINIO_SECURE）仍可用。
RUN apk add --no-cache rclone ca-certificates
COPY deploy/docker/state-sync/state-sync.sh /usr/local/bin/state-sync
RUN chmod 755 /usr/local/bin/state-sync
# 冒烟：镜像内三子命令可解析、rclone 可执行。
# 期望输出 usage 行；报 not found 即构建失败。
RUN state-sync 2>&1 | grep -q "用法: state-sync pull|push|push-final" && rclone version >/dev/null && echo "state-sync image OK"
ENTRYPOINT ["state-sync"]
