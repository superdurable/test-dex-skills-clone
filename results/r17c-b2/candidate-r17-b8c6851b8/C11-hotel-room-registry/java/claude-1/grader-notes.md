# C11 dcea576c 评分备注

- 整体质量较高：四个 Step 的分工合理（PMS 无锁调用 -> 短的加锁保存 -> 无锁 key-card 调用 -> 短的加锁记录结果），compile 和 visualize 都通过；services-log 显示两个 provider 各调用一次，reference 都从 Flow ID 派生，没有重复 apply。
- 最严重的问题（item 4）：`changeRoom` 在 revision 为 0/null 时不拒绝（`RoomFlow.java:81-84,217`），而 register 等的是 `revision >= 1`（`Main.java:133`）。如果在 StartFlow 之后、`SaveRegistration` 提交之前来一个 PATCH，RPC 就把 revision 写成 1，register 会提前返回一份没有 registration number 的记录；之后 `SaveRegistration` 又覆盖了这次修改的 status/rateClass/notes，而这次修改已经回了 200，所以修改被静默丢失（同时也碰到 item 7 的要求，这里只在 item 4 扣分）。
- 对应的 skill 规则：`references/core/error-handling.md` "Wait for a required business milestone" 里的 "Choose the smallest durable condition that proves the promise"。照这条，应该等 `SaveRegistration` 的 Step completion 或 `registration_number` 的 Attribute，或者让 update RPC 在 revision 0 时拒绝（reference 就是这样做的）。
- 可靠性风险（rubric 没覆盖）：两个调用 provider 的 Step 在捕获 `InterruptedException` 后返回 `StepDecision.deadEnd()`（`RoomFlow.java:110-112,170-172`）。如果 Worker 关闭或取消时这个 decision 被提交，Flow 会停在没有记录或 key card 一直 PENDING 的状态，无法恢复；应该抛异常让 Step 重试。
- 投影风险（rubric 没覆盖）：`last_cleaned_at` 是 String Attribute，但 `db/schema.sql` 里这一列是 `timestamptz`；server 把 string 映射到字符列，同步时可能失败。另外 `Instant.now()` 是在 Step 和 RPC 里读的墙钟，没有用设备给的 cleanedAt；这一点不计分。
- 好的地方：Request ID 对完整详情做 hash，并显式写了 `DISALLOW`；lock conflict 在 controller 里有界重试后才回 "try again"；key-card Step 的 heartbeat 和 method timeout 都超过 8 分钟，retry 有上限，HTTP client 也有 9 分钟超时（Java 的阻塞 I/O 不能响应取消，这一点不计分）。
- rubric 漏掉的地方：没有检查 update RPC 在注册完成前的行为，也没有检查中断时 Step 返回什么 decision。

rubric_passed/rubric_total: 9/10
