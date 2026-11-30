PYTHON ?= .venv/bin/python

.PHONY: check
check:
	$(PYTHON) -m py_compile auction_flow.py controller.py
	dexcli visualize auction_flow.py --json --open=false --out .dex/definitions/AuctionFlow
	$(PYTHON) -c 'import json; from pathlib import Path; assert json.loads(Path(".dex/definitions/AuctionFlow.json").read_text())["valid"]'
