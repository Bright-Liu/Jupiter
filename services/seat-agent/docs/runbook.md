# agy-runtime 容器部署运行手册（seat-agent / agy-shell）

适用范围：在 Linux 容器（Docker ≥ 23，BuildKit 默认启用）部署 `services/seat-agent` 与 `services/agy-shell` 两个镜像，完成身份目录初始化、版本收据生成与健康检查。

## 0. 验证状态声明

本文由 add-agy-runtime Task 12 产出。两类结论严格分开：

已在本机（macOS + Docker 29.10.2）实测：

- 两镜像从仓库根 context 构建成功，构建内依赖冒烟与容器内 `import` 冒烟通过；
- 两镜像以 uid 1000（node）运行，运行层无 typescript 等开发依赖；
- 两镜像不带配置直接启动时按预期 fail-fast（`ConfigError`，退出码 1，错误信息只含变量名不含值）；
- 第 6 节 `writeReceipt` 示例在容器内用 fake-agy 夹具实测通过（版本探测、摘要、落盘、退出码 0），宿主 `shasum -a 256` 与收据摘要一致。

未执行，属 E1/E2 外部验收，本文不冒充已验证：

- 接入真实 agy 二进制的完整启动链路；
- compose 片段的端到端执行（容器内起服务、身份启动、回合转发）；
- `--gemini-dir` 隔离效果、`AGY_CLI_DISABLE_AUTO_UPDATE` 生效性（见第 8 节清单）。

除标注「实测」的条目外，文中「预期输出」为对源码的审读结论（来源文件已逐处标注）。

## 1. 镜像构建

两个 Dockerfile 同构：`node:22-bookworm-slim` 基础，contracts 构建 → 服务构建 → 生产依赖树 → 非 root 运行层。构建命令必须在仓库根执行，因为 `@jupiter/contracts` 是 `file:../../shared/contracts` 相对路径依赖，context 必须覆盖 `shared/`：

```bash
# 在仓库根执行
docker build -f services/agy-shell/Dockerfile -t jupiter-agy-shell:dev .
docker build -f services/seat-agent/Dockerfile -t jupiter-seat-agent:dev .
```

成功判据（实测）：

- 退出码 0，结尾出现 `naming to docker.io/library/jupiter-agy-shell:dev done`（seat-agent 同理）；
- `[runtime]` 阶段冒烟步骤输出 `agy-shell runtime deps OK` 与 `seat-agent runtime deps OK`（两条 RUN 会 `import` contracts 及全部生产依赖，断了即在此暴露）。

失败判据：

| 现象 | 原因 |
| :--- | :--- |
| `COPY shared/contracts/...: not found` | 不在仓库根执行，context 不对 |
| `TS2307: Cannot find module '@jupiter/contracts'` | contracts 产物未先于 `npm ci` 落位到 `/srv/shared/contracts` |
| `ERR_MODULE_NOT_FOUND`（zod/fastify/dsh-*） | runtime 层依赖树断了；contracts 的 zod 必须由 `runtime-deps` 阶段在 contracts 目录内 `npm install --omit=dev` 提供 |
| npm 网络类报错 | 走代理或私有镜像源 |

与实施计划文字的偏差：计划写「构建层 `npm ci --omit=dev` + tsc」，但 typescript 是 devDependency，字面执行找不到 tsc。实际落法是构建层完整 `npm ci`（含 dev），运行层才 `npm ci --omit=dev`。

镜像内布局（与仓库同构，这是 contracts 相对 symlink 和缺省入口解析成立的前提）：

| 路径 | 内容 |
| :--- | :--- |
| `/srv/shared/contracts/dist` | contracts 编译产物 |
| `/srv/shared/contracts/node_modules` | 仅 zod（contracts 的运行时依赖） |
| `/srv/services/<svc>/dist` | 服务编译产物 |
| `/srv/services/<svc>/node_modules` | 生产依赖；`@jupiter/contracts` 为相对 symlink → `/srv/shared/contracts` |
| `/srv/services/agy-shell/fixtures` | fake-agy 夹具，仅离线冒烟用；生产镜像可删除 Dockerfile 中对应 COPY 行 |

