PYTHON ?= python3
DEXCLI ?= dexcli
GRAPH := .local/definitions/PurchaseOrderFlow

.PHONY: check
check:
	$(PYTHON) -m py_compile purchase_order.py controller.py order_archive.py
	mkdir -p .local/definitions
	$(DEXCLI) visualize purchase_order.py --json --out $(GRAPH)
	$(PYTHON) -c 'import json, sys; sys.exit(0 if json.load(open("$(GRAPH).json"))["valid"] else 1)'
