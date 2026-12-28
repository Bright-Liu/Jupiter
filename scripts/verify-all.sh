#!/usr/bin/env bash
# Jupiter 全仓验证脚本：依赖安装 -> shared 包构建 -> 逐包 typecheck+test -> lockfile 漏洞审计 -> 汇总。
# 本地与 CI（.github/workflows/ci.yml）共用；从仓库根执行（脚本内部自动 cd 到仓库根）。
#
# 顺序约束（评审确认的坑，不可调换）：
# - services/* 不在根 npm workspaces（workspaces 只有 shared/* 与 web/*），必须逐目录安装与执行。
# - shared 包通过 dist/ 被消费（package.json main/types 指向 dist，dist 不入库）。
#   不先 build，后续 typecheck 会报找不到 @jupiter/contracts 等模块。
#   构建顺序 admission -> contracts -> ledger-client：contracts 的 dist 是
#   admission 与 ledger-client typecheck 的前置。
# - services/agy-shell 依赖 file:../../shared/contracts（解析的是包根），
#   其 npm ci 必须在 contracts 构建之后；本脚本先构建后逐包验证，该条件天然满足。
# - npm 默认 registry（npmmirror）不实现 npm audit 接口，audit 必须显式
#   --registry=https://registry.npmjs.org/。
# - services/seat-ledger 的 unit 用例为合并闸门（complete-ledger-pipeline 4.5/4.6）：
#   vitest 无 passWithNoTests，test/unit 缺失或全空时 npm test 直接失败。

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# 任一步失败立即退出，并打印失败的包与命令。
fail() {
  echo ""
  echo "!! 验证失败：$1"
  echo "!! 失败命令：$2"
  echo "!! 失败输出见上方 ==> 行。"
  exit 1
}

# run_in_dir <目录> <描述> <命令...>：在目录内执行命令，失败即退出。
run_in_dir() {
  local dir="$1" label="$2"
  shift 2
  echo ""
  echo "==> [$label] cd $dir && $*"
  if ! (cd "$dir" && "$@"); then
    fail "$label" "cd $dir && $*"
  fi
}

echo "=================================================="
echo "Jupiter 全仓验证 开始：$(date '+%Y-%m-%d %H:%M:%S')"
echo "仓库根：$(pwd)"
echo "=================================================="

# ---- 0) Node 版本预检（只警告不阻断：npm 默认不强制 engines，CI 已固定 Node 22）----
NODE_FULL=$(node -p 'process.versions.node')
if node -e 'const [maj,min]=process.versions.node.split(".").map(Number);process.exit(maj===22&&min>=13?0:1)'; then
  echo "==> Node 版本检查：$NODE_FULL（满足根 engines >=22.13.0 <23）"
else
  echo "==> 警告：Node $NODE_FULL 不满足根 package.json engines（>=22.13.0 <23）。"
  echo "    npm 默认不强制 engines，继续执行；CI 的 setup-node 固定使用 Node 22。"
fi

# ---- 1) 根依赖安装：一次覆盖 shared/* 与 web/* workspaces ----
# 安装阶段关掉 audit：audit 由第 4 步按官方 registry 独立执行，
# 且默认源 npmmirror 没有 audit 接口，开着只会报错拖慢安装。
run_in_dir . "根 npm ci（覆盖 shared/* 与 web/* workspaces）" npm ci --no-audit --no-fund

# ---- 2) 依次构建三个 shared 包（dist 不入库；顺序不可调换，见文件头说明）----
for pkg in shared/admission shared/contracts shared/ledger-client; do
  run_in_dir "$pkg" "构建 shared 包" npm run build
done

# ---- 3) 逐包验证：每包先装依赖（仅 services/*），typecheck 然后 test，失败即退出 ----
# - shared/* 与 web/* 是根 workspaces：根 npm ci 已装好依赖，不逐目录 npm ci
#   （admission、contracts、console 没有独立 package-lock.json，目录内 npm ci 会直接报错）。
# - services/* 不在 workspaces：每包先独立 npm ci。
# - agy-shell 排在 contracts 构建之后，满足其 file: 依赖对 dist 的要求。
# - seat-ledger 的 npm test 是 unit 用例闸门：缺失即失败（不再空跑报绿）。
PKGS=(
  shared/admission
  shared/contracts
  shared/ledger-client
  services/seat-router
  services/seat-ledger
  services/seat-agent
  services/assistant-adapter
  services/agy-shell
  web/console
)
SERVICES=(
  services/seat-router
  services/seat-ledger
  services/seat-agent
  services/assistant-adapter
  services/agy-shell
)

for pkg in "${PKGS[@]}"; do
  case " ${SERVICES[*]} " in
    *" $pkg "*)
      run_in_dir "$pkg" "安装依赖（services/* 不在根 workspaces）" npm ci --no-audit --no-fund
      ;;
  esac
  run_in_dir "$pkg" "typecheck" npm run typecheck
  run_in_dir "$pkg" "test" npm test
done

# ---- 4) 漏洞审计：根 lockfile + 五个 services 的 lockfile；pocs/ 不审 ----
# --package-lock-only 只按 lockfile 计算，不要求 node_modules 存在。
# --registry 必须显式指官方源：npm 默认源 npmmirror 不实现 audit 接口。
# npm audit 只要发现任何级别漏洞就以非零码退出，天然满足「报漏洞即失败」。
# 注意：本步骤依赖公网访问 registry.npmjs.org（与 ci.yml 头部注释同一件事）。
AUDIT_DIRS=(
  .
  services/seat-router
  services/seat-ledger
  services/seat-agent
  services/assistant-adapter
  services/agy-shell
)
for dir in "${AUDIT_DIRS[@]}"; do
  if [ "$dir" = "." ]; then
    label="audit 根 package-lock.json（覆盖 shared/* 与 web/*）"
  else
    label="audit $dir/package-lock.json"
  fi
  run_in_dir "$dir" "$label" npm audit --package-lock-only --registry=https://registry.npmjs.org/
done

# ---- 5) 汇总表 ----
# 脚本 fail-fast：能执行到这里，说明以上每一步都已通过，表内各列恒为 OK。
# audit 列为「-」表示该包没有独立 lockfile，由根 lockfile 的 audit 一并覆盖。
echo ""
echo "==================== 验证汇总 ===================="
printf "%-26s | %-9s | %-5s | %s\n" "包/范围" "typecheck" "test" "audit"
print_row() {
  printf "%-26s | %-9s | %-5s | %s\n" "$1" "$2" "$3" "$4"
}
for pkg in "${PKGS[@]}"; do
  case " ${SERVICES[*]} " in
    *" $pkg "*) audit_col="OK" ;;
    *) audit_col="-（根 lockfile 覆盖）" ;;
  esac
  print_row "$pkg" "OK" "OK" "$audit_col"
done
print_row "根 package-lock.json" "-" "-" "OK"
echo "=================================================="
echo ""
echo "全部通过：typecheck / test / audit 完成，未发现漏洞。"
