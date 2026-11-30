# C14 评分笔记（71c58cad）

- 整体质量高。compile 和 visualize 都通过。地址查询用 GoToMany 三个 lookup，加 bounded retry，失败路由到 DeadEnd 分支。车站用 forN(2) 拿到两个结果，在去 dispatch 的同一个决策里取消其余请求，并另外 withdraw 那些车站。dispatch 用稳定的 per-crew reference，取消信号也传到了 geocode 和 station 调用。
- 最主要的 Dex 偏差（不扣分）：first-win 的赢家没有在自己的决策里用 withCancelingSiblingSteps 取消兄弟 Step，而是先 goTo RecordLocation，再在 location 锁下取消。所以落选的 lookup 要多跑一次 Step 调度，按分钟计费的请求关得晚一点。
- 第二个偏差：车站用普通 Channel crewAnswers.forN(2) 做 quorum，没有用 Join fork/endBranch。core/channel.md 写的是“To join parallel branches, use a Join”。这里只有一轮，保证相同，所以通过。
- 取消用的是 Flow 级的 withCancelingSteps，不是 sibling cancel。只有一轮所以等价；放进循环或多轮就会误伤。
- rubric 没覆盖到的优点：StationUnreachable 加 crewSearchFailed 处理了“两个结果已经不可能”的情况；后到的第三个答复也会被 WithdrawCrew 释放；DispatchUnconfirmed 不会换 reference 重发；启动用 requestId 加 ignoreAlreadyStarted，可以安全重试。
- rubric 没覆盖到的缺点：dispatchCrew 和 withdrawCrew 没收到 AbortSignal，只靠 30 秒 method timeout 限时。不过 reference 是幂等的，所以安全。
- 只要按 skill core/patterns.md「First-win parallel Steps」（winner returns withCancelingSiblingSteps）和「Partial join and reset」的 cancelling 写法，就能避开上面两个偏差。
- rubric_passed/rubric_total: 10/10
