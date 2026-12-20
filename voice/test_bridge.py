import io
import json
import logging
import struct
import tempfile
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bridge import (Agent, Bridge, Budget, BudgetExhausted, BYTES_PER_SECOND, CloudSpeech, DIRECT_WHISPER,
                    MAX_UTTERANCE_BYTES, REPLY_MAX_AGE_SECONDS, Reply, SpeechDetector, TARGET_SETTLE_SECONDS,
                    Utterances, command, validate_config)

OPEN_ENROLLMENT = "2999-01-01T00:00:00Z"


def streaming(speech):
    """Give a fake speech service the streaming interface the bridge plays from."""
    def speak_stream(text):
        yield speech.speak(text)
    speech.speak_stream = speak_stream
    return speech


class FakeUsers(dict):
    myself = {"session": 99, "channel_id": 10}


def fixture():
    config = {"host": "localhost", "channel": ["Minecraft"], "users": {"7": "Alex"}, "speech_detection": "energy"}
    output = SimpleNamespace(clear_buffer=Mock(), set_whisper=Mock(), remove_whisper=Mock(),
                             add_sound=Mock(), get_buffer_size=lambda: 0)
    mumble = SimpleNamespace(users=FakeUsers({1: {"session": 1, "user_id": 7, "channel_id": 10},
                                               2: {"session": 2, "name": "Alex", "channel_id": 10}}),
                             sound_output=output)
    speech = streaming(SimpleNamespace(transcribe=Mock(return_value="Pantry bot stop"),
                                       speak=Mock(return_value=b"\0\0" * 480)))
    agent = SimpleNamespace(send=Mock())
    bridge = Bridge(config, mumble, speech, agent)
    bridge.channel_id = 10
    return bridge


def recording_output(calls):
    """Sound output that records the order and time of target changes and audio."""
    buffered = []
    def record(name, effect=None):
        def call(*args):
            calls.append((name, args, time.monotonic()))
            if effect:
                effect(*args)
        return call
    return SimpleNamespace(clear_buffer=record("clear", lambda: buffered.clear()),
                           set_whisper=record("whisper"), remove_whisper=record("channel"),
                           add_sound=record("audio"), get_buffer_size=lambda: 0)