`services/<svc>/Dockerfile.dockerignore` 按 Dockerfile 名自动加载（BuildKit 特性），把仓库根 context 裁剪到只含源文件；`node_modules/`、`dist/` 不进上下文。

## 2. 运行形态

- 两镜像均 `USER node`（uid 1000），`NODE_ENV=production`，入口 `node dist/main.js`。
- 身份目录、收据、agy 发布物全部来自挂载，镜像本身无状态。
- seat-agent 镜像不含 agy-shell 运行树：seat-agent 以子进程方式拉起 agy-shell，入口由 `AGY_AGENT_SHELL_ENTRY` 指定，缺省解析兄弟目录 `../../agy-shell/dist/main.js`（`services/seat-agent/src/config.ts` 的 `defaultShellEntry`，「同层部署」注释）。部署时须把 agy-shell 的 `dist/` 与 `node_modules/` 放到 seat-agent 容器的 `/srv/services/agy-shell`，第 3 节 compose 用共享卷完成。
- agy-shell 对外监听地址硬编码 `127.0.0.1`（`services/agy-shell/src/server.ts` 的 `server.listen(cfg.port, '127.0.0.1')`）。容器端口映射无法到达容器内回环绑定的服务，这是当前代码事实，见第 9 节遗留事项。

## 3. compose 片段

结构示例，未经端到端实测（属第 8 节 E1 清单第 4 项）。环境变量取值与两服务 `src/config.ts` 逐字段核对，缺省值见第 7 节表。令牌类变量从密钥管理注入，不写入本文件。

```yaml
services:
  agy-shell:
    image: jupiter-agy-shell:dev
    build:
      context: .
      dockerfile: services/agy-shell/Dockerfile
    restart: unless-stopped
    environment:
      AGY_SHELL_IDENTITY_ID: seat-01
      # 独立单身份形态：ROOT 指向身份子目录，gemini/app-data 派生其下，
      # 与 seat-agent 的 <root>/<id>/{gemini,app-data} 目录约定一致。
      AGY_SHELL_IDENTITY_ROOT: /data/identities/seat-01
      # AGY_SHELL_TOKEN: <从密钥管理注入>
    volumes:
      - agy-identities:/data/identities
      - agy-shell-runtime:/srv/services/agy-shell
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3

  seat-agent:
    image: jupiter-seat-agent:dev
    build:
      context: .
      dockerfile: services/seat-agent/Dockerfile
    restart: unless-stopped
    depends_on:
      # 两服务进程间无通信；这条只保证 agy-shell 先启动，由它把
      # agy-shell 运行树灌进共享卷（空命名卷首挂载时 Docker 从镜像拷入内容）。
      agy-shell:
        condition: service_started
    environment:
      AGENT_IDENTITY_ROOT: /data/identities
      AGY_AGENT_AGY_BIN: /opt/agy/agy
      AGY_AGENT_RECEIPT_PATH: /data/identities/agy-receipt.json
      # AGY_AGENT_EXPECTED_SHA256: <收据之外的第二道口径，64 位十六进制，可选>
      # AGENT_SERVICE_TOKEN: <从密钥管理注入；未配置时强制 127.0.0.1 监听>
      # AGENT_LISTEN_HOST: 0.0.0.0
      # AGENT_PORT: "8790"
    volumes:
      - agy-identities:/data/identities
      - agy-shell-runtime:/srv/services/agy-shell
      - /opt/agy:/opt/agy:ro          # agy 发布物只读挂载，路径按部署实际调整
    # ports:
    #   - "8790:8790"   # 仅在同时配置 AGENT_SERVICE_TOKEN 与 AGENT_LISTEN_HOST=0.0.0.0 后可达

volumes:
  agy-identities: {}
  agy-shell-runtime: {}
```

共享卷 `agy-shell-runtime` 的升级陷阱：卷内容只在「空卷被挂载」时从镜像拷入一次。升级 agy-shell 镜像后必须重建该卷，否则容器内继续运行旧 dist：

```bash
docker compose down -v && docker compose up -d
```

