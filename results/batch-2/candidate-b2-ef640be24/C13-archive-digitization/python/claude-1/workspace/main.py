import sys
import time
from datetime import timedelta

from archive.app import running_controller

if __name__ == "__main__":
    address = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"
    with running_controller(address) as controller:
        controller.start_digitization("demo", 3)
        time.sleep(2)
        print(controller.get_status("demo"))
        controller.stop_digitization("demo")
        print(controller.wait_until_finished("demo", timedelta(minutes=5)))
        print(controller.get_status("demo"))
