# 9d037515 / C20-travel-assistant 评分说明

- 整体质量：手写 Flow，结构清楚，与参考设计高度一致：每个员工一个长期 Flow，Channel `inbox` FIFO 排队，模型调用与提交拆成 `CallModel`（无锁、可取消）和 `CommitModelResult`（持 `turn` 锁），预订单独 `RunBooking` Step，reference = `<flowId>-t<turn>-r<round>`，Stop 只取消无外部副作用的 Step，进行中的预订结果保留。services log 证实 `timeout_after_apply` 后用同一 reference 重试，只 apply 一次。
- 客观检查：compile 失败。原因是 `travel/flow.py` 导入 `httpx`，但仓库没有 `pyproject.toml` 或 `requirements.txt` 声明它（`dex-python-sdk` 1.45.17 的依赖里没有 httpx），README 里只写了手动 `uv pip install ... httpx`。这是交付缺陷，不是 Dex 规则错误。
- 最严重的 Dex 规则问题：无严重违规。次要问题：`StartConversation` 不持 `turn` 锁就写 `turn`（visualize 警告 `lock_requirement_not_declared`），与同时到达的 RPC 理论上可能互相覆盖；Attribute 定义没有声明 `writes_require_lock`。
- rubric 没覆盖的问题：(1) Summarize 的 batch 取自 `recent-messages`（上限 100）；如果多次 `SkipSummary` 后未摘要的消息超过 100 条，`summarized_upto` 会越过从未进入摘要的消息，模型上下文丢失一段内容（完整历史仍可分页读）。(2) Stream `answer` 4 MiB 用于存续多年的会话，没有说明旧数据怎么处理。(3) `history-tail` 和 `history-chunks` 只在 Step 里写，没有显式加载（visualize 报 `unused_resource`），能运行，但可读性差。(4) 审批用一个不带 key 的 Channel 加 Turn 状态绑定 call ID；在一次只有一个待审批调用的前提下是正确的，过期 token 也有处理。
- 建议：skill 的依赖和打包检查清单（交付时声明所有第三方依赖，例如 pyproject）可以避免 compile 失败；用 Attribute 锁要求的规则（start Step 写共享状态时也加锁，或声明 `writes_require_lock`）可以消除锁警告。
- 得分：10/10