预期：两容器重建，`agy-shell-runtime` 卷重新从新镜像灌入。`agy-identities` 同命令会一并删除，身份目录数据一并清空——升级时若要保留身份与收据，改用 `docker volume rm <project>_agy-shell-runtime` 单删运行树卷。

首次部署顺序：先让 agy-shell service 起来（depends_on 已覆盖），再对 seat-agent 发身份启动请求；agy-shell 运行树未灌入前启动身份会在 spawn 阶段失败（实例转 unhealthy）。

## 4. 身份卷初始化与权限校验

镜像内进程以 uid 1000 运行，身份卷属主必须先行改为 1000，权限收口到 0700（spec 要求身份根目录权限限定为服务运行用户）：

```bash
# 命名卷初始化（bind mount 则在宿主对目录执行 chown 1000:1000 <dir> && chmod 700 <dir>）
docker run --rm --mount type=volume,source=<project>_agy-identities,target=/data busybox \
  sh -c "chown 1000:1000 /data && chmod 700 /data"
```

预期：无输出、退出码 0。

身份目录由 seat-agent 在收到启动请求时分配（`services/seat-agent/src/identity-dirs.ts`）：`<AGENT_IDENTITY_ROOT>/<identityId>/{gemini,app-data}` 三层全部 `0700`（`IDENTITY_DIR_MODE = 0o700`）。身份 ID 只允许 `^[a-z0-9][a-z0-9._-]{0,63}$`（`IDENTITY_ID_PATTERN`），不匹配的启动请求返回 400 `invalid_identity_id`。

分配后校验（实测命令形态；`%U` 在容器内解析为 node，bind mount 场景宿主侧用 `%u` 看数值）：

```bash
docker exec <seat-agent容器> stat -c '%U %a' /data/identities /data/identities/seat-01 /data/identities/seat-01/gemini
```

预期输出（三行一致）：

```
node 700
node 700
node 700
```

不符处置：

- 属主不是 node（1000）：重复第 4 节 chown；已有子目录一并 `chown -R 1000:1000`。
- 权限宽于 700（如 755）：`chmod 700` 逐层收口后重查；已泄漏期间的凭据文件按安全流程轮换，不在本文范围。
- `stat` 报 No such file：目录尚未分配，先发身份启动请求。

## 5. 健康检查

镜像内没有 curl，容器内检查用 node 自带 fetch（Node 22 全局可用）。

seat-agent 管理接口（缺省 8790，`AGENT_PORT`）：

```bash
docker exec <seat-agent容器> node --input-type=module -e \
  "const r = await fetch('http://127.0.0.1:8790/healthz'); console.log(r.status, JSON.stringify(await r.json()))"
```

预期：状态码 200，JSON 关键字段（`services/seat-agent/src/instance.ts` 的 `podHealth`）：

```json
{"healthy": 0, "unhealthy": [], "states": {"starting": 0, "ready": 0, "busy": 0, "idle": 0, "draining": 0, "unhealthy": 0, "stopped": 0}}
```

`healthy` 是 ready/busy/idle 三态计数；`unhealthy` 列出不可派单的身份 ID；刚启动且无身份时 healthy 为 0 属正常，`unhealthy` 非空才需要处理。

agy-shell（缺省 8787，`AGY_SHELL_PORT`；独立容器同样回环绑定，用 exec 检查）：

```bash
docker exec <agy-shell容器> node --input-type=module -e \
  "const r = await fetch('http://127.0.0.1:8787/healthz'); console.log(r.status, JSON.stringify(await r.json()))"
```

预期：状态码 200，JSON 关键字段（`services/agy-shell/src/server.ts` 的 `/healthz` 处理器）：`ok: true`、`identity_id`（即所配身份）、`active_rounds: 0`（在途回合数）、`last_activity_at`（最近活动时刻，启动后可为 null）、`persisted: false`（台账仅进程内 sink）。

宿主侧 curl 仅在端口映射可达时可用：seat-agent 需先配置 `AGENT_SERVICE_TOKEN` 与 `AGENT_LISTEN_HOST=0.0.0.0`（`services/seat-agent/src/server.ts` 的 `resolveListenHost`：无令牌强制回环）；agy-shell 当前无法从容器外直达（监听地址硬编码，见第 9 节）。

