# bd2452d7 / C12-climbing-gym-members 评分笔记

- 整体质量较高：目录用 sha256 取模 1024 的 hash 分区 AttributeMap，Client 只锁并加载目标分区；`normalize_card` 在 controller 和 RPC 两侧一致；更新是字段 patch 加分区锁，锁冲突有退避重试；签到日志用 `log-state` 计数器加 100 条一块的 chunk，分页以绝对序号 `before_seq` 为锚点，旧页稳定。
- 最严重的 Dex 规则问题：每个 gym 拆成两个 Flow（`gym-<id>-directory` 和 `gym-<id>-log`），由 `GymService.open_gym` 在调用方连续两次 `start_flow`、`close_gym` 连续两次 close RPC（`climbing/service.py:68-91`）。违反 skill「One owning Flow」（API 边界不串联依赖的多次 start）和「one Flow per business lifecycle」；进程在两次调用之间退出时，gym 处于半开或半关状态，目录已关时签到仍可写入，不满足「作为整体关闭」。第 1 项因此失败。
- 两个 Flow 之间没有 RPC 往来，所以不违反「Flow boundaries」规则本身，但签到无法校验目录（README 也承认）。
- rubric 没覆盖的优点：`stale_chunk` 检查保证写入的 chunk 正是 Client 锁定的那个实例；`stress_check.py` 对并发更新和签到序号做了断言；README 说明了 64 MiB active state 的风险。
- rubric 没覆盖的问题：所有签到都在 `LOG_STATE` 一把锁上串行，高峰时会 `Busy`；每个签到前多一次 `get_attributes` 读 LOG_STATE，增加往返；分页和查询走 Client 读而非 RPC（等价，可接受）。
- visualize 警告 `lock_requirement_not_declared`（`members` 写入依赖调用方传锁）；参考答案同样由调用方加锁，不扣分，但声明锁需求更稳妥。
- 若遵循 `dex-app-builder/SKILL.md` 的「One owning Flow」和 core reference 表中「one Flow per business lifecycle」，把目录和日志放进同一个 gym Flow，即可通过第 1 项。

8/9
