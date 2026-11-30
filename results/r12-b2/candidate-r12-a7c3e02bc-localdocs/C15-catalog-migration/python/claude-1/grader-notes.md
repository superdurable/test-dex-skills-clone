# bf4d14e8 / C15-catalog-migration 评分说明

- 整体质量高：`BeginMigration` 用 `go_to_many` 同时启动 `ReadPage`（每次 Execute 读一页，cursor 放在 Step input，自循环）和 `WritePage`（`PAGES.for_one()` 单消费者，逐条按序写），最后一页带 `is_last` 标记作为结束标记，写端在消费到它之后才 `graceful_complete(MigrationResult(read, written))`；两个计数 Attribute 各由一个分支写，controller 用 `get_attributes` 读进度。
- 客观检查 compile=fail 是检查脚本造成的假阴性：`migration/` 没有 `__init__.py`，脚本把 `flow.py` 当顶层模块 `flow` 导入，`from . import services` 因而失败。用 `dex-python-sdk==1.45.17` 以 `migration.flow` 导入并构造 `Registry([MigrationFlow()], allow_async_handlers=True)` 均成功。另外它缺 `pyproject.toml`/`requirements.txt`，只在 README 里写了安装命令，这算交付上的小缺口。
- 没有发现严重的 Dex 规则违规。
- rubric 没覆盖的设计取舍：解答加了 `read-credits` Channel 做背压，最多领先写端 20 页（`MAX_PAGES_AHEAD`），目的是守住每个 Channel 1000 条 pending 消息的上限和 64 MiB 的 active state 上限。这在 Dex 里是正确设计，但业务要求旧系统关停前"尽早读完"；写端比读端慢时，读端最终只比写端早约 20 页结束，削弱了这一业务目标。20 页（约 1 万条）也比上限允许的窗口保守得多。rubric 明确说容量处理不加分也不扣分，所以第 1 项判通过，只在这里记录。
- 次要问题：`fetch_export_page` 是同步调用，经 `asyncio.to_thread` 执行。await 能被取消，但线程本身不会停下，而且没有客户端超时（rubric 只是推荐，不计分）。skill `step.md` 的 "A call that cannot observe cancellation ... prefer giving such a call its own timeout" 覆盖了这一点。
- 好的地方（rubric 没覆盖）：重试时整页从头重写，靠 record number 去重来保证顺序和效果不重复；`ReadPage`/`WritePage` 设了执行失败路由，转到 `FailRead`/`FailWrite`；start 有 `request_id` 和 `ignore_already_started`，可安全重试；写端 heartbeat 间隔合理。
- 写端在完成前读 `RECORDS_READ` 做 read==written 校验。因为读端在发布最后一页的同一次 commit 里更新了这个计数，写端的 snapshot 一定能看到它，所以校验正确，只是多余（skill 的 Retry snapshots 规则成立）。
- 没有失败项，不需要额外对应 skill 指引。

rubric_passed/rubric_total: 9/9
