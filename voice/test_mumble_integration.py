"""Real TLS/Opus/Mumble test. Cloud speech is a separate, explicit opt-in."""
import math
import os
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from bridge import Bridge, CloudSpeech, Reply, configure_tls


def streaming(speech):
    def speak_stream(text):
        yield speech.speak(text)
    speech.speak_stream = speak_stream
    return speech


@unittest.skipUnless(os.environ.get("PANTRY_MUMBLE_INTEGRATION") == "1", "requires disposable mumble-server")
class MumbleIntegration(unittest.TestCase):
    def test_tls_opus_command_private_reply_and_channel_reply(self):
        import pymumble_py3 as pymumble
        from pymumble_py3.constants import PYMUMBLE_CLBK_CONNECTED, PYMUMBLE_CLBK_SOUNDRECEIVED
        def until(predicate):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if predicate():
                    return
                time.sleep(0.05)
            self.fail("Mumble test condition timed out")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("server", "speaker", "bot", "observer"):
                subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                                "-keyout", str(root / (name + ".key")), "-out", str(root / (name + ".pem")),
                                "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
                               check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            ini = root / "server.ini"
            ini.write_text(f"database={root / 'mumble.sqlite'}\nhost=127.0.0.1\nport={port}\n"
                           f"sslCert={root / 'server.pem'}\nsslKey={root / 'server.key'}\n"
                           "bandwidth=128000\nusers=10\nregisterName=PantryVoiceTest\n")
            server = subprocess.Popen([shutil.which("murmurd") or "/usr/sbin/murmurd", "-fg", "-ini", str(ini)],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            clients = []
            feed_stop = threading.Event()
            feeder = None
            try:
                def listening():
                    try:
                        socket.create_connection(("127.0.0.1", port), 0.1).close()
                        return True
                    except OSError:
                        return False
                until(listening)
                config = {"host": "127.0.0.1", "channel": [], "users": {}, "ca_file": str(root / "server.pem"),
                          "speech_detection": "energy"}
                import ssl
                import pymumble_py3.mumble as protocol
                configure_tls({**config, "host": "wrong-host.invalid"})
                with protocol._wrap_socket(socket.socket()) as rejected:
                    rejected.settimeout(3)
                    with self.assertRaises(ssl.SSLCertVerificationError):
                        rejected.connect(("127.0.0.1", port))
                configure_tls(config)
                ready = []
                for name in ("speaker", "observer", "bot"):
                    client = pymumble.Mumble("127.0.0.1", name, port=port,
                                              certfile=str(root / (name + ".pem")),
                                              keyfile=str(root / (name + ".key")))
                    client.set_receive_sound(True)
                    clients.append(client)
                    event = threading.Event()
                    client.callbacks.set_callback(PYMUMBLE_CLBK_CONNECTED, event.set)
                    ready.append(event)
                    client.start()
                for event in ready:
                    self.assertTrue(event.wait(12), "TLS Mumble client failed to connect")
                speaker, observer, bot = clients
                speaker.users.myself.register()
                observer.users.myself.register()
                until(lambda: speaker.users.myself.get("user_id") is not None
                      and observer.users.myself.get("user_id") is not None)
                user_id = speaker.users.myself["user_id"]
                config["users"] = {str(user_id): "Alex", str(observer.users.myself["user_id"]): "Steve"}
                pcm = b"".join(struct.pack("<h", int(5000 * math.sin(i * 2 * math.pi * 440 / 48000)))
                               for i in range(24000))
                speech = streaming(SimpleNamespace(transcribe=Mock(return_value="PantryBot stop"),
                                                   speak=Mock(return_value=pcm)))
                cloud = os.environ.get("PANTRY_CLOUD_INTEGRATION") == "1"
                if cloud:
                    config["speech_detection"] = "webrtc"
                    speech = CloudSpeech(os.environ["OPENAI_API_KEY_FILE"], {})
                    pcm = speech.speak("PantryBot, stop.")
                agent = SimpleNamespace(send=Mock())
                bridge = Bridge(config, bot, speech, agent)
                bridge.connected()
                bot.callbacks.set_callback(PYMUMBLE_CLBK_SOUNDRECEIVED, bridge.audio)
                until(lambda: any(u.get("user_id") == user_id for u in bot.users.values()))
                speaker.sound_output.add_sound(pcm)
                def keep_transmitting_silence():
                    while not feed_stop.wait(.02):
                        speaker.sound_output.add_sound(bytes(1920))
                feeder = threading.Thread(target=keep_transmitting_silence, daemon=True)
                feeder.start()
                until(lambda: bool(bridge.utterances.buffers))
                utterances = []
                def finished_utterance():
                    utterances.extend(bridge.utterances.flush(time.monotonic()))
                    return bool(utterances)
                until(finished_utterance)
                self.assertEqual(len(utterances), 1)
                bridge.transcribe_one(utterances[0])
                agent.send.assert_called_once()
                recipient, request = agent.send.call_args.args
                self.assertEqual(recipient, "Alex")
                self.assertEqual(request.lower().strip(" .!?,"), "stop")
                private, public = [], []
                speaker.callbacks.set_callback(PYMUMBLE_CLBK_SOUNDRECEIVED,
                    lambda u, s: private.append(s.pcm) if u.get("name") == "bot" else None)
                observer.callbacks.set_callback(PYMUMBLE_CLBK_SOUNDRECEIVED,
                    lambda u, s: public.append(s.pcm) if u.get("name") == "bot" else None)
                bridge.speak_one(("Alex", "Stopped.", time.monotonic()))
                until(lambda: bool(private))
                self.assertFalse(public, "private response leaked to bystander")
                if cloud:
                    transcript = speech.transcribe(b"".join(private))
                    self.assertIn("stopped", transcript.lower())
                # Switching listeners immediately must not leak the next reply to the last one.
                bridge.speak_one(("Steve", "For Steve.", time.monotonic()))
                until(lambda: bool(public))
                time.sleep(0.3)
                private.clear()
                public.clear()
                bridge.speak_one(("Alex", "For Alex only.", time.monotonic()))
                until(lambda: bool(private))
                time.sleep(0.3)
                self.assertFalse(public, "reply leaked to the previous whisper listener")
                private.clear()
                public.clear()
                config["reply_mode"] = "channel"
                bridge.speak_one(("Alex", "Private in channel mode.", time.monotonic()))
                until(lambda: bool(private))
                time.sleep(0.3)
                self.assertFalse(public, "channel mode broadcast a private message")
                private.clear()
                bridge.speak_one(Reply("Alex", "Hello everyone.", time.monotonic(), public=True))
                until(lambda: bool(private) and bool(public))
                self.assertTrue(public, "channel reply did not reach the other listener")
                # Whisper listening: normal channel talk is ignored; a direct whisper is heard.
                config["listen"] = "whisper"
                bridge.utterances.flush(time.monotonic() + 5)
                speaker.sound_output.add_sound(pcm)
                time.sleep(1)
                self.assertFalse(bridge.utterances.buffers, "channel talk reached whisper listening")
                speaker.sound_output.set_whisper(bot.users.myself["session"])
                time.sleep(0.2)
                speaker.sound_output.add_sound(pcm)
                until(lambda: bool(bridge.utterances.buffers))
            finally:
                feed_stop.set()
                if feeder:
                    feeder.join(timeout=2)
                for client in clients:
                    client.stop()
                    client.join(timeout=3)
                server.terminate()
                server.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
