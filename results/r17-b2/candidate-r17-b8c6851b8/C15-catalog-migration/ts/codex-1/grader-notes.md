# 81520fa6 / C15-catalog-migration 评分说明

- 总体质量高：reader 与 writer 由 `goToMany` 并行启动，reader 每次 Execute 读一页、把 cursor 放在 Step input，页面先落到 `ExportSpool`（文件存储，硬链接原子写，重试复用已保存页面），再向 `pagesReady` 发布页号；writer 用 `forOne` 单线程按页、按记录顺序写入，带 `record_number` 去重。
- 超时与重试：reader `executeMethodTimeoutMs` 100s、`heartbeatTimeoutMs` 90s，传 `cancellationSignal`，另有 75s 客户端超时；writer 每批 20 条，5s 单次超时，120s/110s，`totalDurationMs` 7 天，有上界。
- 没有发现违反 Dex 规则的地方。WaitFor 只等 Channel；schema 完整；Attribute 各由一个分支写。
- 结束标记用"最后一页的消息"（spool 中该页 `next_cursor` 为 null）代替单独的 sentinel 消息。它与 sentinel 的保证相同：标记在所有记录之后到达，writer 写完最后一页才完成。第 5 项据此判为通过。
- 轻微设计弱点：writer 完成时读 reader 分支的 `recordsRead` 和 `exportFinished` 做校验（migration.ts:177-179）。reader 在同一次提交里发布最后一页并写这两个 Attribute，之后就 `deadEnd`，所以这里没有竞争。参考答案把总数放进结束标记，不读别的分支的 Attribute，更干净。
- rubric 没覆盖的问题：spool 是本地文件系统，多 Worker 部署时必须共享同一目录（README 写明了），页面也从不清理；作为外部存储的替身可以接受（规则 6）。消息只带页号引用，避开了 `maxFlowStateBytes` 容量问题，这一点比参考答案好，但不计分。
- 客观结果：harness 记录 visualize=error，`visualizeFiles` 为空，原因是 workspace 里没有 typescript 包（环境问题）。在临时副本里通过 NODE_PATH 指向已安装的 typescript 重跑 `dexcli visualize --schema-version 2.0`，结果 valid=true、没有 diagnostics，所以记为 pass。compile 通过。
- 服务日志：每个 branch 1200 次写入，全部 applied，没有重复；有 1 次 export 被客户端中止（恢复测试时杀了 Worker），重试后正常。
- 不需要补充 skill 指引；如果按 drain-channels 模式在结束标记里带上读取总数，就不必跨分支读 Attribute。

9/9
