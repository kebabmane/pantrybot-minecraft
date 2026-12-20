"""Join briefly without receiving audio; show channels and stable user identities."""
import argparse
import json
import threading
import time

from bridge import configure_tls


def main():
    import pymumble_py3 as pymumble
    from pymumble_py3.constants import PYMUMBLE_CLBK_CONNECTED
    parser = argparse.ArgumentParser()
    parser.add_argument("host")
    parser.add_argument("--port", type=int, default=64738)
    args = parser.parse_args()
    configure_tls({"host": args.host})
    client = pymumble.Mumble(args.host, "PantryBot-Setup", port=args.port, client_type=1)
    ready = threading.Event()
    client.callbacks.set_callback(PYMUMBLE_CLBK_CONNECTED, ready.set)
    client.start()
    try:
        if not ready.wait(15):
            raise RuntimeError("Mumble connection failed")
        time.sleep(0.5)
        print(json.dumps({"channels": [{"id": c["channel_id"], "name": c["name"]} for c in client.channels.values()],
                          "users": [{"name": u.get("name"), "user_id": u.get("user_id"),
                                     "certificate": u.get("hash"), "channel": u.get("channel_id")}
                                    for u in client.users.values() if u.get("name") != "PantryBot-Setup"]}))
    finally:
        client.stop()
        client.join(timeout=3)


if __name__ == "__main__":
    main()
