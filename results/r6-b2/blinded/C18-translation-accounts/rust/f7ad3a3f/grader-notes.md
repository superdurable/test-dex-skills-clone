# f7ad3a3f / C18-translation-accounts 评分笔记

- 总体：交付物严重不完整。`src/lib.rs` 只有一个单 Step 的 `TranslationFlow`（`lib.rs:19-47`），文件头自述 "Account admission is not implemented"（`lib.rs:1`）。没有 account Flow、submission Flow、Registry/Worker、controller，也没有任何 Channel 或 RPC。
- 编译和 `dexcli visualize` 通过，但只覆盖这一个翻译 Flow。
- `DESIGN.md` 的设计描述大体合理（每 account 一个长期 run、25 个 slot、500 上限在同一把锁下判断、close 后把未领取的文档交还给 submitter、vendor 幂等 key 用 translation number），但全部停留在文字，没有代码；评分只看代码。
- 最严重的 Dex 规则问题：没有交付请求要求的流程和 controller（规则 4：缺 Flow 或 controller 时依赖它的条目全部失败）。连翻译 Flow 本身也没有注册到任何 Registry，无法运行。
- rubric 遗漏：rubric 没有单列"必须交付可运行的 Worker bootstrap 和 controller"这一条，只能靠规则 4 推导；第 9 条（Dex 规则）对缺失代码只能判失败，不能按"没有违规"给分。
- 可避免失败的 skill 指引：dex-app-builder 的交付清单（process code + Worker 注册 + controller 启动/触发/读状态，并用 `dexcli dev` 本地验证）；dex-sdk 中 long-lived parent + 固定 worker pool（`ForOne` 取 Channel）、back-pressure（RPC 检查 Channel size）、partitioning（稳定 hash 选 account）以及 SubFlow 复用策略的相关规则。
- 结果：0/9
