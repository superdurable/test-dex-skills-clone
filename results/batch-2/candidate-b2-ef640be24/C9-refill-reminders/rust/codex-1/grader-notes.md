# ee65ae29 (Rust) grader notes

- 整体质量好：首次提醒的延迟在 WaitFor 里由 `first_attempt_at` 与解析出的时刻算出（与参考设计同一时间来源），首次与重复提醒分为 Remind/Recurring 两个 Step（rubric 接受的替代）。
- 结束机制：一个 RPC + STATE 锁 + ENDED Channel，Execute 持锁先查 `ended_by` 再显式查 Timer，已接受的结束后不再发送。按评分规则 2 视为等价设计通过；rubric 的 "two RPCs" 措辞没有预料到这种形式。
- unreadable 时 Timer 延迟为 0、置 `unreadable_time`，之后每 3 天；歧义时刻也当作 unreadable，可辩护，不计分。
- 未计分事项：Cargo.toml 固定 `dex-sdk = "=1.44.0"`，不是当前 1.45.8（README 说 1.45.8 与 1.44.0 的 protocol 不兼容）；编译通过，未扣分。
- 第 9 项失败：Step 类型 `Initialize`、`Recurring` 以及 Attribute 类型 `State` 是通用名，不是领域名（schema 部分通过）。
- 第 9 项原因分类：`skill-gap`。`dex-sdk/references/rust/rust.md:274` 清单只写 "Flow type named after its domain"，没有覆盖 Step 类型；`SKILL.md:146` 只说 "Name Flow types after their domain" 和 "Prefer complete, precise names"。Python（python.md:244）和 TypeScript（typescript.md:216）清单都明确写了 Step 类型要用领域名，Rust 清单缺这一条。
- 同语言对比（与 7db806a2）：两者结构相近，判分标准一致；差别只在命名。

8/9
