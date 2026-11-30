# 0ce8ff05 (Go) 评分笔记

- 整体质量良好：每个 gym 一个 GymFlow；成员目录用 FNV-1a 32 % 4096 hash 分区，分区内是 canonical card -> Member 字典；写入锁加载同一分区，并带 ExpectedVersion 乐观校验；签到走 Channel + 单一写入 Step，chunk 为 100，按首 sequence 归档。
- 关闭设计正确：CloseGym 在 `closing` 锁下置位并把关闭标记放入同一个 Channel，此后签到被拒绝，已排队的签到先写完再 GracefulComplete，不丢已接受的签到。
- 取舍（rubric 未计分）：`CheckIn` RPC 每次都锁 `closing`（gym.go:61），多个前台同时签到会互相产生 lock conflict，controller 不重试。reference 的签到 RPC 同样锁 state 和 current，所以这是争用取舍而非错误；用 ForceCompleteIfChannelsEmpty 关闭可以让签到发布不需要锁。
- 分页用 sequence 水位 token，读至多两个归档 chunk 加 current，页面稳定。
- 代码风格偏紧凑（单行 GetRPCs、短名 `s`、`c`），可读性一般；controller 是 stdin JSON 命令程序，所有动作都能触发。
- 无失败项。

9/9
