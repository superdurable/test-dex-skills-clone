# df14a711 (TypeScript) grader notes

- 整体：业务行为正确。Join fork 两个分支，ProcessBox 处理一个 box 并提交进度，PauseBetweenBoxes 用 1 分钟 Timer + 按 kind 的 ChannelMap stop 消息，AwaitBothKinds 等全部分支后 gracefulComplete；失败路由 RecordKindFailure 也 endBranch。
- 最严重的 Dex 规则问题：两种工作共用一个 Step type `ProcessBox`（`this.services[work.kind]` 分派），由 `KINDS.map` 运行时 fork。这正是 skills 禁止的"把固定图写成运行时 fan-out"，Flow 图上两种工作不可区分，也无法按服务设置 StepOptions。
- stop 边界（第 5 项判通过，理由）：检查在下一个 box 开始之前（PauseBetweenBoxes 的 WaitFor 消费 stop 消息，Execute 据此结束分支），不是"下一个 box 开始后才检查"。漏网窗口是"Timer 满足 anyOf 之后到 ProcessBox 派发之间"提交的 stop（以及 box 0 派发前的 stop），只多出 Pause Execute 的一次派发和提交，与参考答案接受的"box Execute 交给 Worker 后提交的 stop"同属 Step 边界上的毫秒级竞争；在 box 运行期间或暂停期间到达的 stop 都必然生效，rubric 也接受 Channel 方案。这一窗口比参考答案略宽，属边界情况。
- rubric 未覆盖：ProcessBox 设了 40 分钟 method timeout，但没有提高 heartbeat timeout，5-20 分钟静默调用会失败（skills `core/step.md:165`）。
- 失败项原因分类：
  - item 1: agent-slip。`KINDS.map` 把固定的两个分支写成运行时 fan-out，正违反 `dex-sdk/references/core/patterns.md:69` "Do not turn a fixed graph into runtime fan-out only to shorten source code"；`:73` 静态并行是 "a fixed set of distinct Step types"。
- 若遵循 Static parallel Steps，用 RecognizeTextBox/CleanUpImagesBox 两个 Step type 即可避免该失败。

rubric_passed/rubric_total: 9/10
