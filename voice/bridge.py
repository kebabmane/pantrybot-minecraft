"""Cloud speech adapter. No local speech models, audio files, or transcript logs."""
import audioop
import collections
import datetime
import http.client
import io
import itertools
import json
import logging
import math
import os
import queue
import re
import socket
import ssl
import threading
import time
import urllib.request
import uuid
import wave
from pathlib import Path

LOG = logging.getLogger("pantry.voice")
RATE = 48000
BYTES_PER_SECOND = RATE * 2
# Pinned PyMumble's loop thread ticks every 10 ms and sends a 20 ms packet per tick.
TARGET_SETTLE_SECONDS = 0.06
# A channel-mode reply is public only when it answers speech recently heard in the channel.
PUBLIC_REPLY_WINDOW_SECONDS = 300
# Replies wait in one queue behind earlier speech; give them time to reach the front.
REPLY_MAX_AGE_SECONDS = 90
# Audio kept queued ahead of PyMumble's sender so scheduling jitter cannot open gaps.
PLAYBACK_LEAD_SECONDS = 0.3
MAX_UTTERANCE_BYTES = BYTES_PER_SECOND * 15
FOLLOWUP_SECONDS = 15
# Mumble marks received audio 0 for normal talk, 1 for a channel shout, 2 for a direct whisper.
DIRECT_WHISPER = 2
DEFAULT_INPUT_SECONDS = 1200
DEFAULT_OUTPUT_CHARACTERS = 12000
# Up to three fillers ("um, so, hey") may precede the name; it must still lead the sentence.
WAKE = re.compile(r"^\s*[\"“]?(?:(?:um+|uh+|er+|erm|so|oh|well|and|right|yeah|hey|hi|hello|okay|ok)[\s,:.!-]+){0,3}"
                  r"pantry[\s-]*bot\b[\s,:.!?-]*", re.I)
# Settings applied on reload; changing a connection setting needs a service restart.
LIVE_SETTINGS = ("users", "enroll", "enroll_until", "reply_mode", "listen", "silence_rms", "speech_detection",
                 "transcription_model", "speech_model", "voice", "input_seconds_per_hour", "output_characters_per_hour")
RESTART_SETTINGS = ("host", "port", "username", "channel", "cert_file", "key_file", "ca_file")


Reply = collections.namedtuple("Reply", "player text at generation public", defaults=(None, False))


MAX_SPOKEN_CHARS = 500


class BudgetExhausted(RuntimeError):
    """A fixed speech allowance is used up; never carries user text."""


def failure(error):
    """Log-safe failure description: exception class and HTTP status, never message text."""
    code = getattr(error, "code", None)
    return type(error).__name__ + (f" status={code}" if isinstance(code, int) else "")


def command(text, followup=False):
    """Only addressed speech (or a short reply window) is an instruction.

    Returns None for speech that is not an instruction, and "" for the bare name,
    which opens a follow-up window for the request that comes after the pause.
    """
    text = " ".join(text.split()).strip()
    match = WAKE.match(text)
    if not match and not followup:
        return None
    text = text[match.end():] if match else text
    return text[:2000] if text or match else None


