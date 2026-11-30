# C17 2bc8eee8 评分笔记

- 总体：设计基本正确且简洁。fieldwork 是独立的顶层 Flow，Flow ID 由 fieldwork number 决定；study 在 Execute 里用稳定的 Request ID 启动它；对已存在的 run 用 `fw-panel`/`fw-questionnaire` 校验身份，不符就记为 `rejected`；用 5 秒的 reconcile Timer 通过 Client 读取子 Flow 状态，覆盖了失败、超时和团队 StopFlow；quick study 收尾时调用 panel stop，再调用子 Flow 的 stop RPC；Flow timeout 设为 30 天。
- 最严重的 Dex 规则问题：`ENDED` 集合包含 `rejected`（study.py:18），quick study 的 quorum 按 `ceil(n/2)` 计算全部 panel（study.py:146）。结果是解法自己记为 rejected 的 admission 也计入 quorum，没有按 `min(ceil(n/2), admitted)` 只计入已接纳的 fieldwork（item 5 失败）。
- 客观检查失败：没有 pyproject/requirements，`panel.py` 依赖的 `aiohttp` 没有声明，所以两个 Flow 模块 import 失败。visualize 报了 5 个 Step 缺 `dex:group`/`dex:explanation`，另有 2 处 `hidden_dex_decision`（`_finish`、`_close` 把 Step 决定藏在 helper 里）。
- rubric 没覆盖的问题：Client 通过一个可变的 `holder` dict 在构造之后注入（app.py:13-21），违反构造函数注入规则，rubric 按 provider 放行；`invoke_rpc` 的 stop 没有传 Request ID，Step 重试会重复发布 stop 消息（无害）；fieldwork 失败时以 completed 结束，结果里带 failed，Flow 本身不是 failed（按业务等价放行 item 2）；quick report 的 `ended_panels` 也列出了 rejected panel。
- rubric 没提到的优点：panel 的 start reference 用 `flow_id:run_id`，团队重试时会重新启动 panel fieldwork；timeout handler 也会停掉 panel。
- 能避免失败的 skill 指引：按 child-jobs-with-their-own-identity 的做法，先等全部 admission 的决定，再按已接纳数计算 `ForN(min(ceil(n/2), admitted))`，把 rejected 作为独立状态、不计入 quorum；按 FDG 2.0 的规则给每个 Step 写 `dex:group`/`dex:explanation`，Step 决定直接 return、不藏在 helper 里；声明全部依赖。

8/9
