#!/bin/sh
# 授权态同步脚本（add-identity-state-store 任务 1.1）。
#
# 三个子命令（k8s 里由 initContainer / sidecar / preStop 分别调用）：
#   pull        备份源就绪探测（有限重试）后整目录拉取到本地工作集
#   push        死循环：每 SYNC_INTERVAL_SECONDS 回写一次，失败只记日志不退出
#   push-final  一次性最终回写（preStop 用），失败也不非零退出
#
# rclone 经环境变量配置（RCLONE_CONFIG_S3_*，见 seat-agent.yaml 注释），remote 名固定 s3。
# 语义对齐 spec：pull/push 都是 rclone copy——只新增/更新、不删除：
#   pull 远端为空时不动本地（首启空桶 no-op，也防「远端异常为空」误清工作集）；
#   push 本地删除永不传播到备份源（防瞬时空目录清空备份源）。
set -u

# 快速失败调优（默认值可在环境覆盖）：rclone 对不可达端点的内部重试阶梯
# （低层 10 次 × 3 轮，指数退避）实测要数分钟才放弃，拖慢 pull 的 fail-fast
# 与 push 的周期节奏。这里钉成 1×1：连接被拒几秒内返回，重试节奏交给
# wait_ready（pull）与 push 循环（push）自己控制。
export RCLONE_RETRIES="${RCLONE_RETRIES:-1}"
export RCLONE_LOW_LEVEL_RETRIES="${RCLONE_LOW_LEVEL_RETRIES:-1}"
# 对齐九江共享 MinIO：provider 未设时 rclone 会打「provider not known」提示，
# 且 Minio 预设的签名/路径行为才与 MinIO 匹配。
export RCLONE_CONFIG_S3_PROVIDER="${RCLONE_CONFIG_S3_PROVIDER:-Minio}"

REMOTE="s3:${IDENTITY_BUCKET:-jupiter-identities}"
LOCAL_DIR="${IDENTITY_LOCAL_DIR:-/data/identities}"
INTERVAL="${SYNC_INTERVAL_SECONDS:-60}"
READY_ATTEMPTS="${READY_ATTEMPTS:-15}"
READY_WAIT_SECONDS="${READY_WAIT_SECONDS:-4}"

log() { echo "[state-sync] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# 备份源就绪探测：lsd 列桶成功即就绪。只有 pull 用（fail-fast 前的有限重试，
# 区分「还没起完」与「真不可达」）；push 循环不用（失败不致命，下一轮重试）。
wait_ready() {
    i=0
    while [ "$i" -lt "$READY_ATTEMPTS" ]; do
        if rclone lsd s3: >/dev/null 2>&1; then
            return 0
        fi
        i=$((i + 1))
        sleep "$READY_WAIT_SECONDS"
    done
    return 1
}

push_once() {
    rclone copy "$LOCAL_DIR" "$REMOTE"
}

cmd_pull() {
    mkdir -p "$LOCAL_DIR"
    if ! wait_ready; then
        log "备份源不可达（${READY_ATTEMPTS} 次探测后放弃，fail-fast 交 k8s 重试）"
        return 1
    fi
    rclone copy "$REMOTE" "$LOCAL_DIR"
    log "拉取完成（bucket=${IDENTITY_BUCKET:-jupiter-identities} -> ${LOCAL_DIR}）"
}

cmd_push() {
    while :; do
        if push_once; then
            log "回写完成"
        else
            log "回写失败，${INTERVAL}s 后重试"
        fi
        sleep "$INTERVAL"
    done
}

cmd_push_final() {
    if push_once; then
        log "终止前回写完成"
    else
        log "终止前回写失败（Pod 照常终止，下一 Pod 起动拉到的是远端最后一致态）"
    fi
    return 0
}

case "${1:-}" in
    pull) cmd_pull ;;
    push) cmd_push ;;
    push-final) cmd_push_final ;;
    *) echo "用法: state-sync pull|push|push-final" >&2; exit 2 ;;
esac
