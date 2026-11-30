总体：紧凑正确。两个 Step，单个 struct Attribute 保存计数、原因与 unreadable 标志；RPC 与两个 Step 共用 STATE 锁，发送前复查持久化 ended_by，再显式检查 Timer。
reference 由已提交计数派生，重试稳定。
rubric 未覆盖：歧义夏令时时间判为 unreadable（可接受）；`!has_any_timer_fired` 分支会以原延迟重新等待（实际不可达）；SendReminder 无重试上限和失败处理；Cargo.toml 中 chrono、serde 未精确固定版本；控制器对锁冲突不重试，由 README 交给调用方。
最严重的 Dex 规则问题：无。
9/9
