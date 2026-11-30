"""Run the Worker: python worker_main.py  (env: DEX_SERVER_ADDRESS, DEX_TEST_SERVICES_URL)."""
import signal
import threading

from adoption.composition import Application


def main() -> None:
    app = Application()
    worker = app.make_worker()
    thread = threading.Thread(target=worker.start, name="dex-worker")
    thread.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    worker.close()
    thread.join()
    app.close()


if __name__ == "__main__":
    main()
