# b23b643f grader notes (Python)

- 整体质量高，最接近参考设计：轮询 Step 在状态变化时交给短的提交 Step `RecordCheckStatus`（持锁），由它提交 `check-status` 和 revision、写 Stream，再回到轮询；3 天 watchdog 与它共用 `application-status` 锁，并检查 check 是否仍未结束；控制器按 revision 去重，读 Stream 超时时再读一次 Attribute 补漏。
- 最主要的违规：`run_demo_failures.py:44` 把 14 天的 Flow timeout 缩短为 5 秒来跑 handler。脚本注释称 "the Flow timeout is a durable Timer that this client cannot skip"，这与 skills 的说法相反。3 天 Timer 则正确地用 `skip_timer` 测试（`run_demo.py:65`）。
- rubric 没覆盖的问题：查询出错被当作"本轮无结果"继续轮询，这可以接受，因为 Timer 负责兜底。轮询 Step 的 3 天 Step options 每次重入都会重新计时，但这里 watchdog 才是真正的期限，所以无害。`poll_interval` 做成参数并在 demo 里缩短；这是轮询间隔，不是业务期限，可以接受。
- 失败原因分类：
  - item 8 `agent-slip`：`dex-sdk/SKILL.md:135`（"Tests keep real durations ... Never make a business deadline a parameter only so tests or demos can shorten it"），`core/timer.md:30` 和 `core/flow.md:109`（"The Flow timeout is also a Timer. SkipTimer can fire it early by index"）都写得很清楚。另有一个次要的 docs 缺口：skills 没有说明 SkipTimer 选中 Flow timeout Timer 时要用哪个 Step execution ID。

rubric_passed/rubric_total: 10/11
