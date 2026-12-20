"""Explicit live OpenAI test using a generated sentence; never records family audio."""
import json
import os

from bridge import CloudSpeech


if __name__ == "__main__":
    speech = CloudSpeech(os.environ.get("OPENAI_API_KEY_FILE", "/run/voice-secrets/openai-key"), {})
    pcm = speech.speak("PantryBot, stop working please.")
    transcript = speech.transcribe(pcm)
    if "pantry" not in transcript.lower() or "stop" not in transcript.lower():
        raise SystemExit("Synthetic speech round-trip was not recognised")
    print(json.dumps({"cloud_speech_round_trip": "passed", "audio_seconds": round(len(pcm) / 96000, 2),
                      "transcript": transcript}))
