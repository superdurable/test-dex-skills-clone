# C17-survey-fieldwork / 6db3fbd5 评分笔记

- 整体质量较高：`FieldworkFlow` 是独立的 top-level Flow，Flow ID 就是 fieldwork number；每次启动都设 30 天 Flow timeout（FAIL），request_id 由完整请求哈希得出；study 用 Channel 通知加 <=5 分钟的 reconcile Timer 读取子 Flow 的终态，failed、timeout 和 StopFlow 都算 ended；quick study 用带 claimed `run_id` 的 stop RPC 停掉剩下的 fieldwork，子 Flow 走自己的 Steps 结束，报告列出 stopped numbers。
- 最严重的 Dex 规则问题（item 1）：`LaunchPanel`（study.py:166）没有处理 `FlowAlreadyStartedError`，也不读已有 run 的 `JOB` 身份来比对。题目说其他团队会直接启动 fieldwork，而 `panel-` 前缀只在本 controller 里保留，所以同号的外部启动会让这个 Step 无限重试；没有 rejected admission 状态，study 永远收不齐 launch，会卡住。
- rubric 没覆盖、只作记录的 run isolation 问题：`terminal_result`（study.py:101-103）发现最新 run 不是 claimed run 时直接抛 `RuntimeError`。如果 fieldwork 团队在 study 运行期间换了一个 run，整个 collector Step 会反复失败、study 停住，这一轮批量读到的结果也会丢失。按规则 run isolation 不计分，只作记录。
- `LaunchPanel` 启动后用 `describe_flow` 读最新 run 的 `started_at`，没有确认 run_id 一致（小问题）。
- 失败的 fieldwork 以 `graceful_complete(FieldworkResult("failed"))` 结束，而不是让 Flow 失败；业务上可以接受，item 2 判通过。
- 加分点：stop RPC 校验 run_id，与 `RecordFieldwork` 共用 `RESULT` 锁来消除竞争；retry 用 `ALLOW_IF_NOT_RUNNING` 和新的 request_id（身份中含 `previous_run_id`），能拒绝 active run。
- 如果按 skill `dex-app-builder/SKILL.md` 的 "Child jobs with their own identity are top-level Flows" 和 `references/core/flow.md#child-jobs-with-their-own-identity` 去做（捕获 already-started 错误，读存储的业务身份，比对一致才 claim，否则记录 rejected admission），就能避免 item 1 失败。
- objective：compile pass，visualize pass（0 error / 0 warning）。

8/9
