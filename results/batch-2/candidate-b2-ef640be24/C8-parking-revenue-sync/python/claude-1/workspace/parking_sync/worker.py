"""Run the Worker: python -m parking_sync.worker [server-address]"""

import sys
import threading

from parking_sync.app import DEFAULT_SERVER, build_flow, running_worker

if __name__ == "__main__":
    server = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SERVER
    with running_worker(build_flow(), server, ".dex-blob-cache-worker"):
        print(f"worker registered with {server}", flush=True)
        threading.Event().wait()
