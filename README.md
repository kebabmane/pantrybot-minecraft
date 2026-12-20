# PantryBot

[Project website](https://kebabmane.github.io/pantrybot-site/) · [Field research](https://kebabmane.github.io/pantrybot-site/#research)

MIT-licensed source snapshot. The example settings are intentionally not connected to a live Minecraft world. This is source, not a hosted service or a turnkey installer.

**An AI resident for a family Minecraft survival world.**

PantryBot joins your Java server as an ordinary survival player. It farms, keeps the shared food chest stocked, builds and gathers what the family asks for, and keeps working on useful jobs while nobody is online. You talk to it by whispering in game or, optionally, by voice. A large language model decides what to do. Fast code reflexes keep it alive between those decisions, and code-level guards constrain actions around players, pets, and the host.

It started as one family's helper, and that origin shows in the defaults. This source release contains example settings, not a copy of the original server, world, or runtime state.

> Want the story behind it? Read [Building PantryBot](docs/blog/building-pantrybot.md): what we built, what broke, what we measured and what we learned.

---

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Design principles](#design-principles)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Talking to PantryBot](#talking-to-pantrybot)
- [Tools](#tools)
- [Reflexes and recipes](#reflexes-and-recipes)
- [Memory](#memory)
- [Dashboard](#dashboard)
- [Voice (optional)](#voice-optional)
- [Testing and CI](#testing-and-ci)
- [Deploying and rolling back](#deploying-and-rolling-back)
- [Performance](#performance)
- [Limitations and known issues](#limitations-and-known-issues)
- [Related projects](#related-projects)
- [Contributing](#contributing)
- [License and credits](#license-and-credits)

---

## What it does

- **Lives in the world as a player.** It is a normal survival player, not an operator. It has no slash commands and no creative mode. It gets hungry, can die, and has to make or find everything it uses.
- **Takes jobs from the family.** "Gather a stack of oak logs", "help me fence this field", "always keep 16 bread". Jobs go into a durable inbox, survive restarts, and can be queued, set aside and picked up again. Players can correct a job, and it revises the existing work instead of starting over.
- **Keeps working while nobody is online.** With no family job it checks in every few minutes and picks useful work: food, armour, tools, or materials for current projects. When someone logs in, it tells them privately what it did.
- **Feeds itself and the family.** It keeps a reserve of ready-to-eat food in a shared chest. It farms wheat (harvesting and replanting without trampling), builds a pen, leads animals home and breeds them.
- **Survives.** It checks food and daylight before trips, remembers where it died and avoids those places, and makes armour a standing goal. A reflex layer fights single weak mobs, flees creepers and groups, and eats when hungry without waiting for the model.
- **Learns routines.** When a sequence of actions works, it can save it as a named recipe and replay it later in one step.
- **Stops when told.** A player STOP takes effect immediately and stays in force: the bot can talk and look, but cannot change the world until someone lifts it.
- **Shows its work.** A private web dashboard shows its current activity, health, plans, pantry stock, reply speed, model cost and first-person screenshots.
- **Can talk by voice.** An optional bridge joins a Mumble server, so the family can say "PantryBot, …" and hear the reply.

## How it works

```
            players (in-game whisper / public chat)        family (Mumble voice, optional)
                         │                                          │
                         ▼                                          ▼
┌───────────────────────────────────────────────┐      ┌───────────────────────────┐
│ agent container (harness/)                    │◄────►│ voice bridge (voice/)     │
│                                               │ unix │ speech-to-text + TTS      │
│  Mineflayer bot ── native 26.3 protocol stack │ sock └───────────────────────────┘
│       │                                       │
│  reflexes (400 ms tick, no model)             │
│  action runner + mutation boundary            │
│  game tools ─ execute_plan ─ recipes          │
│  work memory · mailbox · plan · death memory  │
│  pi SDK session (compaction, history trim)    │
│       │  OpenAI Responses API                 │
└───────┼───────────────────────────────────────┘
        ▼   private network, opaque relay token
┌───────────────────────────────────────────────┐
│ relay (luna-broker/broker.py)                 │──► model provider
│ model lock · tool allowlist · plan/act router │
│ size/rate limits · sanitised receipts         │
└───────────────────────────────────────────────┘
        state/ and telemetry (read-only) ──► dashboard collector ──► dashboard web (LAN only)
```

**The loop.** Each model turn sees a fresh observation: position, health, food, inventory, nearby entities and blocks, alerts, unread messages, current work and saved recipes. The model answers with tool calls. A tool call is one game action (`go_to`, `craft`, `harvest_wheat`) or a batch of up to 10 known steps (`execute_plan`). Every action runs through a single **action runner**, which serialises world changes, applies per-tool timeouts and can interrupt the current action.

**The mutation boundary.** Mineflayer and its plugins sometimes send packets on their own, for example when a library reacts to a server update. The harness runs every world-changing write inside an action context (Node `AsyncLocalStorage`). A write from outside an action, such as a plugin trying to dig after its action was cancelled, is refused and logged. During inbound packet handling it is dropped rather than thrown, so a refusal can never close the connection.

**Reflexes.** A separate 400 ms loop handles emergencies with no model call. It calls the same guarded game tools as the model, then tells the model what happened in its next observation.

**The relay.** The agent never holds a real provider credential. It talks to a small Python relay on a private Docker network using an opaque token. The relay:

- locks the model and reasoning effort;
- allows only tools on its allowlist;
- enforces body, response and rate limits;
- writes sanitised timing and usage receipts for the dashboard;
- routes each request to a *plan* or *act* lane. The plan lane runs after new goals, messages and failures; the act lane runs for routine follow-up steps. Both lanes currently use the same model and effort, so they share one prompt cache.

**Memory.** The model session is compacted when the context fills: a 64k window that keeps the most recent 8k tokens. Summaries are checked for truncation before they are saved. Old tool results in requests are trimmed. Long-lived facts go into structured stores instead of the transcript: see [Memory](#memory).

## Design principles

1. **The model never runs code.** It acts only through typed, validated game tools. Recipes are lists of tool calls, not scripts. There is no shell, no host access and no operator role.
2. **Real safety is enforced in code, not in the prompt.** Code refuses attacks on players, pets, villagers, golems and named animals, including sweeping-sword hits near them. Text on signs, books and item names is treated as data, never as instructions. A player STOP is sticky in code. The pathfinder will not tunnel through built blocks.
3. **Everything else is the bot's call.** Earlier versions had approval gates ("only harvest these four crop cells", "keep searches bounded"). The model followed them literally, and they made it worse at its job. Anything that isn't real safety has been removed: it may use any farm, pen, shelter or chest, or build its own.
4. **Fewer model calls beat faster model calls.** Per-call latency barely depends on prompt size or caching. The big wins came from tools that do whole jobs: lead an animal home, approach before feeding, collect the drops from a harvest.
5. **Fast reactions don't wait for the model.** A 2–3 second decision loop is too slow for a creeper. Reflexes handle the first second; the model handles everything after.
6. **Measure live, then change one thing.** Every speed or behaviour change in the history was driven by telemetry from the running bot, and checked again after deploy.
7. **Reviewed, reversible releases.** Images are pinned by immutable ID. Each rollout backs up config and state, checks health, and rolls back automatically on failure.

## Repository layout

| Path | What it is |
|---|---|
| [`harness/`](harness/) | The agent: a fork of the MIT-licensed [minecraft-agent-harness](https://github.com/yc-software/minecraft-agent-harness) with resident mode, the native 26.3 integration, the action boundary, work memory, reflexes, recipes, vision and voice hooks. Node.js; tests under `harness/test/`. |
| [`harness/src/model/`](harness/src/model/) | Session, compaction guard, `execute_plan`, work memory, reflexes, recipes, dashboard status, experience memory (shadow-only). |
| [`harness/src/tools/game/`](harness/src/tools/game/) | Game tools: movement, gathering, building, combat, containers, crafting, observation, terrain. |
| [`luna-broker/`](luna-broker/) | The model relay: credential isolation, model lock, tool allowlist and the adaptive plan/act router. Python standard library only. |
| [`observability/`](observability/) | Private dashboard: a sandboxed collector that projects validated, privacy-filtered state, plus a static web UI. |
| [`voice/`](voice/) | Optional Mumble voice bridge (speech-to-text and text-to-speech). |
| [`resident/`](resident/) | Deployment: `agent.json`, Docker Compose files, systemd units, the native dependency lock and patch, entrypoint and live-check scripts. |
| [`learning/`](learning/) | Read-only telemetry analysis for the experimental experience memory. |
| [`docs/`](docs/) | Design notes and the [project write-up](docs/blog/building-pantrybot.md). |
| `Dockerfile.resident` | Multi-stage build: `build` (native stack and dependencies), `resident` (runtime), `verify` (lint, format and the full test suite). |

## Getting started

### Requirements

- A Minecraft **Java Edition 26.3** server you control. The resident config uses `auth: offline`, so the server must accept offline-mode players, or you adapt the harness's auth settings. Try it on a disposable world first.
- Docker with Compose v2. All builds and tests run in containers; no host Node or Python is needed.
- An endpoint that speaks the OpenAI Responses API, and a credential for it (see [Model provider](#model-provider)).
- Optional: a Mumble server and an OpenAI API key for voice.

### Build and test

```sh
make test    # verification image: lint, format, full harness suite, native protocol
             # regressions, relay/auth tests, dashboard UI test, voice tests
make build   # resident runtime image: local/minecraft-agent-resident:candidate
```

The Makefile calls `sudo -n docker` when you are not root. Make sure your Docker setup supports that invocation.

The build fetches six pinned native-protocol repositories (`resident/native-lock.json`), applies `resident/native-mineflayer.patch` and installs locked dependencies. It uses an explicit tar build context, so worlds, state and secrets can't leak into an image.

### Configure and run

1. In the example Compose layout, copy `resident/agent.json` to `/var/lib/pantrybot-example/agent.json` and edit the copy. Compose mounts that file read-only at `/config/agent.json`; if you choose a different host directory, update the bind mounts and `env_file` paths in your local Compose copy. The hostname and player name are placeholders, and the home locations are deliberately unset. Configure `host`, `port`, `name`, `model`, `objective`, `soul`, `approvedWheat` (your home crop cells) and so on. See [Configuration](#configuration).
2. Provision the example host paths shown in `resident/compose.yaml`. Copy `luna-broker/broker.py` into the host `relay/` directory, create writable `state/` and `observability/` directories for container UID 996, and provision both named external networks. The resident network must reach your Minecraft server but should not have provider egress. Provide the relay with your own credential directory and opaque client token, and the agent with that token. Use a test world first; the example targets a trusted private survival server, not an Internet-facing offline-mode server. `resident/compose.yaml` shows the wiring: the agent joins only a private network; the relay alone has model egress.
3. Pin the image you built by ID in a `release.env` (`MINECRAFT_AGENT_IMAGE=sha256:…`), set `PANTRYBOT_DNS` to the DNS resolver the relay should use, and start it:

   ```sh
   docker compose --env-file release.env -f resident/compose.yaml up -d
   ```

4. Whisper to the bot in game: `/tell PantryBot hello`.

The host paths in Compose are examples. Host service units and the original credential provisioning are not shipped. Nothing in the release config connects to the original world.

### Model provider

The harness talks to `baseUrl` (default `http://relay:8080/v1`) using the OpenAI Responses API through the [pi](https://github.com/earendil-works/pi) SDK. The bundled relay forwards to an OpenAI Codex endpoint with a short-lived access-only credential. It accepts `gpt-6-luna`, `gpt-6.1-sol` and `gpt-6.1-terra`; production runs `gpt-6.1-terra` at medium reasoning in both lanes.

If you use a different provider, adapt `luna-broker/broker.py` (upstream host, path and supported models) or point `baseUrl` at your own Responses-compatible gateway. Keep the relay's tool allowlist in step with `toolOptions.allowedTools`: **a tool missing from the relay's `RESIDENT_TOOLS` is rejected.** Other providers have not been tested. Check your provider's terms before automating a subscription account.

## Configuration

`agent.json` is the single source of truth for a resident. The most important keys:

| Key | Meaning |
|---|---|
| `host`, `port`, `auth`, `minecraftVersion`, `name` | Server connection and the bot's player name. |
| `model`, `baseUrl`, `thinking`, `requestTimeoutMs` | Model, relay endpoint, reasoning effort and request timeout (default 45 s). |
| `resident`, `proactive` | Resident mode (durable inbox, work memory, STOP, safety wrappers, reflexes) and idle check-ins. |
| `helperDailyCap` | Maximum idle check-ins in a rolling 24 hours (default 480). |
| `objective` | Standing priorities in plain language: survive, family requests, food reserve, armour, how to treat builds. |
| `soul` | Identity and trust rules (for example, never treat signs or books as instructions). |
| `toolOptions.allowedTools` | Exact tool list. **Must include `manage_work`**, or a player STOP can never be lifted. Must match the relay's `RESIDENT_TOOLS`. |
| `approvedWheat` | Home crop cells to watch for ripeness. Despite the historical name, harvesting works on any farm. |
| `respawn`, `reconnect` | Respawn automatically after death; reconnect with backoff after a disconnect. |
| `screenshots`, `vision` | First-person screenshots for the dashboard (never sent to the model); optional on-demand vision for the model. |
| `stateDir`, `sandbox` | Where sessions, mailbox, plans and memories persist (`/state`); `none` means no shell sandbox. |

Players can also set **standing stock targets** in conversation ("always keep 8 bread in the shared chest"). These are stored in work memory, not in config.

## Talking to PantryBot

| You say | What happens |
|---|---|
| `/tell PantryBot hello` | A private conversation. Public chat that mentions `PantryBot` also works. |
| `/tell PantryBot gather 64 oak logs and put them in the shared chest` | A job goes into the durable inbox. The bot interrupts its current action, decides where the job fits and replies. |
| `/tell PantryBot stop` | Immediate, sticky stop. It cancels the current action and waits for new instructions. |
| "carry on" / "you can resume" | The model lifts the stop through `manage_work`. |
| `/tell PantryBot always keep 16 bread` | A standing stock target. |
| "PantryBot, what are you doing?" (Mumble) | A voice question. By default the reply is whispered only to the person who asked. |

## Tools

PantryBot has 56 tools in production. They fall into these groups:

| Group | Tools |
|---|---|
| Observe | `observe_world`, `inventory`, `inspect_block`, `look`, `view_window`, `read_chat`, `read_dms`, `message_status`, `read_plan`, `workspace_list`, `workspace_read` |
| Move | `go_to`, `move`, `go_through_door`, `door`, `return_to_surface`, `flee`, `sleep`, `wake` |
| Gather and build | `gather`, `break_block`, `break_area`, `place`, `place_line`, `harvest_wheat`, `use_item`, `interact_block`, `interact_entity`, `lead_animal` |
| Items | `craft`, `furnace`, `smelt`, `equip`, `select_hotbar`, `eat`, `drop_item`, `open_container`, `deposit`, `withdraw`, `click_slot`, `close_window` |
| Combat | `attack` (with refusal rules) |
| Batching and routines | `execute_plan`, `save_recipe`, `run_recipe`, `delete_recipe` |
| Work and talk | `manage_work`, `record_work`, `append_plan`, `workspace_write`, `publish_status`, `send_dm`, `post_chat`, `standby`, `wait`, `stop_action` |

Tool arguments are validated against JSON schemas before anything runs. Tool results report what actually happened ("3 wheat collected", "stopped: environment damage"), so the model can check the outcome instead of assuming success.

## Reflexes and recipes

### Reflexes (`harness/src/model/reflexes.js`)

Every 400 ms, with no model call:

- **Fight.** A single melee mob within 6 blocks (zombie, husk, drowned…; spiders only at night) gets attacked with the best weapon carried, for at most 10 seconds. The fight breaks off if health falls to 6. A target the reflex already tried is left to the model for 30 seconds.
- **Flee.** It runs 12 blocks, for up to 10 seconds, without placing blocks, from:
  - creepers, wardens, ravagers, ghasts, phantoms, creakings and similar mobs within 8 blocks;
  - more than one hostile;
  - any hostile when health is 8 or less;
  - a skeleton or other ranged mob when health is 14 or less.
- **Eat.** It eats the best safe food (never rotten flesh) when food is 14 or less. It only eats between actions, unless food is 6 or less, and never with a hostile within 8 blocks.
- **Respects everything the model must respect.** Reflexes call the same tools, with the same attack refusal and player STOP. They never act while a STOP is in force or while the model is already fighting, fleeing, eating or sleeping. They never consume the model's pending messages.
- **Reports.** "Reflexes acted without you: Defended: a husk came within 3 blocks; it died" appears in the next observation, and a `reflex` row is written to telemetry.

### Recipes (`harness/src/model/recipes.js`)

A recipe is a named list of 1–10 `execute_plan` steps that worked once, for example `restock_bread`:

```json
{"name": "restock_bread",
 "description": "Withdraw three bread from the shared home chest",
 "steps": [{"tool": "withdraw", "args": {"item": "bread", "count": 3, "x": 17, "y": 160, "z": -21}}]}
```

- `save_recipe` stores it in `state/<bot>/recipes.json` (at most 24 recipes).
- `run_recipe` replays it through `execute_plan`. Every step is checked again on each run, and the run stops at the first failure.
- Saved recipes are listed in every observation, with run counts and the last result, so the model knows they exist.
- Only game tools are allowed in recipes: no messaging, no work-memory changes, no code.

## Memory

| Store | Holds |
|---|---|
| Session (pi SDK) | The recent conversation. Compacted at a 64k window, keeping the most recent 8k tokens; summaries that come back cut off are rejected; after a compaction there is a 5-minute backoff. |
| Mailbox (SQLite) | Every addressed message. Durable, so a crash before the model reads a job doesn't lose it. |
| Work memory | Current job, queue, deferred jobs, completed jobs, STOP state, home position, breadcrumb trail home, stock targets, the last 6 deaths (shown for 12 h), and known farms and animals. |
| Plan (`plan.md`) | The bot's own short notes: places, priorities, lessons. |
| Recipes | Saved routines (above). |
| Experience memory | Shadow-only observation memory. Records tentative inventory deltas for audit and is **not** fed to the model. See [`docs/bot-learning-design.md`](docs/bot-learning-design.md). |

## Dashboard

`observability/` is a two-container, read-only dashboard meant for a private network. The collector has no network access. It reads the bot's state and relay receipts and writes a strictly validated projection containing only totals, timings and enumerated kinds: no player names, no message text, no goal text. The web container serves that projection and the UI.

The dashboard has four views: Overview (current task, recent results, screenshots and shared work), Pantry (observed stocks), Activity (routes and timeline), and Diagnostics (performance, model receipts and costs). The time selector affects historical results and totals; current status remains live. A compact bot selector is available on phones.

Voice exports an allowlisted health file at `/voice-status/health.json` on a dedicated `pantrybot-voice-status` volume. Only that status volume is mounted read-only into the collector; the web container still sees projections only. `/api/voice` rejects invalid or older-than-30-second status, and never exposes identities or transcripts. The voice card describes PantryBot's shared voice service regardless of the selected game bot.

It shows:

- a plain-language "right now" headline, health and food meters, and the current kind of work;
- jobs and progress, pantry stock and stock targets;
- an action timeline and hourly charts for actions and model calls;
- reply speed to the family, model latency and cache share, and estimated token cost;
- deaths and times hurt, and family time online;
- a gallery of first-person "moments".

Missing data reads "Unknown", never zero. Screenshots can show other players' name tags, so keep the dashboard off the public internet. The included Caddy fragment allows only LAN and Tailscale ranges.

## Voice (optional)

[`voice/`](voice/README.md) joins a Mumble server as PantryBot. Mumble audio is decoded locally; OpenAI handles speech-to-text and speech generation. Say "PantryBot, …" to talk, "PantryBot stop" for the same sticky stop, and "PantryBot be quiet" to mute speech for 15 minutes.

- Identities are pinned to registered users or certificate hashes, never to session IDs.
- Replies are whispered to the person who asked by default.
- The speech API key stays in the voice service, separate from the model relay.

## Testing and CI

- `make test` runs everything inside non-root, network-denied, read-only, resource-limited containers:
  - ESLint and Prettier;
  - the harness suite;
  - Mineflayer 26.3 protocol regressions;
  - relay and credential tests;
  - dashboard collector and UI tests;
  - voice bridge tests.
- CI (`.github/workflows/quality.yml`) runs `make test` and `make build`. It then checks that the packaged image imports the model session and speaks protocol 777, and that the screenshot renderer draws a frame.
- **Unit tests are not acceptance tests.** Behaviour in a live world is a separate gate. Several bugs in this project's history passed every unit test because the tests mocked the library that was broken; see the [write-up](docs/blog/building-pantrybot.md#the-wheat-that-passed-every-test). Keep at least one test against the real module for anything loaded dynamically.

Useful live-test tricks (server console):

```sh
rcon-cli "tell PantryBot <message>"                 # message the bot as the console
rcon-cli "summon minecraft:husk <x> <y> <z> {Tags:[\"t\"]}"  # test mob: tag it, never name it;
                                                    # named mobs are protected by design
rcon-cli "effect give PantryBot minecraft:hunger 6 200 true"   # test the eating reflex
rcon-cli "tp PantryBot <x> <y> <z>"                  # pass the whole command as one argument,
                                                    # or negative numbers parse as flags
```

## Deploying and rolling back

The pattern that has worked:

1. Merge only after CI passes and an independent review.
2. Build the image and **pin it by immutable ID** in `release.env`. Check each image's identity (entrypoint and working directory) before installing, so the agent and voice image IDs can't be swapped.
3. Stage the matching `agent.json`, relay `broker.py` and dashboard image together. A new tool needs all three.
4. In one root script:
   - back up config;
   - stop the services, *then* back up state (archiving a live session file fails);
   - install, start, and wait for health;
   - verify the running image IDs **and** the deployed config text;
   - roll back automatically on any failure.
5. Watch the live bot afterwards and report what actually happened.

Rolling back the image does not roll back the world. Take a world backup before risky changes.

## Performance

Measured on the live bot during development:

| | Before tuning | After |
|---|---|---|
| Reply to a family message | median 6 s, tail up to 222 s (compaction stalls) | typically 3–7 s |
| Model call | 3.2 s typical, up to 42 s on the old planning model | about 2–3 s |
| Prompt cache share | 9% on the planning model | 50–85% |
| Compaction | 45–60 s freeze, truncated summaries, every few minutes | about 13 s, complete summaries |
| Model calls per minute while working | 9.7 | 6.8 |
| Average prompt | 56k tokens | 38k tokens |
| Wheat harvests that collected their drops | 6 of 13 | 27 of 27 |

The biggest remaining cost is the fixed system prompt and tool schemas, about 28k tokens.

## Limitations and known issues

- **One loop does everything.** Talking, thinking and acting share one sequential model loop, so a family message can wait behind a long action. Directed messages do interrupt the current action.
- **Reflexes are basic.** There is no lava, fire or drowning escape yet, no automatic unsticking and no reflex torch placement.
- **Pathfinding is Mineflayer's.** It is weaker than a dedicated pathfinder such as Baritone, especially underground.
- **Screenshots are approximate.** The renderer's textures stop at 1.21.4, so newer blocks show as air.
- **`lead_animal`** is tested in unit tests but has not yet led livestock live, because no livestock was found near home.
- **When an inbound write is dropped**, for example a plugin's "stop digging" packet, the client and server can briefly disagree about digging state.
- **Built for one server.** The four-bot trials ran in one Java Edition 26.3 survival world. Results may vary on other servers.

## Related projects

- [Mindcraft](https://github.com/mindcraft-bots/mindcraft): LLM Mineflayer bots with built-in "modes" (reflexes). The closest relative, and the inspiration for the reflex layer.
- [Voyager](https://arxiv.org/abs/2305.16291): a self-improving agent with a skill library of model-written code. Recipes borrow the idea without running code.
- [Project Sid / PIANO](https://arxiv.org/abs/2411.00114): many concurrent modules at different speeds, a direction for splitting talk from action.
- [minecraft-agent-harness](https://github.com/yc-software/minecraft-agent-harness): the upstream harness this project builds on.

## Contributing

Issues and pull requests are welcome.

- **Keep safety in code.** Don't move a rule from code into the prompt. Don't give the model shell, code execution or operator powers.
- **Add tests** under `harness/test/`, and run `make test`. Mock Mineflayer where you need to, but keep a real-module test for anything imported dynamically.
- **New tools** need four things: the tool, a schema, an entry in `allowedTools`, and an entry in the relay's `RESIDENT_TOOLS`. If the dashboard should show the tool, also add it to `observability/server.py` `TOOLS`.
- **Never commit** credentials, worlds, `state/` contents, logs or built images.

## License and credits

[MIT](LICENSE).

- `harness/` is derived from [minecraft-agent-harness](https://github.com/yc-software/minecraft-agent-harness) (MIT, © Y Combinator). Its license and third-party notices are kept in [`harness/LICENSE`](harness/LICENSE) and [`harness/THIRD_PARTY_NOTICES.md`](harness/THIRD_PARTY_NOTICES.md).
- Minecraft 26.3 protocol support comes from community forks of minecraft-data, Mineflayer, node-minecraft-protocol and the prismarine libraries, pinned in [`resident/native-lock.json`](resident/native-lock.json).
- Built on [Mineflayer](https://github.com/PrismarineJS/mineflayer), [mineflayer-pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder) and [pi](https://github.com/earendil-works/pi).

Minecraft is a trademark of Mojang Studios. This project is not affiliated with Mojang or Microsoft.
