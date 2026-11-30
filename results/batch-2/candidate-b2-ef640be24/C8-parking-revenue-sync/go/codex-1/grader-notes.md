# e426940f 评分笔记（Go）

- 总体：设计紧凑且正确。用单个 scheduleAction Channel 带 run/skip 值代替两个 Channel，用 Done==Total 计数控制完成，人工决策在 summary 锁下检查并删除 failures[n] 后发布，保证每次失败最多一个决策。
- 最严重问题：book 的 RetryPolicy 没有设置 TotalDuration（agreement.go:165）。默认 4 小时只够两次 2 小时尝试，第三次不会被调度。
- 次要：ExecuteMethodTimeout 正好 2 小时，没有余量，恰好 2 小时的导出可能被超时截断；Step 类型名 begin/failed/resolve 偏泛；README 自称"incomplete prototype"。
- rubric 未覆盖：完成数只有 Done/Issued，不区分 booked/skipped；Dex Web Summary/Display 为空。
- 失败项原因分类：
  - #6 `skill-gap`：dex-sdk/references/core/step.md:154 只说"because its default is long"，没有写出 4 小时默认值，也没说预算要覆盖 尝试数×方法超时+退避，会让人以为默认值足够。
- 若按 core/step.md 的时间界限显式设置约 7–8 小时的 TotalDuration，可避免 #6 失败。

rubric_passed/rubric_total = 11/12
