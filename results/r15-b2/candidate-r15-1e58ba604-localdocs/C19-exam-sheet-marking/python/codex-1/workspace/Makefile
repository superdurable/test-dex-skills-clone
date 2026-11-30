PYTHON ?= .venv/bin/python
DEXCLI ?= dexcli
FDG_DIR := .dex-local/fdg

.PHONY: check
check:
	$(PYTHON) -m compileall -q marking
	mkdir -p $(FDG_DIR)
	$(DEXCLI) visualize marking/session.py --language python --flow MarkingSession --json --out $(FDG_DIR)/session
	$(DEXCLI) visualize marking/grading.py --language python --flow SheetGrading --json --out $(FDG_DIR)/grading
	$(PYTHON) -c 'import json; from pathlib import Path; paths = map(Path, ("$(FDG_DIR)/session.json", "$(FDG_DIR)/grading.json")); assert all(json.loads(path.read_text())["valid"] for path in paths)'
