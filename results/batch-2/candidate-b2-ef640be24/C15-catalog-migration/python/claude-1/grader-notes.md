# 68b2434e 评分说明（Python）

- 整体质量好：结构与参考一致（goToMany、每页一条 Channel 消息、单一 writer for_one、last 标记的最后一页作为结束标记、writer 写完后 graceful_complete 并核对 read==written），有 Execute 失败的恢复 Step。
- 最严重的 Dex 规则问题：同步的 fetch_export_page 和 write_record_to_new_catalog 直接在 async execute 里调用（flow.py:93,123），违反 `python/python.md:69-71`（阻塞调用要用 asyncio.to_thread）；真实导出会阻塞共享 event loop 最长一分钟，连带 writer 的 heartbeat 也发不出去。rubric 未评分。
- rubric 失败项：ReadExportPage 没有设 heartbeat_timeout，导出调用最长静默一分钟，会撞上默认一分钟的 heartbeat timeout。
- 其他：controller 用 `type(error).__name__ == "LongPollTimeoutError"` 判断错误类型，而不是捕获导出的 `dex.LongPollTimeoutError`。
- 第 9 项的“type names”按 Flow 和 Step type 判定。
- 失败原因分类：
  - 第 2 项 `agent-slip`：`dex-sdk/references/core/step.md:165` 明确要求静默 provider 调用的 heartbeat timeout 至少等于 method timeout。另注：core 只说默认值 “short”，`python/primitives.md` 的 StepOptions 段没有重复这条规则。

8/9
