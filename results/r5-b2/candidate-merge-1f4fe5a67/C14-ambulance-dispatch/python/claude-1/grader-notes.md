整体质量：高。三个 provider 各一个 Step type（rubric 接受的替代方案），胜者用 `with_canceling_steps` 取消另外两个；五个站点用 Join fork + `for_branches(round, 2)` + `with_canceling_sibling_steps(RequestStationCrew)`，不 reset round。
取消信号：async Step 在轮询间检查 `is_cancellation_requested`，并在 finally 里 close/withdraw 外部请求，实现了"计费请求立即关闭"。
与参考的差别：胜者不在自己的 commit 里写位置，而是 GoTo `AcceptLocation`，它带 execute lock 和"已写则 DeadEnd"保护。保证相同（只有第一个位置生效），只是多一个 Step。
dispatch reference 用 incident number + crew_id，在重试之间稳定；另有 `RecordDispatchUncertain` 失败路线，把引用写给调度员。
rubric 没覆盖的优点：provider 和 station 的放弃都有带锁计数，失败到无法满足时才 force_fail；`GiveUpOnStation` 也会撤回请求。
小问题（不计分）：`GiveUpOnGeocoder` 记的是 "failed-N" 而不是 provider 名；`DispatchCrews` 会再撤回一次未选中的站点（幂等，无害）。
没有违反 Dex 规则的地方。
rubric_passed/rubric_total = 10/10
