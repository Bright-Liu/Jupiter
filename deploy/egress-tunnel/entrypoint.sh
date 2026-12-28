#!/bin/sh
# egress-tunnel 容器入口（harden-egress-network design D4/D9）。
#
# 职责：
# 1. 打启动行（对应 D9 的「egress-tunnel starting」）：upstream= 最后一个位置参数
#    （ssh 目标 ubuntu@43.163.112.48），forward= -L 的转发参数。两值都从 K8s args
#    派生而不是写死，避免改端口后日志说谎。只记主机/端口，不记私钥与任何密码。
# 2. 后台起 ssh 并转发 TERM/INT/HUP 给它（Pod 收到终止信号 → ssh 关闭监听与
#    隧道 → 容器随 wait 退出，terminationGracePeriodSeconds 30 足够）。
# 3. ssh 退出时打含退出码与 UTC 时间的标记行（spec「代理链路可观测与回滚」MUST），
#    并以 ssh 退出码退出——由 restartPolicy: Always 重建，RESTARTS 计数即断连信号。
# 不在容器内写 while 重连循环：k8s 重启提供退避、可见计数与统一状态，
# 避免「容器活着但隧道死了」的假健康（design D4）。
set -u

forward=''
target=''
prev=''
for a in "$@"; do
  if [ "$prev" = "-L" ]; then
    forward="$a"
  fi
  prev="$a"
  target="$a"
done
echo "egress-tunnel starting upstream=${target:-unknown} forward=${forward:-unknown}"

ssh "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM INT HUP

# 信号会打断 wait：循环探活，等子进程真正退出后取它的退出码。
code=0
while :; do
  wait "$child"
  code=$?
  if ! kill -0 "$child" 2>/dev/null; then
    break
  fi
done

echo "egress-tunnel ssh exited code=$code at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
exit "$code"