class BridgeTests(unittest.TestCase):
    def test_channel_reply_clears_whisper_target_and_uses_normal_channel_audio(self):
        bridge = fixture()
        bridge.config["reply_mode"] = "channel"
        bridge.voice_request_at["Alex"] = time.monotonic()
        bridge.speak_one(Reply("Alex", "Hello everyone", time.monotonic(), public=True))
        bridge.mumble.sound_output.remove_whisper.assert_called_once()
        bridge.mumble.sound_output.set_whisper.assert_not_called()
        bridge.mumble.sound_output.add_sound.assert_called()

    def test_channel_reply_cannot_speak_in_an_unconfigured_channel(self):
        bridge = fixture()
        bridge.config["reply_mode"] = "channel"
        bridge.voice_request_at["Alex"] = time.monotonic()
        bridge.mumble.users.myself = {"session": 99, "channel_id": 11}
        bridge.speak_one(Reply("Alex", "Wrong room", time.monotonic(), public=True))
        bridge.mumble.sound_output.add_sound.assert_not_called()

    def test_channel_mode_whispers_private_messages_instead_of_broadcasting_them(self):
        bridge = fixture()
        bridge.config["reply_mode"] = "channel"
        output = bridge.mumble.sound_output
        # A DM that is not a reply to channel speech (e.g. answers an in-game whisper).
        bridge.speak_one(Reply("Alex", "Your secret base is safe", time.monotonic()))
        output.set_whisper.assert_called_once_with(1)
        output.remove_whisper.assert_not_called()
        # Claimed public, but the bridge heard no recent channel request from Alex.
        output.set_whisper.reset_mock()
        bridge.voice_request_at["Alex"] = time.monotonic() - 301
        bridge.speak_one(Reply("Alex", "Old business", time.monotonic(), public=True))
        output.set_whisper.assert_called_once_with(1)
        output.remove_whisper.assert_not_called()
        # Only a reply to a request just heard in the channel is spoken to the channel.
        output.set_whisper.reset_mock()
        bridge.voice_request_at["Alex"] = time.monotonic()
        bridge.speak_one(Reply("Alex", "Collecting oak", time.monotonic(), public=True))
        output.remove_whisper.assert_called_once()
        output.set_whisper.assert_not_called()

    def test_agent_events_carry_the_reply_to_voice_flag(self):
        bridge = fixture()
        at = time.time() * 1000
        bridge.queue_events([{"to": "Alex", "text": "Collecting oak", "at": at, "replyToVoice": True},
                             {"to": "Alex", "text": "Private", "at": at}], time.monotonic())
        self.assertTrue(bridge.outgoing.get_nowait().public)
        self.assertFalse(bridge.outgoing.get_nowait().public)

    def test_stop_drops_queued_replies_but_plays_acknowledgements_queued_after_it(self):
        bridge = fixture()
        bridge.say("Alex", "First queued reply")
        bridge.say("Alex", "Second queued reply")
        bridge.agent.send.return_value = {"accepted": True, "stopped": True}
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        while not bridge.outgoing.empty():
            bridge.speak_one(bridge.outgoing.get_nowait())
        self.assertEqual([c.args[0] for c in bridge.speech.speak.call_args_list], ["Stopping now."])
        self.assertEqual(bridge.metrics["replies_cancelled"], 2)
        self.assertEqual(bridge.metrics["playback_completed"], 1)

    def test_unmute_acknowledgement_survives_the_cancel_it_causes(self):
        bridge = fixture()
        bridge.muted_until = time.monotonic() + 900
        bridge.say("Alex", "Queued while muted")
        bridge.speech.transcribe.return_value = "PantryBot unmute"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        while not bridge.outgoing.empty():
            bridge.speak_one(bridge.outgoing.get_nowait())
        self.assertEqual([c.args[0] for c in bridge.speech.speak.call_args_list], ["Voice is back on."])

    def test_a_new_request_drops_only_that_players_queued_replies(self):
        bridge = fixture()
        bridge.config["users"]["8"] = "Steve"
        bridge.mumble.users[3] = {"session": 3, "user_id": 8, "channel_id": 10}
        bridge.say("Alex", "Old answer for Alex")
        bridge.say("Steve", "Answer for Steve")
        bridge.speech.transcribe.return_value = "PantryBot what are you doing?"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        while not bridge.outgoing.empty():
            bridge.speak_one(bridge.outgoing.get_nowait())
        self.assertEqual([c.args[0] for c in bridge.speech.speak.call_args_list], ["Answer for Steve"])

    def test_agent_replies_written_before_a_stop_are_dropped(self):
        bridge = fixture()
        written = time.time() * 1000
        time.sleep(0.01)
        bridge.cancel_speech()
        bridge.queue_events([{"to": "Alex", "text": "Before stop", "at": written},
                             {"to": "Alex", "text": "After stop", "at": time.time() * 1000 + 1}], time.monotonic())
        self.assertEqual(bridge.outgoing.get_nowait().text, "After stop")
        self.assertTrue(bridge.outgoing.empty())

    def test_stop_during_synthesis_drops_the_reply(self):
        bridge = fixture()
        bridge.say("Alex", "Long answer")
        item = bridge.outgoing.get_nowait()
        def synthesize(_):
            bridge.cancel_speech()
            return b"\0\0" * 480
        bridge.speech.speak.side_effect = synthesize
        bridge.speak_one(item)
        bridge.mumble.sound_output.add_sound.assert_not_called()

    def test_whisper_target_is_set_before_any_audio_for_a_new_listener(self):
        bridge = fixture()
        bridge.config["users"]["8"] = "Steve"
        bridge.mumble.users[3] = {"session": 3, "user_id": 8, "channel_id": 10}
        calls = []
        bridge.mumble.sound_output = recording_output(calls)
        bridge.speak_one(Reply("Alex", "For Alex", time.monotonic()))
        bridge.speak_one(Reply("Steve", "For Steve", time.monotonic()))
        targets = [i for i, call in enumerate(calls) if call[0] in ("whisper", "channel")]
        self.assertEqual([calls[i][1] for i in targets], [(1,), (3,)])
        for index in targets:
            previous_clear = max(i for i in range(index) if calls[i][0] == "clear")
            self.assertNotIn("audio", [c[0] for c in calls[previous_clear:index]])
            # The previous audience's in-flight packet leaves before the target changes.
            self.assertGreaterEqual(calls[index][2] - calls[previous_clear][2], TARGET_SETTLE_SECONDS - 0.005)
            first_audio = next(i for i in range(index, len(calls)) if calls[i][0] == "audio")
            self.assertGreaterEqual(calls[first_audio][2] - calls[index][2], TARGET_SETTLE_SECONDS - 0.005)
            self.assertNotIn("whisper", [c[0] for c in calls[index + 1:first_audio]])

    def test_health_reports_mute_budget_and_deafness(self):
        bridge = fixture()
        bridge.speech = CloudSpeech("unused", {"input_seconds_per_hour": 10, "output_characters_per_hour": 100})
        bridge.muted_until = time.monotonic() + 900
        with tempfile.TemporaryDirectory() as directory:
            bridge.config["_health_file"] = str(Path(directory) / "health.json")
            now = time.monotonic()
            bridge.speech.input_budget.take(10, now)
            bridge.health(now)
            status = json.loads(Path(bridge.config["_health_file"]).read_text())["speech"]
        self.assertTrue(status["muted"])
        self.assertAlmostEqual(status["muted_until"], time.time() + 900, delta=5)
        self.assertFalse(status["speaking"])
        self.assertEqual(status["input_budget"]["seconds_used"], 10)
        self.assertEqual(status["input_budget"]["seconds_remaining"], 0)
        self.assertAlmostEqual(status["deaf_until"], time.time() + 3600, delta=5)
        self.assertEqual(status["output_budget"]["characters_remaining"], 100)
        self.assertIsNone(status["output_budget"]["exhausted_until"])

    def test_exhausted_listening_budget_warns_once_and_recovers(self):
        bridge = fixture()
        bridge.speech.transcribe.side_effect = BudgetExhausted("input")
        with self.assertLogs("pantry.voice", logging.WARNING) as logs:
            for _ in range(3):
                bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("voice_input_budget_exhausted", logs.output[0])
        self.assertEqual(bridge.metrics["input_budget_rejections"], 3)
        bridge.speech.transcribe.side_effect = None
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        self.assertNotIn("input", bridge.exhausted)

    def test_presence_reports_when_spoken_replies_cannot_be_delivered(self):
        bridge = fixture()
        now = time.monotonic()
        self.assertTrue(bridge.speaking(now))
        bridge.muted_until = now + 900
        self.assertFalse(bridge.speaking(now))
        bridge.muted_until = 0
        bridge.speech = CloudSpeech("unused", {"output_characters_per_hour": 5})
        bridge.speech.output_budget.take(5, now)
        self.assertFalse(bridge.speaking(now))
        bridge.speech = CloudSpeech("unused", {"output_characters_per_hour": 1000})
        bridge.speech.output_budget.take(600, now)
        self.assertFalse(bridge.speaking(now), "a full reply would no longer fit")
        agent = Agent("unused")
        with patch.object(agent, "request", return_value={"instance": "i", "cursor": 0, "events": []}) as request:
            agent.events(["Alex"], False)
        self.assertEqual(request.call_args_list[0].args[2], {"players": ["Alex"], "speaking": False})

    def test_error_logs_name_the_exception_class_but_never_its_text(self):
        bridge = fixture()
        bridge.stopping = Mock(is_set=Mock(side_effect=[False, True]))
        source = Mock(get=Mock(return_value="item"))
        def fail(_):
            raise ValueError("PantryBot my private sentence")
        with self.assertLogs("pantry.voice", logging.WARNING) as logs:
            bridge.worker(source, fail)
        self.assertIn("error=ValueError", logs.output[0])
        self.assertNotIn("private", logs.output[0])

    def test_invalid_reply_mode_is_rejected(self):
        with self.assertRaises(ValueError):
            validate_config({**fixture().config, "reply_mode": "unknown"})

    def test_channel_echo_cannot_enter_another_listeners_followup_window(self):
        bridge = fixture()
        now = time.monotonic()
        bridge.followups["Alex"] = now + 15
        bridge.followup_opened["Alex"] = now - 10
        bridge.channel_reply_ended = now
        bridge.speech.transcribe.return_value = "Hello everyone"
        bridge.transcribe_one(((1, "Alex"), b"channel echo", now, now - 1))
        bridge.agent.send.assert_not_called()

    def test_wake_word_and_followups(self):
        self.assertEqual(command("Hey Pantry Bot, get two stacks of oak!"), "get two stacks of oak!")
        self.assertEqual(command("PantryBot stop"), "stop")
        self.assertEqual(command("Hey, PantryBot, what are you doing?"), "what are you doing?")
        self.assertEqual(command("Hello Pantry Bot, stop"), "stop")
        self.assertIsNone(command("I think PantryBot should get wood"))
        self.assertIsNone(command("get wood"))
        self.assertIsNone(command("PantryBotany is fun"))
        self.assertEqual(command("two stacks", followup=True), "two stacks")

    def test_config_identity_is_explicit(self):
        self.assertEqual(validate_config(fixture().config)["host"], "localhost")
        self.assertEqual(validate_config({"host": "localhost", "channel": [], "users": {}})["users"], {})
        for users in ({"Alex": "Alex"}, {"1": "/op Alex"}, {"1": "Alex", "2": "alex"}):
            with self.assertRaises(ValueError):
                validate_config({"host": "localhost", "channel": [], "users": users})

    def test_mapping_reload_accepts_new_certificates_and_rejects_invalid_changes(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory) / "voice.json"
            bridge.config["_config_file"] = str(filename)
            updated = {"host": "localhost", "channel": ["Minecraft"], "users": {"cert:" + "a" * 40: "Alex"}}
            filename.write_text(json.dumps(updated))
            bridge.reload_mappings()
            self.assertEqual(bridge.config["users"], updated["users"])
            updated["host"] = "different.invalid"
            filename.write_text(json.dumps(updated))
            with self.assertLogs("pantry.voice", logging.WARNING) as logs:
                bridge.reload_mappings()
            self.assertIn("voice_config_restart_required settings=host", logs.output[0])
            self.assertEqual(bridge.config["host"], "localhost")

    def test_observability_health_has_no_identities_or_transcripts(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'status' / 'health.json'
            bridge.config['_observability_file'] = str(target)
            bridge.last_request_at = 100
            bridge.health(time.monotonic())
            status = json.loads(target.read_text())
            self.assertEqual(set(status), {'at','mumble','agent','muted','speaking','deaf','listen','replyMode','lastRequestAt'})
            self.assertEqual(status['lastRequestAt'], 100)
            self.assertFalse(status['speaking'])
            bridge.playing_to = 'private-player'
            bridge.health(time.monotonic())
            self.assertTrue(json.loads(target.read_text())['speaking'])
            self.assertNotIn('private-player', target.read_text())
            self.assertEqual(status['listen'], 'channel')
            self.assertTrue(status['mumble'])

    def test_watchdog_and_health_report_both_connections(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            bridge.config["_health_file"] = str(Path(directory) / "health.json")
            now = time.monotonic()
            bridge.health(now)
            status = json.loads(Path(bridge.config["_health_file"]).read_text())
            self.assertTrue(status["mumble"])
            self.assertTrue(status["agent"])
            bridge.channel_id = None
            with self.assertRaises(RuntimeError):
                bridge.health(now + 121)

    def test_explicit_first_connection_enrollment_pins_certificate_across_restarts(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            bridge.config.update({"users": {}, "enroll": {"alex": "AlexCraft"},
                                  "enroll_until": OPEN_ENROLLMENT, "_identity_file": str(Path(directory) / "family.json")})
            bridge.mumble.users[1] = {"session": 1, "name": "alex", "hash": "a" * 40, "channel_id": 10}
            self.assertIsNone(bridge.identity(1))
            bridge.enroll_clients()
            self.assertEqual(bridge.identity(1), "AlexCraft")
            restarted = Bridge(bridge.config, bridge.mumble, bridge.speech, bridge.agent)
            restarted.channel_id = 10
            self.assertEqual(restarted.identity(1), "AlexCraft")
            bridge.mumble.users[1]["hash"] = "b" * 40
            restarted.enroll_clients()
            self.assertIsNone(restarted.identity(1), "a later namesake must not replace the pinned certificate")
            self.assertEqual(restarted.enrolled["alex"]["certificate"], "a" * 40)

    def test_enrollment_ignores_unknown_names_missing_certificates_and_revoked_aliases(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            bridge.config.update({"users": {}, "enroll": {"alex": "AlexCraft"},
                                  "enroll_until": OPEN_ENROLLMENT, "_identity_file": str(Path(directory) / "family.json")})
            bridge.mumble.users[1] = {"session": 1, "name": "unknown", "hash": "a" * 40, "channel_id": 10}
            bridge.enroll_clients()
            self.assertFalse(bridge.enrolled)
            bridge.mumble.users[1]["name"] = "alex"
            bridge.mumble.users[1]["hash"] = ""
            bridge.enroll_clients()
            self.assertFalse(bridge.enrolled)
            bridge.mumble.users[1]["hash"] = "a" * 40
            bridge.enroll_clients()
            bridge.config["enroll"] = {}
            self.assertIsNone(bridge.identity(1))

    def test_registered_identity_not_display_name_or_other_channel(self):
        bridge = fixture()
        self.assertEqual(bridge.identity(1), "Alex")
        self.assertIsNone(bridge.identity(2))
        bridge.mumble.users[1]["channel_id"] = 20
        self.assertIsNone(bridge.identity(1))

    def test_certificate_mapping_and_session_reuse(self):
        bridge = fixture()
        certificate = "a" * 40
        bridge.config["users"] = {"cert:" + certificate: "Alex"}
        bridge.mumble.users[1] = {"session": 1, "channel_id": 10, "hash": certificate}
        self.assertEqual(bridge.identity(1), "Alex")
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=struct.pack("<h", 1000) * 24000))
        items = bridge.utterances.flush(time.monotonic() + 1)
        bridge.config["users"] = {"cert:" + certificate: "Steve"}
        bridge.transcribe_one(items[0])
        bridge.speech.transcribe.assert_not_called()

    def test_disconnect_discards_pending_audio_and_voice_routes(self):
        bridge = fixture()
        bridge.followups["Alex"] = time.monotonic() + 15
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=b"x" * 1920))
        bridge.disconnected()
        self.assertIsNone(bridge.identity(1))
        self.assertFalse(bridge.followups)
        self.assertFalse(bridge.utterances.buffers)

    def test_unknown_audio_never_reaches_cloud_and_buffers_are_bounded(self):
        bridge = fixture()
        bridge.audio(bridge.mumble.users[2], SimpleNamespace(pcm=b"x" * 1920))
        self.assertFalse(bridge.utterances.buffers)
        utterances = Utterances()
        pcm = struct.pack("<h", 1000) * 48000
        utterances.add(1, pcm, 1)
        self.assertEqual(utterances.flush(1.5), [])
        self.assertEqual(utterances.flush(1.7)[0][1], pcm)
        utterances.add(1, pcm * 16, 2)
        self.assertTrue(all(len(item[1]) <= MAX_UTTERANCE_BYTES for item in utterances.flush(3)))
        utterances.add(1, bytes(48000), 4)
        self.assertEqual(utterances.flush(5), [])

    def test_continuous_silence_never_creates_or_overflows_an_utterance(self):
        utterances = Utterances()
        for i in range(2000):
            self.assertFalse(utterances.add(1, bytes(1920), i * .02))
            self.assertEqual(utterances.flush(i * .02), [])
        self.assertFalse(utterances.buffers)

    def test_speech_detector_rejects_continuous_non_speech_noise(self):
        import random
        detector = SpeechDetector()
        randomizer = random.Random(1)
        decisions = []
        for i in range(150):
            noise = b"".join(struct.pack("<h", randomizer.randint(-4000, 4000)) for _ in range(960))
            decisions.append(detector.voiced(1, noise))
        self.assertLess(sum(decisions[-50:]), 5)

    def test_pre_roll_keeps_quiet_initial_phonemes(self):
        utterances = Utterances()
        quiet = struct.pack("<h", 50) * 960
        utterances.add(1, quiet, 0)
        utterances.add(1, struct.pack("<h", 2000) * 12000, .02)
        self.assertTrue(utterances.flush(1)[0][1].startswith(quiet))

    def test_utterance_finishes_on_audio_silence_while_packets_continue(self):
        utterances = Utterances()
        voiced = struct.pack("<h", 2000) * 960
        for i in range(15):
            utterances.add(1, voiced, i * .02)
        ready = []
        for i in range(15, 70):
            utterances.add(1, bytes(1920), i * .02)
            ready.extend(utterances.flush(i * .02))
        self.assertEqual(len(ready), 1)
        self.assertTrue(ready[0][1].startswith(voiced))
        self.assertFalse(utterances.buffers)

    def test_silent_input_packets_do_not_interrupt_or_delay_playback(self):
        bridge = fixture()
        def synthesize(_):
            for i in range(100):
                bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=bytes(1920)))
            return bytes(1920)
        bridge.speech.speak.side_effect = synthesize
        bridge.speak_one(("Alex", "Hello", time.monotonic()))
        bridge.mumble.sound_output.add_sound.assert_called_once()
        self.assertEqual(bridge.metrics["playback_completed"], 1)
        self.assertEqual(bridge.generation, 0)
        self.assertNotIn("Alex", bridge.last_heard_by_player)

    def test_only_an_addressed_request_interrupts_playback(self):
        bridge = fixture()
        bridge.playing_to = "Alex"
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=bytes(1920)))
        self.assertEqual(bridge.generation, 0)
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=struct.pack("<h", 2000) * 960))
        self.assertEqual(bridge.generation, 0)
        self.assertEqual(bridge.metrics["voiced_packets"], 1)
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        self.assertEqual(bridge.reply_generation["Alex"], 1)
        bridge.mumble.sound_output.clear_buffer.assert_called()

    def test_speech_during_synthesis_does_not_discard_a_pending_reply(self):
        bridge = fixture()
        def synthesize(_):
            bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=struct.pack("<h", 2000) * 960))
            return bytes(1920)
        bridge.speech.speak.side_effect = synthesize
        bridge.speak_one(("Alex", "Hello", time.monotonic()))
        bridge.mumble.sound_output.add_sound.assert_called_once()
        self.assertEqual(bridge.metrics["playback_completed"], 1)

    def test_other_family_speech_does_not_cancel_a_private_reply(self):
        bridge = fixture()
        bridge.config["users"]["8"] = "Steve"
        bridge.mumble.users[3] = {"session": 3, "user_id": 8, "channel_id": 10}
        bridge.playing_to = "Alex"
        bridge.audio(bridge.mumble.users[3], SimpleNamespace(pcm=struct.pack("<h", 2000) * 960))
        self.assertEqual(bridge.generation, 0)
        self.assertNotIn("Alex", bridge.last_heard_by_player)

    def test_continuous_noisy_microphone_cannot_hold_a_reply_indefinitely(self):
        bridge = fixture()
        bridge.last_heard_by_player["Alex"] = time.monotonic() + 100
        started = time.monotonic()
        bridge.speak_one(("Alex", "Hello", started))
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(bridge.metrics["playback_completed"], 1)

    def test_audio_that_started_before_a_reply_is_not_a_followup(self):
        bridge = fixture()
        now = time.monotonic()
        bridge.followups["Alex"] = now + 15
        bridge.followup_opened["Alex"] = now
        bridge.speech.transcribe.return_value = "Hello Alex"
        bridge.transcribe_one(((1, "Alex"), b"echo", now, now - 2))
        bridge.agent.send.assert_not_called()

    def test_another_player_request_does_not_cancel_a_private_reply(self):
        bridge = fixture()
        bridge.playing_to = "Alex"
        bridge.cancel_speech("Steve")
        self.assertEqual(bridge.generation, 0)
        self.assertEqual(bridge.reply_generation["Alex"], 0)
        bridge.mumble.sound_output.clear_buffer.assert_not_called()

    def test_stop_uses_existing_agent_and_mute_does_not_assign_work(self):
        bridge = fixture()
        bridge.agent.send.return_value = {"accepted": True, "stopped": True}
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        bridge.agent.send.assert_called_once_with("Alex", "stop")
        self.assertEqual(bridge.outgoing.get_nowait()[1], "Stopping now.")
        bridge.agent.send.reset_mock()
        bridge.speech.transcribe.return_value = "PantryBot be quiet"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        bridge.agent.send.assert_not_called()
        self.assertGreater(bridge.muted_until, time.monotonic())

    def test_background_speech_and_stale_utterances_do_not_assign(self):
        bridge = fixture()
        bridge.speech.transcribe.return_value = "Could you get wood?"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        bridge.agent.send.assert_not_called()
        bridge.speech.transcribe.reset_mock()
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic() - 16))
        bridge.speech.transcribe.assert_not_called()

    def test_identity_is_rechecked_after_transcription(self):
        bridge = fixture()
        def transcribe(_):
            bridge.mumble.users.clear()
            return "PantryBot get wood"
        bridge.speech.transcribe.side_effect = transcribe
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        bridge.agent.send.assert_not_called()

    def test_private_playback_and_interruption_never_switch_to_public(self):
        bridge = fixture()
        bridge.speak_one(("Alex", "Hello", time.monotonic()))
        bridge.mumble.sound_output.set_whisper.assert_called_once_with(1)
        bridge.mumble.sound_output.add_sound.assert_called()
        self.assertGreater(bridge.followups["Alex"], time.monotonic())
        bridge.mumble.sound_output.add_sound.reset_mock()
        def interrupted(_):
            bridge.cancel_speech()
            return b"\0\0" * 480
        bridge.speech.speak.side_effect = interrupted
        bridge.speak_one(("Alex", "Drop this", time.monotonic()))
        bridge.mumble.sound_output.add_sound.assert_not_called()

    def test_disconnected_recipient_does_not_trigger_tts(self):
        bridge = fixture()
        bridge.mumble.users.clear()
        bridge.speak_one(("Alex", "Private", time.monotonic()))
        bridge.speech.speak.assert_not_called()

    def test_uncertain_delivery_does_not_retry_or_claim_acceptance(self):
        bridge = fixture()
        bridge.agent.send.side_effect = TimeoutError()
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        self.assertEqual(bridge.agent.send.call_count, 1)
        self.assertIn("could not deliver", bridge.outgoing.get_nowait()[1])

    def test_budget_rolls_and_bounds_cloud_usage(self):
        budget = Budget(10)
        self.assertTrue(budget.take(8, now=1))
        self.assertEqual(budget.available_at(2, now=2), 2)
        self.assertFalse(budget.take(3, now=2))
        self.assertEqual(budget.available_at(3, now=2), 3601)
        self.assertEqual(budget.usage(now=2), 8)
        self.assertTrue(budget.take(10, now=3602))
        self.assertEqual(budget.usage(now=3602), 10)

    def test_cloud_request_audio_formats_and_bounds(self):
        cloud = CloudSpeech("unused", {})
        with patch.object(cloud, "request", return_value=b'{"text":"PantryBot stop"}') as request:
            self.assertEqual(cloud.transcribe(b"\0\0" * 48000), "PantryBot stop")
            endpoint, body, mime, _ = request.call_args.args
            self.assertEqual(endpoint, "transcriptions")
            self.assertIn("multipart/form-data", mime)
            wav_start = body.index(b"RIFF")
            with wave.open(io.BytesIO(body[wav_start:]), "rb") as wav:
                self.assertEqual(wav.getframerate(), 48000)
                self.assertEqual(wav.getnchannels(), 1)
        # Streamed in uneven pieces, including an odd byte split across reads.
        response = Mock(read=Mock(side_effect=[b"\0" * 12001, b"\0" * 35999, b""]))
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        with patch.object(cloud, "open", return_value=response) as opened:
            pcm = cloud.speak("Hello")
            self.assertAlmostEqual(len(pcm), BYTES_PER_SECOND, delta=4)
            self.assertEqual(json.loads(opened.call_args.args[1])["response_format"], "pcm")

    def test_cloud_auth_is_file_only_and_redirects_are_blocked(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "key"
            key.write_text("test-private-key")
            cloud = CloudSpeech(key, {})
            response = Mock()
            response.__enter__ = Mock(return_value=response)
            response.__exit__ = Mock(return_value=False)
            response.read.return_value = b"ok"
            with patch.object(cloud.opener, "open", return_value=response) as opened:
                self.assertEqual(cloud.request("speech", b"{}", "application/json", 5), b"ok")
                req = opened.call_args.args[0]
                self.assertEqual(req.full_url, "https://api.openai.com/v1/audio/speech")
                self.assertEqual(req.get_header("Authorization"), "Bearer test-private-key")
            redirect = next(h for h in cloud.opener.handlers if hasattr(h, "redirect_request"))
            self.assertIsNone(redirect.redirect_request(None, None, None, None, None, None))

    def test_wake_word_tolerates_fillers_and_hyphens_but_must_lead(self):
        self.assertEqual(command("Um, PantryBot stop"), "stop")
        self.assertEqual(command("So PantryBot, what are you doing?"), "what are you doing?")
        self.assertEqual(command("Pantry-Bot, stop"), "stop")
        self.assertIsNone(command("I asked PantryBot for wood"))
        self.assertEqual(command("PantryBot."), "")
        self.assertIsNone(command("", followup=True))

    def test_bare_wake_word_opens_a_followup_for_the_next_utterance(self):
        bridge = fixture()
        ended = time.monotonic()
        bridge.speech.transcribe.return_value = "PantryBot?"
        bridge.transcribe_one(((1, "Alex"), b"audio", ended, ended - 1))
        bridge.agent.send.assert_not_called()
        bridge.speech.transcribe.return_value = "get two stacks of oak"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic(), ended + 0.7))
        bridge.agent.send.assert_called_once_with("Alex", "get two stacks of oak")

    def test_whisper_listening_ignores_channel_talk_and_needs_no_wake_word(self):
        bridge = fixture()
        bridge.config["listen"] = "whisper"
        loud = struct.pack("<h", 2000) * 960
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=loud, target=0))
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=loud, target=1))
        self.assertFalse(bridge.utterances.buffers)
        bridge.audio(bridge.mumble.users[1], SimpleNamespace(pcm=loud * 20, target=DIRECT_WHISPER))
        self.assertTrue(bridge.utterances.buffers)
        bridge.speech.transcribe.return_value = "what are you doing?"
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        bridge.agent.send.assert_called_once_with("Alex", "what are you doing?")

    def test_full_queue_keeps_the_newest_utterance(self):
        bridge = fixture()
        for i in range(6):
            bridge.enqueue(bridge.incoming, i)
        self.assertEqual([bridge.incoming.get_nowait() for _ in range(4)], [2, 3, 4, 5])
        self.assertEqual(bridge.metrics["queue_dropped"], 2)

    def test_long_talk_is_split_at_a_pause_instead_of_dropped(self):
        utterances = Utterances()
        word = struct.pack("<h", 2000) * 960
        gap = bytes(1920)
        now = 0
        # 14 s of talk, a short pause between words, then more talk past the 15 s bound.
        for _ in range(700):
            utterances.add(1, word, now)
            now += .02
        utterances.add(1, gap, now)
        for _ in range(100):
            now += .02
            utterances.add(1, word, now)
        ready = utterances.flush(now)
        self.assertEqual(len(ready), 1)
        self.assertEqual(len(ready[0][1]), 701 * 1920)
        self.assertEqual(len(utterances.flush(now + 1)[0][1]), 100 * 1920)

    def test_only_the_resident_decides_a_request_is_a_stop(self):
        bridge = fixture()
        bridge.config["users"]["8"] = "Steve"
        bridge.mumble.users[3] = {"session": 3, "user_id": 8, "channel_id": 10}
        bridge.say("Steve", "Answer for Steve")
        bridge.speech.transcribe.return_value = "PantryBot stop farming and chop some wood"
        bridge.agent.send.return_value = {"accepted": True, "stopped": False}
        bridge.transcribe_one(((1, "Alex"), b"audio", time.monotonic()))
        self.assertEqual(bridge.generation, 0)
        bridge.speak_one(bridge.outgoing.get_nowait())
        self.assertEqual([c.args[0] for c in bridge.speech.speak.call_args_list], ["Answer for Steve"])

    def test_enrollment_needs_an_open_window(self):
        bridge = fixture()
        with tempfile.TemporaryDirectory() as directory:
            bridge.config.update({"users": {}, "enroll": {"alex": "AlexCraft"},
                                  "_identity_file": str(Path(directory) / "family.json")})
            bridge.mumble.users[1] = {"session": 1, "name": "alex", "hash": "a" * 40, "channel_id": 10}
            with self.assertLogs("pantry.voice", logging.WARNING) as logs:
                bridge.enroll_clients()
                bridge.enroll_clients()
            self.assertEqual(logs.output, ["WARNING:pantry.voice:voice_enrollment_closed alias=alex"])
            bridge.config["enroll_until"] = "2000-01-01T00:00:00Z"
            bridge.enroll_clients()
            self.assertFalse(bridge.enrolled)
            bridge.config["enroll_until"] = OPEN_ENROLLMENT
            bridge.enroll_clients()
            self.assertEqual(bridge.identity(1), "AlexCraft")
        for invalid in ("next week", "2026-11-08T00:00:00", 5):
            with self.assertRaises(ValueError):
                validate_config({**fixture().config, "enroll_until": invalid})

    def test_reload_applies_listening_and_budget_settings_live(self):
        bridge = fixture()
        bridge.speech = CloudSpeech("unused", {})
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory) / "voice.json"
            bridge.config["_config_file"] = str(filename)
            filename.write_text(json.dumps({**{k: v for k, v in bridge.config.items() if not k.startswith("_")},
                                            "listen": "whisper", "silence_rms": 300, "voice": "marin",
                                            "input_seconds_per_hour": 600}))
            bridge.reload_mappings()
        self.assertTrue(bridge.listening_to_whispers())
        self.assertEqual(bridge.utterances.silence_rms, 300)
        self.assertEqual(bridge.config["voice"], "marin")
        self.assertEqual(bridge.speech.input_budget.limit, 600)

    def test_queued_replies_outlive_a_long_reply_ahead_of_them(self):
        bridge = fixture()
        bridge.speak_one(Reply("Alex", "Waited behind a long reply", time.monotonic() - 45))
        self.assertEqual(bridge.metrics["playback_completed"], 1)
        bridge.speak_one(Reply("Alex", "Far too old", time.monotonic() - REPLY_MAX_AGE_SECONDS - 1))
        self.assertEqual(bridge.metrics["replies_expired"], 1)
        self.assertEqual(bridge.metrics["playback_completed"], 1)

    def test_streamed_reply_plays_ahead_and_cancels_mid_stream(self):
        bridge = fixture()
        queued = []
        output = bridge.mumble.sound_output
        output.add_sound = Mock(side_effect=queued.append)
        output.get_buffer_size = lambda: 0
        closed = []
        def speak_stream(_):
            try:
                yield b"\0\0" * 4800
                bridge.cancel_speech()
                yield b"\0\0" * 4800
            finally:
                closed.append(True)
        bridge.speech.speak_stream = speak_stream
        bridge.speak_one(Reply("Alex", "Long answer", time.monotonic()))
        self.assertEqual(len(queued), 1, "audio after the stop must not be queued")
        self.assertEqual(bridge.metrics["playback_cancelled"], 1)
        self.assertEqual(closed, [True], "the cloud response is abandoned")


if __name__ == "__main__":
    unittest.main()
