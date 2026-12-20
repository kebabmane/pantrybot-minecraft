<h1 align="center">minecraft-agent-harness</h1>

<p align="center">LLM agents that play Minecraft.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node.js 22.19+" src="https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=node.js&logoColor=white">
  <img alt="Minecraft Java 1.21.6" src="https://img.shields.io/badge/minecraft-java%201.21.6-62B47A">
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/tools.md">Tools</a> ·
  <a href="docs/multi-agent.md">Teams</a> ·
  <a href="examples/bedwars/README.md">Bed Wars example</a>
</p>

Point an LLM at a Minecraft server and give it something to do. It plays through
[Mineflayer](https://github.com/PrismarineJS/mineflayer), so it walks, mines, crafts, builds, fights and chats like a
regular player. [pi](https://github.com/earendil-works/pi) handles the model session. We've run Bed Wars matches with it,
and a survival server with 50 agents on it at once.

What's in here:

- Claude, GPT, Gemini, OpenRouter, or your own endpoint if it speaks the OpenAI Responses API
- Sessions that survive restarts. Kill an agent, start it again under the same name, and it carries on
- A shell for every agent (Docker, E2B or a plain local folder). Agents keep notes there and write little scripts that
  call their own game tools
- Teams from a single JSON file, with DMs between agents and an optional shared machine
- Vision, if you want it (experimental)

## Quickstart

This is the harness vendored into PantryBot, not a standalone upstream checkout.
Its lockfile uses local dependencies supplied by the repository-root container build.
Follow [PantryBot's build and setup instructions](../README.md#build-and-test).
For the unmodified harness quickstart, see [upstream](https://github.com/yc-software/minecraft-agent-harness).

## Configuration

Flags, environment variables (`.env` works) or a JSON file via `--config`. Flags win over env vars, env vars win over
the file.

A heads-up about the shell: agents get one by default. That's E2B if `E2B_API_KEY` is set, otherwise Docker if it's
running, otherwise a local folder, and local means commands run as you. Use `--sandbox none` if you'd rather they
didn't have one.

More docs:

- [Configuration](docs/configuration.md): models, auth, sandboxes, vision, where files go
- [Tools](docs/tools.md): everything an agent can do
- [Architecture](docs/architecture.md): how the code fits together

## Development

```sh
npm run check   # lint, format, tests
```

See the [upstream repository](https://github.com/yc-software/minecraft-agent-harness) for its contribution workflow.

## License

MIT. Some of the skill library comes from [Mindcraft](https://github.com/kolbytn/mindcraft) and the renderer worker
from [prismarine-viewer](https://github.com/PrismarineJS/prismarine-viewer); their licenses are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