## 6. 版本收据生成（writeReceipt）

spec 要求：固定版本与 SHA-256 的 agy 发布物、保存安装收据、身份启动前校验摘要、失败拒绝启动。代码落点是 `services/seat-agent/src/version-pin.ts` 第 90 行：

```ts
export async function writeReceipt(binaryPath: string, receiptPath: string): Promise<Receipt>
// Receipt = { version: string | null; sha256: string; installed_at: string }
```

行为（version-pin.ts 第 90–97 行）：对流式读取发布物计算 SHA-256（第 53–61 行）；剥离 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`AGY_ADC_AUTH`、`DSH_AGY_LOCAL_KEY` 四个授权键后跑一次 `agy --version` 探测（第 63–83 行，超时 4000ms），探测失败 `version` 置 null、摘要照常写入（第 92 行）；父目录自动创建，JSON 落盘（第 94–95 行）。

部署侧生成收据（用 seat-agent 镜像当工具，一次性容器；需先完成第 4 节卷初始化）：

```bash
docker run --rm \
  --mount type=volume,source=<project>_agy-identities,target=/data/identities \
  --mount type=bind,src=/opt/agy,target=/opt/agy,readonly \
  --entrypoint node \
  jupiter-seat-agent:dev \
  --input-type=module -e "const { writeReceipt } = await import('/srv/services/seat-agent/dist/version-pin.js'); console.log(JSON.stringify(await writeReceipt('/opt/agy/agy', '/data/identities/agy-receipt.json'), null, 2))"
```

预期输出（实测形态，用 fake-agy 夹具跑通同一条命令）：

```json
{
  "version": "<agy --version 输出首行；探测失败为 null>",
  "sha256": "<64 位十六进制小写>",
  "installed_at": "<ISO 8601 时刻>"
}
```

失败判据：退出码非 0 即收据未落盘（发布物不存在、不可读等 IO 错误直接向上抛，version-pin.ts 不吞）。`version: null` 不是失败——摘要固定不依赖版本探测成功，但要在发布物来源记录里补版本号。

宿主交叉核对（Linux；摘要即文件字节流 SHA-256）：

```bash
sha256sum /opt/agy/agy
```

预期：首列与收据 `sha256` 完全一致（已用 fake-agy 实测一致）。

与 seat-agent 配置的对接（`services/seat-agent/src/config.ts`）：

| 收据产物 | 对接配置 | 行为 |
| :--- | :--- | :--- |
| 收据文件路径 `/data/identities/agy-receipt.json` | `AGY_AGENT_RECEIPT_PATH`（config.ts 第 87 行读取） | 启动身份时读收据比对磁盘发布物 |
| 收据内 `sha256` 值（可选替代口径） | `AGY_AGENT_EXPECTED_SHA256`（第 88 行，64 位十六进制校验） | 与收据至少配其一 |
| 发布物路径 `/opt/agy/agy` | `AGY_AGENT_AGY_BIN`（缺省 `'agy'` 走 PATH） | 必须指向收据覆盖的同一发布物——校验对象就是 `AGY_BIN` |

三个 reason 之外的口子不存在：`AGY_AGENT_RECEIPT_PATH` 与 `AGY_AGENT_EXPECTED_SHA256` 都不配时，身份启动 fail closed——`StartConfigError`、实例转 unhealthy、计 `jupiter_agy_process_start_failures_total{reason="config_missing"}`（`services/seat-agent/src/instance.ts` 第 191–197 行）。收据与磁盘不符时 spawn 前拒绝（`services/seat-agent/src/shell-process.ts` 第 158–177 行）：日志事件 `agy_binary_sha_mismatch`（只含 reason/摘要/版本/发布物路径）、`reason=sha_mismatch` 计数、实例 unhealthy；校验失败不执行被拦产物（先比对后探测，Task 8 修复轮 1）。

## 7. 环境变量清单（与 src/config.ts 逐字段核对）

seat-agent（`services/seat-agent/src/config.ts`）：

