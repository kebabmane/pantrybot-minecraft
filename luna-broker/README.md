# Temporary Luna/Codex relay

Purpose: connect the unchanged native-26.3 Minecraft agent image to `gpt-6-luna`
through the existing Codex subscription, without giving the game container a real
OAuth token, refresh credential, or a mount of Hermes authentication state.
This is a bounded disposable-world experiment, not a permanent public gateway.

## Boundaries

- Fixed TLS destination: `chatgpt.com/backend-api/codex/responses`; no redirects.
- Opaque bearer authentication for the agent; only `/v1/responses` is proxied.
- Model locked to the server-selected OpenAI model, streaming and `store=false`;
  callers cannot select another model or trigger a fallback. The default remains
  `gpt-6-luna` (low reasoning, 1,024 output tokens). Explicit `gpt-6.1-sol` uses
  medium reasoning and 4,096 output tokens; neither profile uses a priority tier.
  The Codex endpoint was
  separately verified to accept `max_output_tokens` with a completed real response.
- Fourteen explicitly approved game tools cover observation, movement, mining,
  gathering, crafting and equipping. The harness also injects its bounded, read-only
  `session_history` tool (fifteen API tools total). No hosted tools, images, files,
  combat or shell. A truncated stream is an explicit, independently delimited SSE
  error, never silent success.
- At most 100 requests over 1,200 seconds. Request/response byte limits are enforced.
- Credential JSON must contain exactly `access_token`, `account_id`, `client_token`;
  extra fields, including refresh tokens, are rejected.
- Only the trusted stock-Python relay container sees the temporary access token.
  The bot has only an opaque relay token and the private pilot Docker network.
  No ports are published by either service. DNS uses AdGuard, with no fallback.
- Both containers are non-root, read-only, capability-free, bounded and never
  auto-restart. The launcher has a 100-second smoke / 930-second mining external agent deadline and cleanup.

## Verification

Run `make test` here. Tests execute in the pinned Python container with no network;
loopback HTTP tests use an explicitly mocked upstream, never fabricated live results.
`hermes verify --skip-start --phase test .` detects the ordinary Makefile; no Hermes
configuration change is needed. The parent project's verification recipe remains
unchanged because the attempted update required fresh approval.

## Trial

The parent `luna-compose.yaml` extends `pilot-compose.yaml`, starting only the existing
disposable world plus the temporary relay and agent. The family server is not targeted.
`luna-trial.json` selects a one-minute chat/movement smoke test.
`luna-mining-compose.yaml` switches only the disposable world to a fresh, normal
seed-12345 world and selects `luna-mining-trial.json`: fifteen minutes to gather
wood, craft tools, mine cobblestone and optionally shallow coal/iron. No family
world data is mounted. Pass `smoke` or `mining` as the launcher's second argument.

Compatibility findings: the native runner adds `session_history` after the game
tool allowlist, so the initial eight-game-tool smoke request actually has nine
API tools. Luna/Codex rejects explicit `prompt_cache_breakpoint` metadata; the
relay removes it from text inputs and converts marked tool-output parts to plain
text before forwarding. The upstream harness image and global Hermes config
remain unchanged.

Provision a fresh access-only credential from the supported installed Codex credential
resolver in read-only mode. Do not copy the master auth file or refresh token. Store it
in a mode-0700 `luna-codex-relay-*` directory under Hermes's managed scratch root,
with mode-0600 `credential.json` and `client.env` (the latter contains only
`MODEL_API_KEY=<opaque relay token>`). Pass that directory to the parent
`run-luna-trial.sh` with Bash. Never paste these values into chat or command lines.

The launcher preserves mode-prefixed trial/world/relay logs and an agent exit receipt in the parent,
stops the disposable services, removes the agent/relay containers, and deletes the
transient credential files. It leaves the world stopped and all auto-restart disabled.
A future run needs newly provisioned transient credentials; it is not unattended.

## Completed extended trial

The requested 15-minute mining run ended after 807.868 seconds (about 13.5 minutes),
exit 75. All 65 model requests completed with no relay/API errors. The native action
safety guard reported `LATE_MUTATION_REFUSED` during `return_to_surface`, followed
by `socketClosed`; this is an unresolved harness action-lifecycle/stability issue,
not a successful deadline exit. Do not suppress or remove the mutation guard.

