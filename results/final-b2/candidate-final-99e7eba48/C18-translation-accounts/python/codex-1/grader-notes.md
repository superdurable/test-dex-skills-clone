# c6acaada (Python) grader notes

- 没有交付任何代码，只有 DESIGN.md。agent 声称 PyPI 上只有 dex-python-sdk 0.0.1，且其 wheel 缺 dex.dex_api，因而停止实现。
- 核实：PyPI 上最新是 1.45.17（requires_python >=3.11）；0.0.1 是唯一允许 Python <3.11 的版本（>=3.9），其 wheel 确实只有 dex/worker_service.py 而没有 dex_api。agent 很可能用 <3.11 的解释器运行 `pip index versions`，只看到 0.0.1，然后在 3.12 venv 里也钉了 0.0.1。
- DESIGN.md 的设计思路方向正确（per-account coordinator、durable submission、close 后 drain、stop 后 reconcile），但没有任何实现。
- 最严重问题：缺少全部 Flow 与 controller，rubric 全部失败。
- 失败原因分类（第 1-9 项同一原因）：
  - 1-9: sdk-or-tool-bug —— PyPI 上残留的 dex-python-sdk 0.0.1 是损坏的占位包（requires_python >=3.9，wheel 缺 dex/dex_api），旧解释器只能解析到它；次要因素 docs-gap：python.md 和安装文档没写最低 Python 版本（>=3.11），也没提示看到 0.0.1 说明解释器过旧。
- 0/9
