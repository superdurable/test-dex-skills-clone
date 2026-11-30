# cfda4d7f / C13-archive-digitization 评分笔记

- 总体：质量高，结构与参考答案基本一致。`StartDigitization` 用 `go_to_many` 启动 `OcrBox` 和 `ColorCorrectBox` 两个独立分支，每次 Execute 处理一个 box 后 `go_to` 自身；1 分钟间隔是 WaitFor 里的 durable Timer；stop RPC 写 `stop-requested` Attribute，并同时向两个分支的 Channel 发消息；两个分支都用 `graceful_complete` 收尾。
- 没有发现违反 Dex 规则的地方。所用 API（`StepOptions` 字段、`Wait.any_of`、`Channel.for_one`、`graceful_complete`）都已在 dex-python-sdk 1.45.17 源码里核对过。`Attribute.get` 在 Attribute 未设置时返回类型默认值，所以首个 box 读 `STOP_REQUESTED` 不会出错。
- rubric 没覆盖、但做得好的地方：stop 用 `Timer` 和 stop Channel 的 `any_of`，pause 期间收到 stop 会立刻生效；状态区分 finished、stopped 和 running；start 用 `IdReusePolicy.DISALLOW` 加 `ignore_already_started` 和 request_id，重复 start 是幂等的；README 写明了假设（单一客户、失败 3 次后 Flow 失败、history 中约 4000 次 Step 执行）。
- 小问题（不计分）：
  - 服务调用是同步 Python，没有 client 超时。dex-app-builder SKILL.md 的 "Silent calls need a higher heartbeat timeout" 建议同步 Python 调用自带超时。stand-in 可以接受，但真实 client 应该补上。
  - `app.py` 的 dataclass 名叫 `Runtime`，是 generic 名称。
  - 走到最后一个 box 之后会多一次 Step 执行，只用来写 finished 状态；功能上无害。
  - 除了 Channel 还多存了一份 Attribute，两者有冗余，但职责清楚（Attribute 用于 Execute 检查，Channel 用于唤醒 pause）。
- 没有失败项，所以没有需要对应的 skill 指引。
- rubric_passed/rubric_total: 11/11
