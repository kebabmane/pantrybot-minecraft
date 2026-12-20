# PantryBot Mumble voice

Optional companion to the resident agent. Mumble audio is decoded locally; OpenAI
handles transcription and speech generation. There are no local speech models.
The speech API key stays in this service, separate from the existing Codex relay.

Say **“PantryBot, …”** to ask a question or assign work. The name must lead the
sentence, though up to three fillers may come first (“Um, so PantryBot…”), and
“Pantry Bot” or “Pantry-Bot” also work. Saying just “PantryBot” and pausing opens
the follow-up window, so the request can come as the next sentence. The family deployment uses
`reply_mode: "whisper"`, so only the person who asked hears the voice reply.
Set `reply_mode: "channel"` to speak to the group instead. Channel mode only applies
to replies answering a request spoken in the channel within the last five minutes;
any other private message (for example a reply to an in-game whisper) is still
whispered to its recipient alone. Whisper is also the default when the setting is absent. After a reply there is a 15-second follow-up window for
that person. **“PantryBot stop”** invokes the resident's existing sticky stop and
acknowledges the accepted stop; it also drops every reply already queued or being
synthesized. The resident alone decides which requests are stops; any other request
only interrupts replies to the person who asked. **“PantryBot be quiet”** mutes speech for everyone for 15 minutes;
**“PantryBot unmute”** restores it. Silence does not stop Minecraft work, and
in-game whispers keep arriving while voice is muted.

The bridge routes final `send_dm` replies, including progress messages the existing
agent chooses to send. It does not narrate private assistant prose, tool telemetry,
or other players' DMs into the public channel. Spoken delivery is best effort, so a
player who is online in Minecraft always receives the in-game whisper as well;
`send_dm` reports `delivered: "whisper"`, `"whisper+voice"` or `"voice"`. A
voice-only player (offline in Minecraft) cannot receive messages while speech is
muted or over budget, and `send_dm` says so instead of claiming delivery. Leaving
Mumble removes the route; a failed voice service loses its route within 30 seconds.
A voice service restart does not replay earlier reply history. After a resident
restart, the bridge still receives replies made since then (anything over 30
seconds old is dropped). Replies queued behind
earlier speech are spoken for up to 90 seconds; `replies_expired` and `queue_dropped`
in the health file count any that are not.

## Configure

Copy `config.example.json` to the installed `/var/lib/pantrybot-example/voice/voice.json`.
`channel` is the path below Root: `[]` for Root, `["Minecraft"]` for a child.
The family deployment uses its own server on the default port 64738, in Root. No family mappings are committed.

`users` maps **registered Mumble user IDs** or **`cert:<40-character certificate
hash>`** to exact Minecraft names. Session IDs are never trusted as identities.
This permits the family's existing unregistered certificate-based clients. To discover
connected names and public certificate identities without receiving audio, mount
this folder into the voice image and run `probe.py HOST` (optional `--port`). It
joins briefly as PantryBot-Setup. Registration is preferable for shared setups.

The family template explicitly allows first-connection enrollment for a few
approved Mumble nicknames, each mapped to a Minecraft name (the template uses
placeholders such as `alex` → `AlexCraft`). On their first
connection in the configured channel, the bridge pins their certificate under
`/var/lib/pantrybot-example/voice-identities/family.json`. This first enrollment trusts
the approved nickname on the family's TLS-verified Mumble server, so new pins are
only taken while an enrollment window is open: set `enroll_until` to a time with a
zone (for example `"2026-11-08T00:00:00Z"`) while the person connects, then remove it.
Outside a window, an approved but unpinned nickname is logged once as
`voice_enrollment_closed` and ignored. Existing pins keep working; removing an alias
from `enroll` revokes its pin. Afterwards, that nickname with another certificate is
ignored; replacing a lost certificate requires an operator to reset the corresponding
pin. Unknown nicknames and clients without certificates cannot enroll. An empty
mapping permits the service to wait for users.
Changes to `voice.json` are reloaded without restarting either service. Connection
settings (`host`, `port`, `username`, `channel`, certificate files) are the exception:
they log `voice_config_restart_required` and apply on the next voice restart.

The Mumble server must present a valid certificate for the configured hostname.
For a private CA, mount its public certificate and set `ca_file` in the config.
Optional `cert_file` and `key_file` identify PantryBot's own Mumble client.
Optional server passwords are read only from `MUMBLE_PASSWORD_FILE`.

Provision the example host socket directory `/run/pantrybot-example-voice-socket`
(or update both bind mounts) and supply your own API key and Mumble
client identity as read-only files under the host directory mounted at
`/run/voice-secrets`. Use mode 0600 and make them readable by container UID 996.
Host service units and the original credential provisioning are not shipped.

Build with `make -C voice build` and select the reviewed immutable image IDs for
both the updated resident and voice service. Apply `resident/compose.voice.yaml`
alongside the existing Compose file. Set `PANTRY_VOICE_PLAYERS` to the comma-separated
Minecraft names from the mapping, and `PANTRY_VOICE_IMAGE` to the speech-service
image ID. No ports are published. The private Unix socket shared by those two
containers is the command interface. Do not share its directory with other apps.
The voice container has internet egress on its own Docker network,
`minecraft-agent-voice`, and is not attached to the relay's model network. Create
it once before activation: `docker network create minecraft-agent-voice`.

Supervise the voice profile separately if you want it to restart without
restarting Minecraft work. A connection watchdog exits after 120 seconds
without Mumble or the agent; health checks report state for both connections.

## Cloud processing and limits

With the default `listen: "channel"`, all utterances from mapped users in the
configured channel are sent to OpenAI for transcription, including background chat;
wake-word filtering happens on the returned text. Other users' audio is discarded.

