# engineering-baseline Specification

## Purpose
为 Jupiter 仓库建立可观察、可复验的工程交付基线：直接依赖与锁文件保持一致，静态检查有统一入口与不阻断存量开发的基线豁免，README 与入库文本忠实反映当前仓库结构且不携带他人机器绝对路径，镜像构建可复现且运行层最小，发布构建在脏工作区前显式设防。

## Requirements

### Requirement: 直接依赖整洁与锁文件一致

各服务 package.json 声明的直接依赖 MUST 与源码和测试中的真实 import 集合一致。经检索与锁文件复核确认无引用的直接依赖（本 change 立项时为 `services/seat-router/package.json` 的 `ipaddr.js`，其 src/test 零 import）MUST 卸载并同步更新对应 package-lock.json，MUST NOT 只改 manifest 留下锁漂移。变更后该服务 `npm ci`、typecheck 与测试 MUST 全部通过，仓库根 `scripts/verify-all.sh` MUST 退出码 0。

#### Scenario: 未使用依赖被移除

- **WHEN** apply 后检查 seat-router 的 package.json、package-lock.json 与源码
- **THEN** `ipaddr.js` 不再是该服务直接依赖且无 import 断裂，`npm ci` 与 `npx vitest run` 退出码 0，而 `shared/admission` 自身声明使用的 `ipaddr.js` 保留

#### Scenario: manifest 与锁文件一致

- **WHEN** 在 `services/seat-router` 执行 `npm ci`
- **THEN** 安装按 package-lock.json 完成，无 lock mismatch 错误，退出码为 0

### Requirement: 静态检查基线

仓库 SHALL 提供统一静态检查入口 `npm run lint`，由根 `biome.json` 与入库的基线机制驱动，覆盖 `services/`、`shared/`、`web/console` 的 TS/TSX 源码，并排除 `dist`、`node_modules`、`pocs`、`docs`、`openspec` 与 `.worktrees`。规则集 SHALL 取 Biome recommended 基线；存量诊断 MUST 以入库 `lint/baseline.json`（按文件、规则、计数）豁免为基线项，包装脚本 MUST 对基线外新问题或计数增长返回非零。`npm run lint` 在主检出 MUST 退出码 0，且落地过程 MUST NOT 以全仓格式化或大规模风格重写作为达成手段；CI 独立 lint job 为 SHOULD 级增量。

#### Scenario: 主检出 lint 绿灯

- **WHEN** 在干净的 apply 分支仓库根执行 `npm run lint`
- **THEN** 进程退出码 0，输出包含基线豁免诊断的统计，不要求先修复全部存量问题

#### Scenario: 新增违规被基线拦截

- **WHEN** 任一纳入范围的文件引入基线外 error 级诊断，或使某 `(file, rule)` 计数超过 `lint/baseline.json`
- **THEN** `npm run lint` 退出码 1 并打印新增诊断的文件与规则；还原实验改动后退出码恢复 0

### Requirement: 仓库导览文档与现状一致

根 README 的目录结构段 MUST 描述仓库当前真实顶层布局，至少列出 `services/`（五个服务）、`web/`、`shared/`（三个共享包）、`deploy/`（k8s 清单与脚本）、`openspec/`、`scripts/`、`docs/`、`pocs/`，每项带一句话职责。README 中的验证命令 MUST 与 `scripts/verify-all.sh` 的实际入口一致；顶层目录或验证入口变更时，对应 change MUST 同步更新该段。目录树 MUST NOT 再声称 `shared/` 暂空或遗漏已交付的平台目录。

#### Scenario: 目录树逐项真实存在

- **WHEN** 对照 README 目录树逐项检查路径
- **THEN** 列出的每个路径均存在，且 `services/`、`web/`、`deploy/`、`openspec/`、`scripts/` 等关键目录无遗漏，「shared 暂空」表述消失

#### Scenario: 验证命令可复制执行

- **WHEN** 复制 README 验证段中的命令到仓库根执行
- **THEN** 命令与 `scripts/verify-all.sh` 真实入口一致，openspec 命令携带具体 change 名并可运行

### Requirement: 入库文本无他人机器绝对路径

