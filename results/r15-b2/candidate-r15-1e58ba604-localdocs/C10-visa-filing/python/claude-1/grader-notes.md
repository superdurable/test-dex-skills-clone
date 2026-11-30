# 8ccfab4d / C10-visa-filing 评分说明

- 总体：设计正确、简洁。提交用固定 reference `visa-<application_number>` 加 5 次重试，失败后走 `ExecuteFailure` 恢复路径；轮询用 WaitFor Timer 形态，Timer 间隔指数退避，上限 15 分钟；3 天时限由与轮询 Step 同时启动的 `OverdueWatch` Timer 承担；14 天时限用 Handler 策略的 Flow timeout；页面实时更新靠 `version` Attribute 加 `wait_for_attribute_match`。services-log 显示正常、拒绝、提交失败、重试成功、逾期、过期六个场景都用真实服务跑过，`applied_more_than_once` 为空。
- 最严重的规则问题：`dexcli visualize` 失败，6 个 Step 都缺 `dex:group` 和 `dex:explanation` 指令（12 个 error）。本题不做 UI、走 SDK 路线，按 skill 这不算硬性规则，rubric 也不计分，但 Flow 无法在 Dex Web 里显示。
- 3 天 watchdog 没有按参考答案用 `AnyOf(Timer, Channel)` 加共享锁，而是让 `CheckSecurity` 与 `OverdueWatch` 在各自的结束决策里用 `with_canceling_steps` 互相取消。按 skill 语义，取消对象在提交时才选定，被取消 Step 之后的结果会被丢弃，所以两种结局不会同时提交，保证等价，第 4 项判通过。skill 建议"在一个等待 Step 里用 AnyOf 竞速 Timer"，这里没有采用。
- rubric 未覆盖的问题：
  - `CheckSecurity` 沿用默认重试策略。门户若长时间不可用，超过默认重试总时长后 Flow 会直接失败，没有业务状态。
  - `version` 在并行的 Step 和 timeout handler 里做无锁的读-改-写，可能丢失一次递增；`get_state` 会读全部 Attribute，影响不大。
  - RPC 读 `STATUS` 时没有锁住 `STATUS`，可能与同时写入 `expired` 的 timeout handler 交错。
  - visualize 报 `pickup-slot` 被 RPC 和 Step 同时写入的锁警告。
  - 同步 urllib 设置了 15s 客户端超时，这点做得好。
- 可以避免以上问题的 skill 指导：`references/python/python.md` 和 `references/core/cli.md` 中关于每个 Step 加 `dex:group`/`dex:explanation` 指令的要求；SKILL.md 中"Race a Timer in one waiting Step"的建议；以及 deadline watchdog 模式里共享锁的写法。

11/11
