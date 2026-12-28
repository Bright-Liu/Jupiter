#!/usr/bin/env bash
# egress-tunnel SSH 受限密钥生成助手（harden-egress-network tasks 1.3 / design D3）。
#
# 用途：实施窗口在操作员本机运行，生成 ed25519 隧道密钥对（无 passphrase，Pod
# 无人值守挂载，design D3 拍板），输出指纹、公钥与服务器 authorized_keys 受限行
# 模板。私钥只落在 0700 临时目录，严禁入库、入 openspec、入 Virgo、入记忆文件；
# 窗口结束按 tasks 1.9 删除临时目录，集群 Secret 是唯一私钥副本（服务器公钥除外）。
#
# 用法：
#   deploy/egress-tunnel/gen-ssh-key.sh [输出目录]
# 缺省输出到 mktemp -d 生成的临时目录（0700）。若显式指定目录，禁止指向仓库内
# 任何路径（.gitignore 已兜底挡 deploy/egress-tunnel/.keys/ 与密钥文件名）。
#
# 产出物使用顺序（详见 deploy/k8s/README.md「egress 加固 runbook」节）：
#   1. 公钥受限行追加到服务器 authorized_keys（需用户当场批准，tasks 1.4）。
#   2. 私钥经 kubectl create secret generic egress-tunnel-ssh 注入集群（不落渲染件）。
#   3. 临时目录删除（rm -rf，tasks 1.9）。
set -euo pipefail

outdir="${1:-}"
if [[ -z "$outdir" ]]; then
  outdir="$(mktemp -d "${TMPDIR:-/tmp}/jupiter-egress-tunnel-keys.XXXXXX")"
else
  case "$outdir" in
    /*) ;;
    *) echo "错误：输出目录必须是绝对路径（收到：$outdir）" >&2; exit 1 ;;
  esac
  mkdir -p "$outdir"
fi
chmod 700 "$outdir"

keyfile="$outdir/jupiter_egress_tunnel_ed25519"
if [[ -e "$keyfile" ]]; then
  echo "错误：$keyfile 已存在，拒绝覆盖（先确认旧钥去向再手动处理）" >&2
  exit 1
fi

ssh-keygen -t ed25519 -f "$keyfile" -N '' -C 'jupiter-egress-tunnel@jiujiang-k8s' >/dev/null
chmod 600 "$keyfile" "$keyfile.pub"

echo "== 临时目录（窗口结束删除：rm -rf $outdir）=="
echo "$outdir"
stat -c '%a %n' "$outdir" "$keyfile" "$keyfile.pub"
echo
echo "== 公钥指纹（可入实施报告，不含私钥）=="
ssh-keygen -lf "$keyfile.pub"
echo
echo "== 公钥 =="
cat "$keyfile.pub"
echo
echo "== authorized_keys 受限行（单行追加到 /home/ubuntu/.ssh/authorized_keys，先备份原文件）=="
echo "restrict,port-forwarding,permitopen=\"127.0.0.1:<SQUID_LOOPBACK_PORT>\" $(cat "$keyfile.pub")"
echo
echo "== 后续步骤 =="
echo "1. <SQUID_LOOPBACK_PORT> 按 tasks 1.2 核对结果填实：环回已免认证复用 1087，否则新增 1088（草案值）。"
echo "2. 集群 Secret（不落渲染件）："
echo "   kubectl create secret generic egress-tunnel-ssh --from-file=ssh-privatekey=$keyfile -n <NAMESPACE>"
echo "3. known_hosts 获取：经跳转链路 ssh-keyscan -p 22 43.163.112.48，或在服务器读"
echo "   /etc/ssh/ssh_host_ed25519_key.pub；指纹经第二通道核对后填 egress-tunnel-known-hosts。"
echo "4. 三条拒绝路径验证（tasks 1.9）：远程命令被拒、越权 -L 被拒、agent 转发不可用。"
echo "5. 窗口结束：rm -rf $outdir（集群 Secret 是唯一私钥副本）。"
