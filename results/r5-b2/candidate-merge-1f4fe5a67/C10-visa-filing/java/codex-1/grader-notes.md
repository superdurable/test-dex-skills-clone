整体：Java，设计与参考答案几乎一致：轮询 Step 在变化时 GoTo 短 Step RecordCheck，RecordCheck 加锁提交 check-status 并写 Stream；3 天 watchdog 与 RecordCheck 共享 outcome 锁并在锁内检查状态；14 天 handler 完整；轮询失败有恢复路由，watchdog 仍保底。
最严重的 Dex 规则问题：门户状态查询 services.check 没有单次调用超时。
rubric 未覆盖：代码极度压缩（单行方法）、可读性差；choosePickup 不改状态，批准后可重复发布 slot（只消费第一个）；controller 只暴露 readStream 包装，由调用方管理 token。
- item 2 失败，agent-slip：core/patterns.md:337「Never: Call an external system without its own timeout」，java/primitives.md:540「calls the provider with its own timeout」。
10/11
