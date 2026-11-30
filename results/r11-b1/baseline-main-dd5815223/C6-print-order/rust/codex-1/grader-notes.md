# e376278b / C6-print-order 评分备注

- 总体质量高：Join fork + go_to_many 一次决策按输入派生每张照片一个 RenderPhoto 分支，PackOrder 用 for_all_branches 等全部分支，从 branch_results 组装 PackingSummary 并 graceful_complete；controller 用 start/get_attributes/wait_for_flow_with_timeout，符合 rubric 全部 11 条。
- objective：compile pass。job.json 的 visualize 总体为 fail，但失败全部来自 workspace 内 `.local/cargo/registry` 下 dex-sdk 1.45.8 源码被扫描；解答自身的 `src/photo_print_order.rs` visualize 为 pass（0 error 0 warning），故记为 pass。
- 最严重的 Dex 规则问题（轻微，不扣分）：RenderPhoto.execute 第 191-196 行自己写了一个重试预算守卫（`context.first_attempt_at().elapsed() >= RENDER_RETRY_BUDGET` 时直接记失败）。skills `dex-app-builder/references/core/step.md:156` 明确说 total duration 从首次尝试计时，"the Step computes no deadline or budget guard of its own"。该守卫锚定 Dex 盖章的首次尝试时间、只阻止截止后的新尝试、不截断运行中的尝试，按 clock judgment 属于结果等价，只记录不扣分。
- rubric 未覆盖的好处：设置了 10 分钟 method/heartbeat timeout（避免默认 1 分钟心跳超时误杀几分钟的渲染）；Execute failure route 到 ReportRenderFailure 并向同一 Join 报失败，保证 Join 总能凑齐；PackOrder 校验每个 line 恰好一个结果；Worker 槽位按 200+2 设置；start 用 request_id + ignore_already_started 处理重复提交。
- rubric 未覆盖的可商榷点：有照片最终失败时订单 force_fail 且不出 packing summary，这是对“全部渲染才 ready”的合理解读，但 prompt 未定义失败结局；README 对此有说明。
- 若遵循 step.md:156 的 "keep trying for up to X" 规则（只用 retry total duration + failure route），可去掉多余的守卫代码。
- 11/11
