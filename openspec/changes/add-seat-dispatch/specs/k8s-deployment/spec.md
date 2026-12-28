# Spec Delta

## MODIFIED Requirements

### Requirement: 部署顺序与字段替换文档

`deploy/k8s/README.md` SHALL 说明部署顺序（命名空间与 Secret → 数据库可达性确认 → 迁移 Job → 各 Deployment → 冒烟探活）与逐文件字段替换清单。每个需要九江现场填写的占位符 MUST 在清单中出现，并注明取值来源（现场提供、密钥管理或由脚本生成）。README SHALL 补 seat-agent 上线章节，覆盖：池节点主机前置（`/data/identities` 属主 uid 1000 权限 0700；agy 发布物内置于 seat-agent 镜像 `/opt/agy`，主机无需预置）、身份目录 agy 授权态灌入步骤、seat-router 连接 seat-agent 的服务 URL 与服务令牌字段替换及取值来源。冒烟探活 SHALL 包含通道二真实回合验证：经 New API 渠道测试或集群内直调 seat-router `/v1/chat/completions` 完成一回合并返回真实模型内容。agy-shell 运行树灌入与真实 agy 二进制链路首次真机执行时，README 与验证记录 MUST 如实标注验证状态演进，不得冒充已验证。

#### Scenario: 占位符可对照替换

- **WHEN** 按 README 清单逐项检查模板文件
- **THEN** 模板中每个 `<...>` 占位符都能在清单中找到对应的文件、字段与填写说明

#### Scenario: seat-agent 字段替换完整

- **WHEN** 按 README 上线 seat-agent
- **THEN** 占位符清单覆盖池节点 nodeSelector、`agent-service-token`、GE ADC 凭证与身份凭据来源，无占位符残留进入集群（agy 二进制与收据路径为镜像内置固定值，非现场占位符）

#### Scenario: 通道二真实回合冒烟

- **WHEN** 执行冒烟章节的通道二步骤
- **THEN** seat-router `/v1/chat/completions` 返回真实模型内容而非 501，seat-agent `/healthz` 的 healthy 数与已注册身份一致

#### Scenario: 未实测项状态演进如实标注

- **WHEN** 运行树灌入或真实 agy 链路在本 change 首次真机执行
- **THEN** README 验证状态节从「未经端到端实测」更新为带日期的实测结论，失败时保留原标注并记录失败事实
