# 评审记录（2026-12-28）

## 评审方式与结论

- 评审方式：受用户委托代评（deploy 域组）；证据抽检十余处全部命中（Squid 1087 现状与既有认证口径、network-policies.yaml 九条 ingress 策略与文件尾 DNS 注释模板、adapter ConfigMap/Secret 注入点、seat-agent env 组装源码位置等）。
- 结论：四工件整体成立。1 条 P1、2 条 P2，全部已修；修订全部落在本目录四工件内。
- 本文档与 proposal/tasks 顶部的「立项评审通过（2026-12-28）」声明共同构成本次评审的放行记录。

## 结论与修复明细

- [P1][已修] design D1 conf.d 片段与 tasks 1.5：1088 免认证端口原先只限 `src 127.0.0.1/32`，目标端口不受控，一旦落地即成为绕过 1087 端口白名单的后门。修订后片段继承 1087 管控面：`acl CONNECT method CONNECT` 加 443/80/8080 端口白名单限定，`http_access deny !jupiter_safe_ports` 与 `http_access deny CONNECT !jupiter_ssl_ports` 兜底；并补注 `http_access` 按首条匹配，1088 段所在的 conf.d include 插入点必须位于主配置末尾 deny 之前，白名单端口值以任务 1.1 核对的 1087 现网 ACL 为准。tasks 1.5 同步修订：落盘前先核对 include 位置；新增负向用例两条 curl，即 CONNECT 到非白名单端口 8443 被拒、非 CONNECT 请求到非 safe_ports 端口 8081 被拒，两条全部拒绝才判通过。
- [P2][已修] specs/k8s-deployment/spec.md 补首行 `# Spec Delta` 标题，对齐 harden-delivery-baseline 与 add-observability-stack 的 delta 文件风格。
- [P2][已修] tasks 2.3 负向测试范围限定「jupiter 命名空间内」除 egress-tunnel 外无 Pod 能连 `43.163.112.48:22`；注明本 change 策略只选中 jupiter 命名空间，moldex-maas-new 等其他命名空间不在覆盖与验证范围。

## 实施放行

- 闸门已撤：proposal 与 tasks 顶部声明替换为「立项评审通过（2026-12-28，受用户委托代评）」。
- 硬门不变：任务内 BLOCKED-ON-现场 与真机 apply、服务器改动（authorized_keys 追加、Squid conf 落盘与 reload）、烧 GE 额度项仍需用户当场批准，不得绕过；真实外部调用一律 mock。
- 合并顺序：本 change 与 add-observability-stack 同改网络策略相关内容，按 delivery-baseline → add-observability-stack → harden-egress-network 串行合并；observability 的抓取放行用独立文件 `deploy/k8s/monitoring/networkpolicy-scrape.yaml`，与本 change 改 `deploy/k8s/network-policies.yaml` 物理错开，后合并方仍需 rebase 并复跑 `openspec validate harden-egress-network --strict`，核对前序改动仍在。
