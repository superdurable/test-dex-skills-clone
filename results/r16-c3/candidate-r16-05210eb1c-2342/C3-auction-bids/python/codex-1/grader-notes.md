出价的受理、编号和入账在同一次持锁提交中完成，卖家关闭与超时关闭也使用同一把锁。2,000 个环形槽位支持定量保留和游标分页。
客观检查为 compile=fail、visualize=pass。job.json 将导入失败定位到提交中夹带的 .dex-auction/verification/clean 环境副本。
主源码的可视化警告是 AUCTION 未声明 writes_require_lock。实际写入路径均已注册 AUCTION.lock()，此次审查未发现漏锁写入。
评分项以外仍有迟到重试风险：dex_auction/controller.py:84 会重试提交结果未知的传输错误；若期间已有 1,000 个较新请求挤出原 request_id，同一出价可能再次入账。README.md:72 已说明窗口限制。按技能的 RPC 去重指引，要覆盖窗口外重试，需持久化业务请求键或先核对提交结果。
16/16