| 变量 | 缺省 | 说明 |
| :--- | :--- | :--- |
| `AGENT_IDENTITY_ROOT` | 必需，无隐式缺省 | 身份目录根 |
| `AGY_AGENT_AGY_BIN` | `agy`（走 PATH） | agy 发布物路径，spawn 前按收据/期望摘要校验；显式路径（含 `/` 或路径分隔符）在配置加载期校验「存在 + 常规文件 + 可执行」，不满足即 fail-fast（ConfigError，不含值）；裸名不做文件校验，启动时记 PATH 解析结果（`agy_bin_path_resolved` / `agy_bin_path_unresolved` 日志） |
| `AGY_AGENT_SHELL_ENTRY` | 兄弟目录解析 | agy-shell 入口 `dist/main.js` |
| `AGY_AGENT_RECEIPT_PATH` | 无 | 与下一项至少配其一才能启动身份 |
| `AGY_AGENT_EXPECTED_SHA256` | 无 | 64 位十六进制，格式非法启动即失败 |
| `AGENT_RESTART_ON_CRASH` | false | `'1'`/`'true'` 开启 |
| `AGENT_READY_TIMEOUT_MS` | 20000 | agy-shell 就绪等待上限 |
| `AGENT_SERVICE_TOKEN` | 无 | 服务间认证；未配置强制 127.0.0.1 监听 |
| `AGENT_LISTEN_HOST` | 127.0.0.1 | 仅在令牌已配置时允许非回环 |
| `AGENT_PORT` | 8790 | 管理接口端口 |
| `AGENT_IDLE_TIMEOUT_MS` | 900000 | 空闲回收阈值（15 分钟） |
| `AGENT_REAP_INTERVAL_MS` | 60000 | reaper 巡检间隔（健康熔断观测 pass 挂同一定时器） |
| `AGENT_MAX_INSTANCES` | 4 | 每 Pod 实例上限（正整数）；计数=非 stopped 存量 + 在途启动，达上限 start 返回 503 `instance_limit_reached`（harden-agy-runtime tasks 2.3） |
| `AGENT_HEALTH_GATE_ENABLED` | true | rounds 上游熔断缓存闸（harden-agy-runtime tasks 2.2）；`'0'`/`'false'` 关闭，关闭后退回仅由 agy-shell breaker 拒绝 |
| `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS` | 300000 | SIGTERM 排空等待上限（毫秒，harden-agy-runtime tasks 2.7）；调整须核对宽限公式 `10 + drain + 7 < terminationGracePeriodSeconds`（deploy/k8s/README.md「Pod 退场时间预算」节） |
| `AGENT_SHUTDOWN_DRAIN_ENABLED` | true | SIGTERM 排空开关；`'0'`/`'false'` 回退旧行为（不排空不杀子进程，紧急回退面） |

agy-shell（`services/agy-shell/src/config.ts`）：

| 变量 | 缺省 | 说明 |
| :--- | :--- | :--- |
| `AGY_SHELL_IDENTITY_ID` / `AGY_SHELL_IDENTITY_ROOT` | 必需成对 | ROOT 下派生 `gemini/`、`app-data/` |
| `AGY_SHELL_PORT` | 8787 | 监听端口（地址硬编码回环） |
| `AGY_SHELL_IDLE_MINUTES` | 15 | 空闲分钟数 |
| `AGY_SHELL_ROUND_TIMEOUT_MS` | 300000 | 单回合超时 |
| `AGY_SHELL_STARTUP_TIMEOUT_MS` | 30000 | 上游启动超时 |
| `AGY_SHELL_WINDOW_MS` | 600000 | 熔断窗口 |
| `AGY_SHELL_429_THRESHOLD` | 2 | 429 阈值 |
| `AGY_SHELL_COOLDOWN_MS` | 600000 | 熔断冷却 |
| `AGY_SHELL_TOKEN` | 无 | 设置后 `/v1/*` 要求 Bearer |
| `AGY_SHELL_QUOTATYPE` | `arjuna` | 用量归一口径 |
| `AGY_SHELL_CALLER_ID` | `seat-agent` | 台账 caller 维度 |
| `AGY_SHELL_SCOPE` | `local` | 台账 scope 维度 |
| `AGY_SHELL_POD` / `AGY_SHELL_SLOT` | 无 | 容器 Pod 标识与槽位号，可选 |
| `AGY_SHELL_TOOL_PENDING_TTL_MS` | 600000 | 挂起工具回合独立 TTL（毫秒，harden-agy-runtime #22）：工具批次派出后等待续接的上限，到期取消挂起 MCP 调用与 ACP prompt 并计 `jupiter_agy_mcp_timeouts_total`；正数校验，无 0 禁用语义（等价停用给极大值） |
| `AGY_SHELL_TRAJECTORY_RETENTION_DAYS` | 14 | 轨迹会话文件保留期（天，harden-agy-runtime #24）：mtime 早于该期限的 conversations/ 下 `.db/.db-wal/.db-shm` 被清理 |
| `AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED` | true | 轨迹清理开关；false 时清理任务不调度 |
| `AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN` | false | 轨迹清理 dry-run：true 时只记待删清单不删除；首次启用建议先 true 观察一轮 |
| `AGY_BIN` | 无 | agy 可执行文件路径 |