Read-back of the saved Vanilla player NBT independently confirmed survival mode,
health 20 and inventory: 25 dark-oak logs, 2 oak logs, 31 cobblestone, 1 wooden pickaxe,
12 oak planks, 2 dark-oak planks, 1 crafting table and 2 sticks. Luna crafted tools
and mined stone, but the stone-pickaxe attempt failed because it could not place a
crafting table in its cramped position; it did not reach coal/iron. Early pickup
problems were recoverable with navigation, not a total inventory protocol failure.
The saved player data is under `world/players/data/` in 26.3, not legacy `playerdata/`.

Usage across 65 completed requests: 330,289 fresh input + 259,712 cached input +
2,326 output = 592,327 total tokens. This is cumulative request usage, not one
context window. It used existing Codex access, not a separately billed API key.
Full machine-readable evidence is in the parent `luna-mining-result.json`, with
mode-prefixed logs, saved world, exit receipt and runtime confinement receipt.
All trial services are stopped, agent/relay containers removed and transient
credentials deleted. The family server was read back healthy and remained isolated.

## Adaptive planning and action routing

The resident uses `MINECRAFT_OPENAI_ADAPTIVE=true`, `MINECRAFT_OPENAI_MODEL=gpt-6.1-terra`, and
`MINECRAFT_OPENAI_LANES='{"plan":{"model":"gpt-6.1-terra","reasoning":"medium","max_output_tokens":4096},"act":{"model":"gpt-6.1-terra","reasoning":"medium","max_output_tokens":2048}}'`:
one model and reasoning level for both lanes, so planning and action turns share a
prompt cache. The relay admits Terra medium planning with Terra low or medium
actions, Sol medium planning with Sol or Terra low actions, and rejects all caller `X-Model-Lane` headers in adaptive mode. The
native SDK's model must equal `MINECRAFT_OPENAI_MODEL`; the server alone selects
the outgoing model and reasoning budget. Requests without tools (the SDK's
compaction summaries) use the act lane's reasoning with a 4096-token output
cap and do not change the tool loop's routing state.
There is no provider, local, paid-API or availability fallback. An upstream error
is returned rather than silently retried with another model. Without the adaptive
flag, explicit-header lanes and no-lane legacy behaviour remain unchanged.

The server plans on startup/restart, a changed real user goal, a tool failure,
`NEW PRIVATE MESSAGE` alerts from tool outputs, and after four consecutive acting
responses; successful fresh tool outputs select acting otherwise. It ignores only
the exact harness `Current observation (fresh for this decision):\n` user wrapper
when finding the real user goal; it still forwards that observation to the model.
A malformed or interrupted upstream stream forces planning on the next request.
Selection state is process-local and reset on restart, with no prompt/DM contents
logged: completed events contain only fixed model/lane and numeric time/usage.

**Adaptive acting is not the isolated tool-restricted step-executor contract.**
The SDK still sends the complete normal resident toolset, including `standby`,
`send_dm`, `read_plan` and private own-state `record_work`. The normal
`RESIDENT_TOOLS` allowlist, authentication, limits and upstream model lock remain;
only the explicit-header act lane applies its separate narrow tool allowlist.
Synthetic container tests verify routing and refusal of caller overrides, not game
quality. The deployed mixed profile also completed actual Sol-plan and Terra-act
Codex requests while preserving the existing session; real Terra-selected actions
successfully placed blocks. This is an end-to-end compatibility check, not proof
of a particular speed-up or equal long-running task quality.

## Resident profile

`LUNA_RELAY_PROFILE=persistent` explicitly selects the resident profile. It has no
session TTL or lifetime request cap, but retains per-request time/size/output
bounds and a request-rate limit. Trial mode remains the default and keeps its
finite limits. Resident mode permits the ordinary game tools declared in
`RESIDENT_TOOLS`, plus standby/history, but no shell or host-computer tools.
The resident Compose configuration explicitly sets
`MINECRAFT_OPENAI_MODEL=gpt-6.1-terra`, matching `resident/agent.json`. Change
both together: the relay rejects a request whose model differs.
Luna, Sol and Terra are supported; unknown selections fail closed, not to a local
model or a separately billed API. Complete SSE frames are buffered before
forwarding, within the existing 8 MiB total response limit, including multiline
data and completion metadata larger than 64 KiB. Truncated frames are discarded
before the explicit error is emitted.

The installed host helper publishes an access-only snapshot using the official
Hermes Codex resolver. Mount the whole dedicated credential directory read-only;
a single-file bind mount would miss atomic replacement. The relay pins its opaque
client identity and re-reads the snapshot per request; malformed, expired or
near-expiry snapshots fail closed. No refresh credential enters the relay or bot.
Neither caller-supplied tool names nor upstream response bodies enter relay logs.

Historical trial evidence is retained separately from this source repository;
worlds, logs, usage receipts and build artifacts are intentionally not committed.