def enrollment_deadline(value):
    """Parse `enroll_until`: new certificate pins are accepted only before this time."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("enroll_until must be an ISO-8601 time")
    deadline = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if deadline.tzinfo is None:
        raise ValueError("enroll_until needs a time zone, for example 2026-11-08T00:00:00Z")
    return deadline.timestamp()


def validate_config(config):
    if not isinstance(config.get("host"), str) or not config["host"]:
        raise ValueError("Mumble host required")
    if not isinstance(config.get("channel"), list) or not all(isinstance(x, str) for x in config["channel"]):
        raise ValueError("Channel must be a path array; [] means root")
    people = config.get("users", {})
    if not isinstance(people, dict) or len(people) > 32:
        raise ValueError("Explicit registered Mumble user IDs required (maximum 32)")
    if any(not (str(k).isdigit() or re.fullmatch(r"cert:[a-f0-9]{40}", str(k)))
           or not isinstance(v, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,16}", v)
           for k, v in people.items()):
        raise ValueError("Map registered Mumble IDs or cert:SHA1 hashes to Minecraft names")
    if len(set(v.lower() for v in people.values())) != len(people):
        raise ValueError("Minecraft mappings must be unique")
    enroll = config.get("enroll", {})
    if not isinstance(enroll, dict) or len(enroll) > 16 or any(
            not re.fullmatch(r"[a-z0-9_-]{1,32}", alias)
            or not isinstance(player, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,16}", player)
            for alias, player in enroll.items()):
        raise ValueError("Enrollment requires explicit lowercase family aliases and Minecraft names")
    enrollment_deadline(config.get("enroll_until"))
    for name, maximum in (("input_seconds_per_hour", 3600), ("output_characters_per_hour", 60000)):
        value = config.get(name, DEFAULT_INPUT_SECONDS if name.startswith("input") else DEFAULT_OUTPUT_CHARACTERS)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not 1 <= value <= maximum:
            raise ValueError("Invalid speech budget")
    if not isinstance(config.get("silence_rms", 150), int) or not 20 <= config.get("silence_rms", 150) <= 2000:
        raise ValueError("Invalid audio silence threshold")
    if config.get("speech_detection", "webrtc") not in {"webrtc", "energy"}:
        raise ValueError("Invalid speech detector")
    if config.get("reply_mode", "whisper") not in {"whisper", "channel"}:
        raise ValueError("Reply mode must be whisper or channel")
    if config.get("listen", "channel") not in {"whisper", "channel"}:
        raise ValueError("Listen mode must be whisper or channel")
    return config


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=5)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class Agent:
    def __init__(self, path):
        self.path = path
        self.cursor = 0
        self.instance = ""

    def request(self, method, path, body=None):
        conn = UnixConnection(self.path)
        try:
            conn.request(method, path, None if body is None else json.dumps(body),
                         {"Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read(100_000)
            if response.status != 200:
                raise RuntimeError("agent_unavailable")
            return json.loads(data)
        finally:
            conn.close()

    def send(self, player, text):
        # Never retry an uncertain command with a fresh ID.
        return self.request("POST", "/message", {"id": str(uuid.uuid4()), "player": player, "text": text})

    def events(self, players=(), speaking=True):
        self.request("POST", "/presence", {"players": list(players), "speaking": speaking})
        result = self.request("GET", f"/events?after={self.cursor}&instance={self.instance}")
        self.instance, self.cursor = result["instance"], result["cursor"]
        return result["events"]


class Budget:
    """Rolling one-hour input/output bounds; failed calls still consume allowance."""
    def __init__(self, limit):
        self.limit = limit
        self.used = collections.deque()
        self.lock = threading.Lock()

    def _prune(self, now):
        while self.used and self.used[0][0] <= now - 3600:
            self.used.popleft()

    def take(self, amount, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            self._prune(now)
            if sum(x[1] for x in self.used) + amount > self.limit:
                return False
            self.used.append((now, amount))
            return True

    def usage(self, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            self._prune(now)
            return sum(x[1] for x in self.used)

    def available_at(self, amount, now=None):
        """Earliest monotonic time at which `amount` fits in the rolling hour."""
        now = time.monotonic() if now is None else now
        with self.lock:
            self._prune(now)
            excess = sum(x[1] for x in self.used) + amount - self.limit
            for at, used in self.used:
                if excess <= 0:
                    break
                excess -= used
                now = at + 3600
            return now


class CloudSpeech:
    def __init__(self, key_file, config):
        self.key_file = key_file
        self.config = config
        self.input_budget = Budget(config.get("input_seconds_per_hour", DEFAULT_INPUT_SECONDS))
        self.output_budget = Budget(config.get("output_characters_per_hour", DEFAULT_OUTPUT_CHARACTERS))
        # Fixed official destination. Redirects must never forward the API key.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        self.opener = urllib.request.build_opener(NoRedirect())

    def open(self, endpoint, body, content_type):
        key = Path(self.key_file).read_text().strip()
        if not key or "\n" in key or "\r" in key:
            raise ValueError("invalid_api_key_file")
        req = urllib.request.Request("https://api.openai.com/v1/audio/" + endpoint, body,
                                     {"Authorization": "Bearer " + key, "Content-Type": content_type})
        return self.opener.open(req, timeout=25)

    def request(self, endpoint, body, content_type, maximum):
        with self.open(endpoint, body, content_type) as response:
            result = response.read(maximum + 1)
        if len(result) > maximum:
            raise ValueError("speech_response_too_large")
        return result

    def transcribe(self, pcm):
        if not self.input_budget.take(len(pcm) / BYTES_PER_SECOND):
            raise BudgetExhausted("input")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(RATE)
            wav.writeframes(pcm)
        boundary = uuid.uuid4().hex
        fields = {"model": self.config.get("transcription_model", "gpt-transcribe"),
                  "prompt": "Minecraft family conversation. PantryBot, oak, cobblestone, Nether, bread."}
        body = b""
        for name, value in fields.items():
            body += (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode()
        body += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\n'
                 'Content-Type: audio/wav\r\n\r\n').encode() + buf.getvalue()
        body += f"\r\n--{boundary}--\r\n".encode()
        result = json.loads(self.request("transcriptions", body, "multipart/form-data; boundary=" + boundary, 16000))
        return result.get("text", "")

    def speak_stream(self, text):
        """Yield 48 kHz PCM as the Speech API streams it, so playback can start early.

        A generator: the budget is charged and the request sent on the first next(),
        and close() abandons the response.
        """
        text = text[:MAX_SPOKEN_CHARS]
        if not self.output_budget.take(len(text)):
            raise BudgetExhausted("output")
        body = json.dumps({"model": self.config.get("speech_model", "gpt-4o-mini-tts"),
                           "voice": self.config.get("voice", "cedar"), "input": text,
                           "instructions": "Speak warmly and clearly, with a relaxed Australian accent.",
                           "response_format": "pcm"}).encode()
        maximum, total, carry, state = 24_000 * 2 * 45, 0, b"", None
        with self.open("speech", body, "application/json") as response:
            while True:
                # A quarter second of 24 kHz audio per read; read() fills it across HTTP chunks.
                chunk = response.read(12_000)
                if not chunk:
                    break
                total += len(chunk)
                if total > maximum:
                    raise ValueError("speech_response_too_large")
                data, carry = carry + chunk, b""
                if len(data) % 2:
                    data, carry = data[:-1], data[-1:]
                # Speech API PCM is signed little-endian mono at 24 kHz; Mumble is 48 kHz.
                converted, state = audioop.ratecv(data, 2, 1, 24000, RATE, state)
                yield converted
        if carry:
            raise ValueError("invalid_pcm")

    def speak(self, text):
        return b"".join(self.speak_stream(text))


class SpeechDetector:
    """Small WebRTC signal processor; no speech-recognition model runs locally."""
    def __init__(self):
        self.states = collections.OrderedDict()

    def voiced(self, session, pcm):
        import webrtcvad
        if session not in self.states:
            self.states[session] = (webrtcvad.Vad(3), b"")
            if len(self.states) > 64:
                self.states.popitem(last=False)
        vad, tail = self.states[session]
        data = tail + pcm
        voiced = False
        size = BYTES_PER_SECOND // 100  # WebRTC accepts 10 ms, 48 kHz signed mono frames.
        offset = 0
        while offset + size <= len(data):
            voiced = vad.is_speech(data[offset:offset + size], RATE) or voiced
            offset += size
        self.states[session] = (vad, data[offset:])
        return voiced


class Utterances:
    def __init__(self, silence_rms=150):
        self.buffers = {}
        self.ready = []
        self.lock = threading.Lock()
        self.silence_rms = silence_rms
        self.preroll = collections.OrderedDict()

    def add(self, session, pcm, now, speech=None):
        voiced = bool(pcm) and audioop.rms(pcm, 2) >= self.silence_rms and speech is not False
        with self.lock:
            # Continuous-transmission clients send silence forever. It must not
            # create utterances, postpone their end, or interrupt bot playback.
            if not voiced and session not in self.buffers:
                self.preroll[session] = (self.preroll.get(session, b"") + pcm)[-BYTES_PER_SECOND // 5:]
                if len(self.preroll) > 64:
                    self.preroll.popitem(last=False)
                return False
            if session not in self.buffers:
                self.buffers[session] = {"pcm": bytearray(self.preroll.pop(session, b"")), "last": now, "started": now,
                                         "voiced_bytes": 0, "pause": 0, "voiced_at_pause": 0}
            state = self.buffers[session]
            state["pcm"].extend(pcm)
            if voiced:
                state["last"] = now
                state["voiced_bytes"] += len(pcm)
            elif state["voiced_bytes"]:
                # The most recent gap between words: where an over-long utterance is split.
                state["pause"], state["voiced_at_pause"] = len(state["pcm"]), state["voiced_bytes"]
            while len(state["pcm"]) > MAX_UTTERANCE_BYTES:
                self.split(session, state, now)
        return voiced

    def split(self, session, state, now):
        """Submit the first part of a long utterance, ending at a short pause when there is one."""
        if BYTES_PER_SECOND <= state["pause"] <= MAX_UTTERANCE_BYTES:
            cut, voiced = state["pause"], state["voiced_at_pause"]
        else:
            cut, voiced = MAX_UTTERANCE_BYTES, state["voiced_bytes"]
        self.submit(session, bytes(state["pcm"][:cut]), voiced, now, state["started"])
        del state["pcm"][:cut]
        state.update(started=now, voiced_bytes=state["voiced_bytes"] - voiced, pause=0, voiced_at_pause=0)

    def submit(self, session, pcm, voiced, now, started):
        if voiced >= BYTES_PER_SECOND * 0.12 and len(pcm) >= BYTES_PER_SECOND * 0.2:
            self.ready.append((session, pcm, now, started))

    def flush(self, now):
        with self.lock:
            for session, state in list(self.buffers.items()):
                if now - state["last"] < 0.65:
                    continue
                del self.buffers[session]
                self.submit(session, bytes(state["pcm"]), state["voiced_bytes"], now, state["started"])
            ready, self.ready = self.ready, []
        return ready


class Bridge:
    def __init__(self, config, mumble, speech, agent):
        self.config, self.mumble, self.speech, self.agent = config, mumble, speech, agent
        self.utterances = Utterances(config.get("silence_rms", 150))
        self.detector = SpeechDetector() if config.get("speech_detection", "webrtc") == "webrtc" else None
        self.incoming, self.outgoing = queue.Queue(4), queue.Queue(8)
        self.followups = {}
        self.followup_opened = {}
        self.channel_reply_ended = 0
        self.muted_until = 0
        self.generation = 0
        self.reply_generation = collections.Counter()
        self.last_heard_by_player = {}
        self.voice_request_at = {}
        self.cancelled_at = {}
        self.exhausted = set()
        self.playing_to = None
        self.stopping = threading.Event()
        self.channel_id = None
        self.agent_ok_at = time.monotonic()
        self.disconnected_at = time.monotonic()
        self.mapping_version = None
        self.enrolled = {}
        self.enrollment_refused = set()
        self.metrics = collections.Counter()
        self.last_request_at = None
        identity_file = config.get("_identity_file")
        if identity_file and Path(identity_file).exists():
            enrolled = json.loads(Path(identity_file).read_text())
            if not isinstance(enrolled, dict) or len(enrolled) > 16 or any(
                    not isinstance(entry, dict) or not re.fullmatch(r"[a-f0-9]{40}", entry.get("certificate", ""))
                    or not re.fullmatch(r"[A-Za-z0-9_]{1,16}", entry.get("player", ""))
                    for entry in enrolled.values()):
                raise ValueError("Invalid pinned family identities")
            self.enrolled = enrolled

    def identity(self, session):
        user = self.mumble.users.get(session)
        if not user or self.channel_id is None or user.get("channel_id") != self.channel_id:
            return None
        certificate = str(user.get("hash", "")).lower()
        explicit = (self.config["users"].get(str(user.get("user_id")))
                    or self.config["users"].get("cert:" + certificate))
        return explicit or next((entry["player"] for alias, entry in self.enrolled.items()
                                 if entry["certificate"] == certificate
                                 and self.config.get("enroll", {}).get(alias) == entry["player"]), None)

    def enroll_clients(self):
        filename = self.config.get("_identity_file")
        if not filename or self.channel_id is None:
            return
        approved = self.config.get("enroll", {})
        # Nicknames are unauthenticated, so first-connection pins are only accepted inside
        # an operator-opened window. Existing pins keep working after it closes.
        deadline = enrollment_deadline(self.config.get("enroll_until"))
        open_now = deadline is not None and time.time() < deadline
        for user in list(self.mumble.users.values()):
            alias = str(user.get("name", "")).lower()
            certificate = str(user.get("hash", "")).lower()
            if (alias not in approved or alias in self.enrolled
                    or user.get("channel_id") != self.channel_id
                    or not re.fullmatch(r"[a-f0-9]{40}", certificate)
                    or any(e["certificate"] == certificate for e in self.enrolled.values())):
                continue
            if not open_now:
                if alias not in self.enrollment_refused:
                    self.enrollment_refused.add(alias)
                    LOG.warning("voice_enrollment_closed alias=%s", alias)
                continue
            updated = {**self.enrolled, alias: {"certificate": certificate, "player": approved[alias]}}
            target = Path(filename)
            temp = target.with_suffix(".tmp")
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as output:
                json.dump(updated, output)
            temp.replace(target)
            self.enrolled = updated
            LOG.info("voice_family_enrolled alias=%s", alias)

    def session_for(self, player):
        return next((s for s in list(self.mumble.users) if self.identity(s) == player), None)

    def speech_generation(self, player):
        return self.generation, self.reply_generation[player]

    def say(self, player, text, now=None, public=False):
        """Queue a reply bound to the current cancel generation: a later stop drops it."""
        now = time.monotonic() if now is None else now
        self.enqueue(self.outgoing, Reply(player, text, now, self.speech_generation(player), public))

    def muted(self, now=None):
        return (time.monotonic() if now is None else now) < self.muted_until

    def speaking(self, now):
        budget = getattr(self.speech, "output_budget", None)
        # Claim speech only when a full-length reply still fits: speak() charges the whole text up front.
        return not self.muted(now) and (budget is None or budget.limit - budget.usage(now) >= min(MAX_SPOKEN_CHARS, budget.limit))

    def budget_exhausted(self, kind, now):
        self.metrics[kind + "_budget_rejections"] += 1
        if kind in self.exhausted:
            return
        self.exhausted.add(kind)
        budget = getattr(self.speech, kind + "_budget", None)
        wait = budget.available_at(1, now) - now if budget else 0
        LOG.warning("voice_%s_budget_exhausted recovers_in=%ds", kind, max(0, round(wait)))

    def cancel_speech(self, player=None):
        self.cancelled_at[player] = time.time()
        if player is None:
            self.generation += 1
        else:
            self.reply_generation[player] += 1
            if self.playing_to != player:
                return
        output = getattr(self.mumble, "sound_output", None)
        if output:
            output.clear_buffer()

    def audio(self, user, sound):
        session = user.get("session")
        player = self.identity(session)
        if session == self.mumble.users.myself.get("session") or not player:
            return
        # Whisper listening hears only audio sent straight to PantryBot; channel talk
        # never reaches cloud transcription or uses the input budget.
        if self.listening_to_whispers() and getattr(sound, "target", 0) != DIRECT_WHISPER:
            return
        self.metrics["audio_packets"] += 1
        now = time.monotonic()
        speech = self.detector.voiced((session, player), sound.pcm) if self.detector else None
        if self.utterances.add((session, player), sound.pcm, now, speech):
            self.metrics["voiced_packets"] += 1
            self.last_heard_by_player[player] = now
            # Continuous microphones and echo must not cancel a reply. A newly
            # transcribed, addressed request can interrupt it through the same
            # command path as stop/mute.

    def listening_to_whispers(self):
        return self.config.get("listen", "channel") == "whisper"

    def connected(self):
        self.channel_id = None
        self.followups.clear()
        self.cancel_speech()
        channel = self.mumble.channels.find_by_tree(self.config["channel"])
        self.channel_id = channel["channel_id"]
        channel.move_in()
        self.mumble.users.myself.comment("PantryBot AI voice. Allowed family speech is sent to OpenAI for transcription. "
                                         "Say PantryBot to address me; PantryBot be quiet silences speech.")
        LOG.info("mumble_connected")

    def reload_mappings(self):
        filename = self.config.get("_config_file")
        if not filename:
            return
        stat = Path(filename).stat()
        version = (stat.st_ino, stat.st_mtime_ns, stat.st_size)
        if version == self.mapping_version:
            return
        updated = validate_config(json.loads(Path(filename).read_text()))
        self.mapping_version = version
        # Everything except the connection itself applies live; say which edits are waiting.
        pending = [name for name in RESTART_SETTINGS if updated.get(name) != self.config.get(name)]
        if pending:
            LOG.warning("voice_config_restart_required settings=%s", ",".join(pending))
        for name in LIVE_SETTINGS:
            if name in updated:
                self.config[name] = updated[name]
            else:
                self.config.pop(name, None)
        self.config.setdefault("users", {})
        self.utterances.silence_rms = self.config.get("silence_rms", 150)
        webrtc = self.config.get("speech_detection", "webrtc") == "webrtc"
        if webrtc != (self.detector is not None):
            self.detector = SpeechDetector() if webrtc else None
        for kind, default in (("input_seconds_per_hour", DEFAULT_INPUT_SECONDS),
                              ("output_characters_per_hour", DEFAULT_OUTPUT_CHARACTERS)):
            budget = getattr(self.speech, kind.split("_")[0] + "_budget", None)
            if budget is not None:
                budget.limit = self.config.get(kind, default)
        self.enrollment_refused.clear()
        self.followups.clear()
        self.cancel_speech()
        LOG.info("voice_identities_loaded count=%d", len(self.config["users"]))

    def speech_status(self, now):
        def wall(at):
            return round(time.time() + at - now, 1)
        status = {"muted": self.muted(now), "muted_until": wall(self.muted_until) if self.muted(now) else None,
                  "speaking": self.speaking(now)}
        for kind, unit in (("input", "seconds"), ("output", "characters")):
            budget = getattr(self.speech, kind + "_budget", None)
            if budget is None:
                continue
            used = budget.usage(now)
            available = budget.available_at(1, now)
            status[kind + "_budget"] = {unit + "_used": round(used, 1), unit + "_limit": budget.limit,
                                        unit + "_remaining": round(max(0, budget.limit - used), 1),
                                        "exhausted_until": wall(available) if available > now else None}
        status["deaf_until"] = status.get("input_budget", {}).get("exhausted_until")
        return status

    def health(self, now):
        connected = self.channel_id is not None
        if connected:
            self.disconnected_at = now
        if now - self.disconnected_at > 120 or now - self.agent_ok_at > 120:
            raise RuntimeError("voice_connection_watchdog")
        filename = self.config.get("_health_file")
        if filename:
            target = Path(filename)
            temp = target.with_suffix(".tmp")
            temp.write_text(json.dumps({"at": time.time(), "mumble": connected,
                                        "agent": now - self.agent_ok_at < 15,
                                        "mapped_users": len(self.config["users"]) + len(self.enrolled),
                                        "activity": dict(self.metrics),
                                        "reply_mode": self.config.get("reply_mode", "whisper"),
                                        "speech": self.speech_status(now)}))
            temp.replace(target)

        # Dedicated public health projection: never include identities, text or raw counters.
        public = self.config.get("_observability_file")
        if public:
            status = self.speech_status(now)
            target = Path(public)
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                temp = target.with_suffix(".tmp")
                temp.write_text(json.dumps(dict(at=time.time(), mumble=connected,
                    agent=now-self.agent_ok_at<15, muted=status["muted"], speaking=self.playing_to is not None,
                    deaf=status.get("deaf_until") is not None,
                    listen=self.config.get("listen", "channel"), replyMode=self.config.get("reply_mode", "whisper"),
                    lastRequestAt=self.last_request_at)))
                temp.replace(target)
            except OSError:
                LOG.warning("observability_status_unavailable")

    def disconnected(self):
        self.channel_id = None
        self.followups.clear()
        self.cancel_speech()
        with self.utterances.lock:
            self.utterances.buffers.clear()
            self.utterances.preroll.clear()
            self.utterances.ready.clear()
        if self.detector:
            self.detector.states.clear()
        LOG.warning("mumble_disconnected")

    def enqueue(self, target, item):
        """Add the newest item, dropping the oldest when full: a stop said during
        a burst of chatter must not be the item that is lost."""
        while True:
            try:
                target.put_nowait(item)
                return
            except queue.Full:
                try:
                    target.get_nowait()
                except queue.Empty:
                    continue
                self.metrics["queue_dropped"] += 1
                LOG.warning("voice_queue_full dropped=oldest")

    def transcribe_one(self, item):
        (session, player), pcm, at, *timing = item
        if self.identity(session) != player or time.monotonic() - at > 15:
            return
        self.metrics["utterances"] += 1
        try:
            text = self.speech.transcribe(pcm)
        except BudgetExhausted:
            # Wake-word detection needs transcription, so this is deafness, not silence.
            self.budget_exhausted("input", time.monotonic())
            return
        self.exhausted.discard("input")
        self.metrics["transcriptions"] += 1
        # Recheck identity after network wait: sessions can disappear or change channel.
        if self.identity(session) != player or time.monotonic() - at > 30:
            return
        started = timing[0] if timing else at
        # Audio whispered straight to PantryBot is addressed to it without the name.
        followup = self.listening_to_whispers() or (
            self.followups.get(player, 0) > time.monotonic()
            and started >= self.followup_opened.get(player, 0)
            and started >= self.channel_reply_ended)
        addressed = command(text, followup)
        if addressed is None:
            return
        if not addressed:
            # Just the name, then a pause: the request follows in the next utterance.
            self.metrics["wake_only"] += 1
            self.followup_opened[player] = at
            self.followups[player] = time.monotonic() + FOLLOWUP_SECONDS
            return
        self.metrics["addressed"] += 1
        self.last_request_at = time.time()
        self.followups.pop(player, None)
        self.voice_request_at[player] = time.monotonic()
        normalized = addressed.lower().strip(" .!?,")
        if normalized in {"be quiet", "quiet", "stop talking", "mute"}:
            self.cancel_speech()
            self.muted_until = time.monotonic() + 900
            return
        self.cancel_speech(player)
        if normalized in {"you can talk", "unmute", "speak again"}:
            self.muted_until = 0
            self.say(player, "Voice is back on.", public=True)
            return
        try:
            result = self.agent.send(player, addressed)
            self.metrics["commands_delivered"] += 1
            # The resident alone decides what is a stop, so the bridge cannot disagree with it.
            if isinstance(result, dict) and result.get("stopped") is True:
                self.cancel_speech()
                self.say(player, "Stopping now.", public=True)
        except Exception as error:
            # No optimistic acknowledgement of work we could not deliver.
            LOG.warning("command_delivery_failed error=%s", failure(error))
            self.say(player, "I could not deliver that request. Please use Minecraft chat.", public=True)

    def select_target(self, output, session):
        """Point outgoing audio at one listener (or the channel) before any of its packets exist.

        Pinned PyMumble tunnels audio over the TLS control socket from its loop thread,
        which also writes VoiceTarget messages; set_whisper/remove_whisper block until
        that thread has written the update, so the server sees it before later audio.
        A packet already taken from the buffer is stamped with the target id when it is
        sent, so let it leave under the previous target before switching, then allow a
        few loop ticks before queueing the first packet for the new audience.
        """
        output.clear_buffer()
        if self.stopping.wait(TARGET_SETTLE_SECONDS):
            return False
        if session is None:
            output.remove_whisper()
        else:
            output.set_whisper(session)
        return not self.stopping.wait(TARGET_SETTLE_SECONDS)

    def speak_one(self, item):
        reply = Reply(*item)
        player, text, at = reply.player, reply.text, reply.at
        generation = self.speech_generation(player) if reply.generation is None else reply.generation
        def current():
            return generation == self.speech_generation(player)
        def stale():
            if time.monotonic() - at <= REPLY_MAX_AGE_SECONDS:
                return False
            self.metrics["replies_expired"] += 1
            LOG.warning("voice_reply_expired")
            return True
        if not current():
            self.metrics["replies_cancelled"] += 1
            return
        if self.muted() or stale() or self.session_for(player) is None:
            return
        stream = self.speech.speak_stream(text)
        try:
            try:
                first = next(stream, b"")
            except BudgetExhausted:
                self.budget_exhausted("output", time.monotonic())
                return
            self.exhausted.discard("output")
            # Wait for a gap, but drop announcements that become stale.
            gap_deadline = time.monotonic() + 1.0
            while time.monotonic() - self.last_heard_by_player.get(player, 0) < 0.8:
                if time.monotonic() >= gap_deadline:
                    break
                if self.stopping.wait(0.05) or stale():
                    return
            session = self.session_for(player)
            if session is None or not current() or self.muted():
                return
            self.play(reply, player, session, first, stream, current)
        finally:
            stream.close()

    def play(self, reply, player, session, first, stream, current):
        # Group mode is for conversation held in the channel. Anything else, such as
        # a reply to an in-game whisper, stays a private whisper to its recipient.
        channel_reply = (self.config.get("reply_mode", "whisper") == "channel" and reply.public
                         and time.monotonic() - self.voice_request_at.get(player, -math.inf)
                         <= PUBLIC_REPLY_WINDOW_SECONDS)
        def in_channel():
            return self.mumble.users.myself.get("channel_id") == self.channel_id
        if channel_reply and not in_channel():
            return
        def interrupted():
            return (not current() or self.stopping.is_set() or self.identity(session) != player
                    or (channel_reply and not in_channel()))
        output = self.mumble.sound_output
        self.playing_to = player
        try:
            if not self.select_target(output, None if channel_reply else session):
                return
            self.metrics["playback_started"] += 1
            # Streamed audio is queued a little ahead of the sender. clear_buffer drops
            # all of it at once, so the lead does not delay cancellation.
            for pcm in itertools.chain([first], stream):
                while output.get_buffer_size() > PLAYBACK_LEAD_SECONDS:
                    if interrupted():
                        break
                    if self.stopping.wait(0.01):
                        return
                if interrupted():
                    self.metrics["playback_cancelled"] += 1
                    output.clear_buffer()
                    return
                if pcm:
                    output.add_sound(pcm)
            deadline = time.monotonic() + 2
            while output.get_buffer_size() and time.monotonic() < deadline:
                if self.stopping.wait(0.02) or not current():
                    self.metrics["playback_cancelled"] += 1
                    output.clear_buffer()
                    return
            self.followup_opened[player] = time.monotonic()
            if channel_reply:
                self.channel_reply_ended = self.followup_opened[player]
            self.followups[player] = self.followup_opened[player] + FOLLOWUP_SECONDS
            self.metrics["playback_completed"] += 1
        finally:
            self.playing_to = None
            output.clear_buffer()
            # Every reply explicitly selects its target before queuing audio.

    def queue_events(self, events, now):
        for event in events:
            # Agent replies written before a stop are as stale as queued ones.
            written = event["at"] / 1000
            if (time.time() - written <= 30 and written >= self.cancelled_at.get(None, 0)
                    and written >= self.cancelled_at.get(event["to"], 0)):
                self.say(event["to"], event["text"], now, event.get("replyToVoice") is True)

    def worker(self, source, action):
        while not self.stopping.is_set():
            try:
                item = source.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                action(item)
            except Exception as error:
                self.metrics["speech_errors"] += 1
                LOG.warning("speech_operation_failed error=%s", failure(error))

    def run(self):
        for source, action in ((self.incoming, self.transcribe_one), (self.outgoing, self.speak_one)):
            threading.Thread(target=self.worker, args=(source, action), daemon=True).start()
        self.mumble.start()
        next_poll = 0
        try:
            while not self.stopping.wait(0.1):
                if not self.mumble.is_alive():
                    raise RuntimeError("mumble_client_stopped")
                now = time.monotonic()
                for item in self.utterances.flush(now):
                    self.enqueue(self.incoming, item)
                if now < next_poll:
                    continue
                next_poll = now + 0.5
                self.health(now)
                try:
                    self.reload_mappings()
                    self.enroll_clients()
                except (OSError, ValueError, TypeError) as error:
                    LOG.warning("voice_mapping_reload_failed error=%s", failure(error))
                try:
                    players = {self.identity(s) for s in list(self.mumble.users)} if self.channel_id is not None else set()
                    self.queue_events(self.agent.events(players - {None}, self.speaking(now)), now)
                    self.agent_ok_at = now
                except Exception as error:
                    next_poll = now + 5
                    LOG.warning("agent_unavailable error=%s", failure(error))
        finally:
            self.stopping.set()
            self.cancel_speech()
            self.mumble.stop()


def configure_tls(config):
    import pymumble_py3.mumble as protocol
    # PyMumble defaults to CERT_NONE. Replace only its TLS wrapper to require a
    # trusted CA and hostname; self-hosted servers can mount their CA certificate.
    def verified_socket(sock, keyfile=None, certfile=None, **kwargs):
        context = ssl.create_default_context(cafile=config.get("ca_file"))
        if certfile:
            context.load_cert_chain(certfile, keyfile)
        return context.wrap_socket(sock, server_hostname=config["host"])
    protocol._wrap_socket = verified_socket


def main():
    import signal
    import pymumble_py3 as pymumble
    from pymumble_py3.constants import PYMUMBLE_CLBK_CONNECTED, PYMUMBLE_CLBK_DISCONNECTED, PYMUMBLE_CLBK_SOUNDRECEIVED
    config = validate_config(json.loads(Path(os.environ.get("PANTRY_VOICE_CONFIG", "/config/voice.json")).read_text()))
    config["_config_file"] = os.environ.get("PANTRY_VOICE_CONFIG", "/config/voice.json")
    config["_health_file"] = "/tmp/health.json"
    config["_observability_file"] = "/voice-status/health.json"
    config["_identity_file"] = os.environ.get("PANTRY_VOICE_IDENTITIES")
    configure_tls(config)
    password_file = os.environ.get("MUMBLE_PASSWORD_FILE")
    mumble = pymumble.Mumble(config["host"], config.get("username", "PantryBot"),
                            port=config.get("port", 64738), reconnect=True, client_type=1,
                            password=Path(password_file).read_text().strip() if password_file else "",
                            certfile=config.get("cert_file"), keyfile=config.get("key_file"))
    mumble.set_application_string("PantryBot cloud voice")
    mumble.set_receive_sound(True)
    bridge = Bridge(config, mumble,
                    CloudSpeech(os.environ.get("OPENAI_API_KEY_FILE", "/run/voice-secrets/openai-key"), config),
                    Agent(os.environ.get("PANTRY_VOICE_SOCKET", "/voice/agent.sock")))
    mumble.callbacks.set_callback(PYMUMBLE_CLBK_CONNECTED, bridge.connected)
    mumble.callbacks.set_callback(PYMUMBLE_CLBK_DISCONNECTED, bridge.disconnected)
    mumble.callbacks.set_callback(PYMUMBLE_CLBK_SOUNDRECEIVED, bridge.audio)
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: bridge.stopping.set())
    bridge.run()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        main()
    except Exception as error:
        LOG.error("voice_startup_failed error=%s", failure(error))
        raise SystemExit(1)
