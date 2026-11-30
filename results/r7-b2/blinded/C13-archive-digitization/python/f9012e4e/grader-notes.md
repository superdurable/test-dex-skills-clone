# f9012e4e / C13-archive-digitization 评分笔记

- 整体质量较高：`LaunchDigitization` 用 `go_to_many` 同时启动 OCR 和 color 两条分支；每条分支是 Admit -> Box -> Pause 的循环，一次 Execute 处理一个 box，进度写在各自的 `ocr-progress` / `color-progress` Attribute 里，两条分支都以 `graceful_complete` 结束。
- 停止的边界比要求更强：`AdmitOCR`/`AdmitColor` 和 `stop_digitization` RPC 共用 `STOP.lock()`，再加上 wake Channel，暂停中的分支不用等完 1 分钟就能停下。
- 最严重的 Dex 规则问题（第 11 项不通过）：`RecognizeBox`/`CorrectBox` 没有设 `StepOptions`。真实的服务调用要 5 到 20 分钟且不发 heartbeat，却没有 method timeout、heartbeat timeout 和有上限的重试预算。README 写着 "Default Dex retries apply to short operations"，等于把这两个 Execute 当成短操作。
- rubric 没覆盖的坏点：用 `RecognizeBox.wait_for` 里一个 5 分钟的 durable Timer 冒充服务耗时，不符合 prompt 说的 fake 直接返回固定结果。这个 Timer 让 Flow 图里多了不存在的业务等待，换成真实服务时还得删掉；它也掩盖了 Execute 需要长 timeout 这件事。
- rubric 没覆盖的坏点：admission 通过后、5 分钟 Timer 结束前如果来了 stop，这个 box 仍会继续处理。按照“已开始的 box 做完”的理解可以接受，但模拟 Timer 让边界变得含糊。
- rubric 没覆盖的好点：start 带 `request_id` 指纹和 `IdReusePolicy.DISALLOW`，初始 Attribute 在启动时原子写入；stop 对已关闭的 run 有处理；README 说明了真实服务需要用 (flow ID, kind, box number) 做幂等 key。
- rubric 没覆盖的小点：服务调用的参数没有显式带上 kind，靠两个不同的服务函数区分。共用一个服务时 reference 会冲突。
- 能避免失败的 skill 指引：按 `dex-app-builder/references/core/self-check.md` 第 22、67、69 行（method timeout、heartbeat timeout 要盖住最长的静默调用，重试预算要显式且有上限）和 `references/core/step.md` 关于 retry budget 的规则，设置 30 分钟左右的 timeout 和有限的重试次数或总时长。按 SKILL.md 的 "Tests keep real durations" 和 fake 只返回固定结果的要求，就不会用 Timer 模拟服务耗时。

rubric_passed/rubric_total: 10/11