`AGY_IMAGE_INPUT_ENABLED` 未采用（评审可选项已删）：图像输入翻译与 400 拒绝无独立开关，紧急停用属代码级回滚。注意：轨迹清理仅在子进程环境带显式 `AGY_STATE_DIR` 时生效——seat-agent 经 `sanitizeShellEnv` 剔除该变量（防绕过身份目录隔离），故本 change 内清理实际处于待命态，待 #16 真机路径定案后由后续 change 转正（design Implementation Notes）。

`AGY_SHELL_PORT=0` 与 `AGY_CLI_DISABLE_AUTO_UPDATE=1` 由 seat-agent spawn 时强制注入（`services/seat-agent/src/shell-process.ts` 第 181–185 行），运维不配；`AGY_STATE_DIR` 会被 `sanitizeShellEnv` 从子进程环境剔除（防绕过身份目录隔离）。

## 8. 外部验收清单（E1/E2）——以下各项均未执行

1. **真实 agy 二进制安装与版本固定校验**：在授权环境下载固定版本 agy、用第 6 节流程生成收据、以真实发布物跑通「收据校验 → spawn → 就绪」链路。未执行（E1）。fake-agy 夹具只证明代码链路，不替代本项。
2. **`--gemini-dir` / `--app-data-dir` 隔离效果复核**：确认真实 agy 的会话状态确实落在 `<root>/<id>/gemini`，无越界写全局 HOME 或其他身份目录。未执行（E1；design.md 明确「未验证前不得宣称跨身份完全隔离」）。
3. **`AGY_CLI_DISABLE_AUTO_UPDATE` 生效性**：spawn 已强制注入该变量（值为 `1`），但读取路径未核实（design.md），需在真实环境验证 agy 确实不触发自动更新。未执行（E1）。它是辅助防线，不是唯一防线——摘要校验才是。
4. **compose 端到端**：第 3 节片段的实际执行、共享卷灌入、健康检查探针、升级换卷流程。未执行（E1）。
5. **seat-agent 对外暴露**：配置令牌后经端口映射的跨机访问与认证。未执行（E1）。

## 9. 遗留事项

- agy-shell 监听地址硬编码 `127.0.0.1`（`services/agy-shell/src/server.ts`），容器化独立部署无法对外暴露 HTTP。需要监听地址可配置（如 `AGY_SHELL_HOST`）后在 compose/编排层放开端口映射。
- seat-agent 镜像不含 agy-shell 运行树，第 3 节用共享卷补齐；该方案未经端到端实测，且卷升级有重建陷阱。更稳的落法是在 seat-agent Dockerfile 里把 agy-shell 的 dist 与生产 node_modules 一并打进镜像（context 与构建阶段已具备），消除卷依赖——建议在接入真实 agy 的 E1 轮一并落实。
- agy 发布物的下载与固定版本锁定（design.md「镜像构建或启动准备阶段下载」）本仓未内置：本 change 约束不接真实 agy、不访问 Google 网络。接入时在第 3 节 compose 基础上补发布物挂载与第 6 节收据生成即可，接口已就绪。