git 跟踪的文档与文本 MUST NOT 包含 `/Users/<他人用户名>/00.github-private/...` 形态的机器专属绝对路径。历史计划文档中的该前缀 MUST 中性化为 `<仓库根>` 占位或附加「历史机器路径，已失效」注记，且 MUST NOT 改写历史技术决策、命令语义与验收结论；现行文档中的此类 `cd` 或路径命令 MUST 改为仓库相对路径或 `git rev-parse --show-toplevel` 写法；证据文本的脱敏注记 MUST 保留脱敏语义但去除真实用户名字面量。根 README 关于仓库内不出现本机用户目录的约定对全部跟踪文本生效。

#### Scenario: 历史计划路径中性化

- **WHEN** 检查 `docs/superpowers/plans/` 中 2026-12-22 与 2026-12-23 的六篇历史计划
- **THEN** 原机器前缀被替换为 `<仓库根>` 或附失效注记，diff 仅含路径占位替换，技术决策与验收内容不变

#### Scenario: 全仓复查无残留

- **WHEN** 在仓库根执行 `git grep -nE '/Users/[A-Za-z0-9._-]+/00[.]github-private'`
- **THEN** 命令无输出；本 change 自身工件以正则字符类形式引用复查命令，不写入完整泄露字面量

### Requirement: 镜像构建可复现与运行层最小内容

全部服务镜像 SHALL 从仓库根上下文构建。拥有 package-lock 的包 MUST 使用 `npm ci`；作为根 npm workspaces 的 `shared/contracts` 与 `shared/admission` MUST 以根 package-lock.json 为锁来源，Docker 构建采用根锁 `npm ci --workspace` 或 design 记录并经构建冒烟验证的等价锁方案，MUST NOT 新增无锁的浮动 `npm install` 依赖解析。运行层 MUST NOT 包含测试夹具、测试源码与 devDependencies：agy-shell 生产镜像 MUST 删除 fixtures 的 COPY 指令；seat-router 运行层的 shared 包 MUST 取自生产依赖阶段的包根（package.json、dist 与生产 node_modules），MUST NOT 从含完整构建依赖的 build 阶段整树拷贝。

#### Scenario: 依赖安装锁驱动

- **WHEN** 审查六个 Dockerfile 的依赖安装指令
- **THEN** 服务包安装均为 `npm ci`，shared 包安装可追溯到根锁 workspace 方案或 design 记录的已验证回退形态，不存在新增的无锁 `npm install`

#### Scenario: 运行层内容最小且可启动

- **WHEN** 在用户批准的 apply 阶段构建并检查 agy-shell 与 seat-router 生产镜像
- **THEN** agy-shell 镜像内不存在 `fixtures/` 目录，seat-router 运行层不存在 typescript/vitest 等开发依赖，两镜像各自的运行时依赖 import 冒烟打印成功

### Requirement: 发布脚本脏工作区守卫

`deploy/scripts/buildx-push.sh` SHALL 在调用 docker 构建前检查 git 工作区：`git status --porcelain` 非空时默认拒绝执行并以非零退出，输出 MUST 说明 HEAD 短 sha 标签不能唯一对应脏树内容，并提示显式 `--allow-dirty` 逃生用法。仅当传入 `--allow-dirty` 时允许继续并打印脏树警告；`--push` 与 `--allow-dirty` MUST 支持任意参数顺序，未知参数 MUST 以用法错误退出。镜像标签 MUST 继续取 `git rev-parse --short HEAD`，MUST NOT 引入 dirty 后缀。

#### Scenario: 脏树默认拒绝构建

- **WHEN** 工作区存在未提交或未跟踪文件，环境变量齐全但未传 `--allow-dirty` 时执行脚本
- **THEN** 脚本在调用 docker 前以非零码退出，输出包含脏文件提示与 `--allow-dirty` 用法，假 docker 记录显示构建未被调用

#### Scenario: 显式放行与干净树行为

- **WHEN** 脏树附加 `--allow-dirty`，或干净工作区不带该标志执行脚本
- **THEN** 构建继续且标签为 HEAD 短 sha，脏树放行时打印 WARN；传入未知标志时脚本以退出码 2 输出用法
