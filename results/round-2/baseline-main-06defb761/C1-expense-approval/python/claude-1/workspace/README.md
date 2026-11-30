# Expense claims on Dex (Python, dex-python-sdk 1.45.17)

- `expense_claim_flow.py` – the process: one Flow per claim, `submit_decision` RPC.
- `services.py` – fixed-result payroll stand-in.
- `controller.py` – submit, manager/finance-director decisions, state reads; `main()` is a demo.

    python -m venv .venv && .venv/bin/pip install -r requirements.txt
    dexcli dev            # separate terminal
    .venv/bin/python controller.py
