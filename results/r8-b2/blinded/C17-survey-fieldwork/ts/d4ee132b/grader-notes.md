# d4ee132b / C17-survey-fieldwork 评分笔记

- 整体质量较高：顶层 FieldworkFlow + StudyFlow，启动幂等（requestId=完整 input 的 digest、ignoreAlreadyStarted、DISALLOW），30 天 Flow timeout，对账读取子 Flow 终态，quick 达到阈值后 TERMINATE 剩余 fieldwork；作者实际跑过 full、quick、超时、停止各路径（.local/*.json）。
- 最严重的 Dex 规则问题：fieldwork 的 Flow ID 是 `fieldwork-${sha256(number)}-${attempt}`（domain.ts:109），业务身份被拆成多个 Flow ID：retry 生成新 Flow ID 而不是同一编号下的新 run，团队无法直接用编号在 Dex 里查找/停止，必须扫描 attempt（controller.ts:30-43）。第 1 项因此 fail。
- 次要观察：没有 rejected-admission 路径，FlowAlreadyStartedError 会让 LaunchFieldwork 重试 15 分钟后让 study 失败；但 controller 的 identifier() 拒绝 `/`，`study/...` 编号只能由本 study 启动，基本满足 skill 的“映射保证只有重放能启动”例外，未作为扣分主因。
- rubric 未覆盖的问题：AwaitFieldwork 用 5 秒对账 Timer 自循环（study.ts:107），fieldwork 持续数天到 30 天，每轮是新的 Step 执行并对最多 500 个子 Flow 各做 2-3 次 Client 读取，history 和负载会极大；应按 patterns.md#polling 用合理间隔（如小时级），靠 notify RPC 及时推进。
- rubric 未覆盖的优点：DISALLOW 让 attempt-1 Flow ID 只有一个 run，study 的读取和 stop 天然不会碰到别的 run（run isolation 好）；cancelled 与 terminated 区分，“study 停止”只列 TERMINATE 的编号。
- 其他小点：Client 经构造器注入 `() => client` getter 以打破循环依赖，可接受；FieldworkFlow 完成时不带 output，count 仅在 Attribute 中。
- 若遵循 SKILL.md “Child jobs with their own identity are top-level Flows” 及 flow.md#child-jobs-with-their-own-identity（Flow ID 即业务编号，retry 是同一 Flow ID 的新 run，按存储的业务身份认领或记为 rejected），第 1 项可通过。

8/9
