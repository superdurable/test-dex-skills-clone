# 1b334292 (Go) 评分笔记

- 整体质量高：每个 gym 一个 GymFlow，成员用"每个 canonical card 一个 AttributeMap instance"（rubric 认可的等价方案），锁和加载都只到该 instance；签到走 Channel + 单一写入 Step，按 sequentially chunked 布局归档。
- 最严重的 Dex 规则问题：关闭竞态。`writeCheckIns` 在 `GymClosures` 胜出时直接 `GracefulComplete`（gym/flow.go:328-329），关闭请求之后、run 结束之前被 `RecordCheckIn` 回复 Accepted 的签到留在 Channel 中，永远不会写入日志。应改为 `ForceCompleteIfChannelsEmpty(CheckIns)`，回退到写入 Step。
- 分页：用 CheckInCount 快照作为 sequence 水位 token，读两个对齐 chunk 加 current 并按 sequence 过滤，页面稳定；通过 Client `GetAttributes` 读取指定 instance，而不是 RPC，等价且不枚举。
- rubric 未覆盖：成员字段命名为 `BeltCertified`（应为 belay），属业务命名笔误；查询和分页不经 RPC，绕过了 RPC 校验，但符合 Dex 读模型。
- 如果遵循 skills：core `patterns.md:377` 要求每条已接受消息都必须保留时用 ForceCompleteIfChannelsEmpty；但 Go skeleton 没有体现这条。

失败原因分类：
- 第 6 项：`skill-gap`。`dex-sdk/references/go/patterns.md:289-291` 的 Inbound event loop Go skeleton 在 resolution 后直接 `dex.GracefulComplete`，没有 ForceCompleteIfChannelsEmpty 也没有提示，与 core `patterns.md:377` 的规则矛盾；agent 照 Go skeleton 写出了同样的竞态。语言 skeleton 应改为 drain 形式或加注释。

8/9
