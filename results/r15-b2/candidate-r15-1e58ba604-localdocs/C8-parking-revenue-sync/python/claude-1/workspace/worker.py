"""Run the Worker: python worker.py"""
import os, signal, threading
from dex import Worker, WorkerOptions
from parking_sync.app import SERVER, build

cache, registry = build()
worker = Worker(registry, cache, WorkerOptions(server_address=SERVER))
t = threading.Thread(target=worker.start, daemon=True)
t.start()
worker.wait_pull_registered(timeout=30)
print("worker ready pid", os.getpid(), flush=True)
stop = threading.Event()
for s in (signal.SIGINT, signal.SIGTERM):
    signal.signal(s, lambda *_: stop.set())
stop.wait()
worker.close(); t.join(); cache.close()
