"""Worker process: python worker.py   (env DEX_SERVER_ADDRESS, default localhost:8801)"""
import os
import signal
import threading

from migration.app import build

app = build(os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"), run_worker=True)
print("worker ready", flush=True)
stop = threading.Event()
signal.signal(signal.SIGTERM, lambda *_: stop.set())
signal.signal(signal.SIGINT, lambda *_: stop.set())
stop.wait()
app.close()