`listen: "whisper"` transcribes only audio whispered directly to PantryBot. Each
person adds a Mumble Whisper/Shout shortcut targeting the PantryBot user and holds
it to talk to the bot. Channel talk then never reaches the cloud or uses the input
budget, and whispered speech needs no wake word. This is the recommended mode when
family members chat a lot in the channel, because otherwise their conversation can
use up the input budget and leave the bot unable to hear “PantryBot stop”. Push-to-talk,
voice activation, and continuous transmission are supported. Utterances finish on
650 ms of actual audio silence, even when packets keep arriving. Talk that runs past
15 seconds is split at the latest short pause and each part transcribed. When the
transcription queue is full, the oldest utterance is dropped, so the latest one
(possibly a stop) is kept. Silent input does
not interrupt playback. A small WebRTC speech detector rejects background noise,
with a `silence_rms` floor of 150 (configurable from 20 to 2000). Recognition and
voice generation remain hosted. A short pre-roll preserves quiet initial sounds.
Private replies wait briefly for their listener, rather than every person in the
channel; that wait is bounded to one second. Background audio cannot cut a reply
short. A new transcribed request addressed to PantryBot can interrupt it, and
stop/mute commands retain their priority. Audio that began before a reply cannot
be mistaken for a subsequent follow-up.
The health file includes activity counters without storing audio or transcripts,
plus mute state and speech-budget use: `speech.input_budget` / `speech.output_budget`
(used, limit, remaining, `exhausted_until`) and `speech.deaf_until`. Because the
wake word is found in transcribed text, all mapped family chatter consumes the input
budget; once it is used up the bridge cannot hear “PantryBot” until the rolling hour
frees allowance. It logs one `voice_input_budget_exhausted` warning per exhaustion.

Raw audio and transcripts are held in bounded RAM queues and are not saved or
logged by the bridge. Accepted commands enter the resident's existing persistent
mailbox/session. OpenAI retention follows the API project's data settings.
PantryBot's Mumble comment identifies it as AI and describes cloud transcription.

Defaults: utterances split at 15 seconds, 650 ms silence before submission, 20 minutes
of input audio and 12,000 output characters per rolling hour. These are usage
bounds, not a dollar budget, and reset when the service restarts. Configure limits
in `voice.json`. Failed requests count toward these limits. Replies are limited
to 500 characters and stale requests/replies are discarded. Cloud calls have
timeouts and are not automatically retried; uncertain command delivery never
causes the bridge to announce that a job was accepted.

Transcription defaults to `gpt-transcribe`; speech uses `gpt-4o-mini-tts`, `cedar`,
and a relaxed Australian delivery instruction. Both can be configured explicitly.
Speech is streamed: playback starts once the first quarter second arrives, with
about 0.3 seconds queued ahead of the Mumble sender. Mumble Opus is 48 kHz mono;
the bridge resamples Speech API 24 kHz PCM to 48 kHz.
PyMumble is pinned to a source commit including voice targets and bot metadata;
its audio uses Mumble's TCP tunnel. TLS verification is enabled explicitly.
That pinned version writes whisper-target updates and audio from the same loop
thread, and `set_whisper` blocks until the update is written. Before each reply the
bridge clears the buffer, lets any in-flight packet leave under the old target,
selects the new target and waits a few loop ticks before queueing audio, so the
first packet of a reply cannot reach the previous listener.

## Verify and roll back

`make -C voice test` builds a separate test image and runs unit tests plus a real
disposable Mumble server with three TLS clients, real Opus input/output, simulated
cloud speech, registered identity, command delivery, private-whisper isolation and
channel replies received by multiple listeners.
No OpenAI requests or family-server changes occur in that test. The resident suite
also tests Unix-socket validation, deduplication, presence and reply routing.
Run the project's normal resident verification before deployment.

Live acceptance still requires the actual API key/models and family clients:
spoken status, a bounded Minecraft job, a follow-up, explicit stop during work,
mute/unmute, overlapping speakers and reconnect. A green synthetic-provider test
does not establish recognition accuracy, latency or actual Minecraft actions.
The initial version waits for complete utterances and does not have a full
speech-to-speech conversation model or automatic public narration.

`smoke.py`, run with `OPENAI_API_KEY_FILE` and the speech dependencies, makes two
real OpenAI requests: it generates a fixed sentence and transcribes that audio
back. It checks cloud access and PCM conversion without processing family speech.
This consumes a small amount of API credit and is separate from offline tests.

For the real-cloud version of the disposable Mumble test, run
`test_mumble_integration.py` in the verification image with
`PANTRY_MUMBLE_INTEGRATION=1`, `PANTRY_CLOUD_INTEGRATION=1`, and
`OPENAI_API_KEY_FILE` pointing to a mounted private key file. It generates a spoken
stop request, sends it through Mumble, transcribes and checks the delivered command,
then generates a private spoken reply and transcribes the audio received by the
intended listener. A third client must receive no reply audio. The Minecraft agent
is a test double, so this does not stop or change the family world.

Verified on 2026-11-01 with the dedicated project API key: the standalone cloud
round-trip returned the exact generated sentence, and the real-cloud Mumble test
passed command delivery, reply transcription and bystander isolation. Family
client mapping and live Minecraft acceptance remain separate deployment gates.

To disable voice, stop the `voice` Compose service with the overlay still loaded,
then recreate `agent` using `resident/compose.yaml` without the voice overlay.
Minecraft chat remains available. Speech-service failures do not stop ongoing
Minecraft work; use in-game stop if speech is down.

Official API references:
[Transcription](https://developers.openai.com/api/docs/guides/speech-to-text),
[Speech generation](https://developers.openai.com/api/docs/guides/text-to-speech).
