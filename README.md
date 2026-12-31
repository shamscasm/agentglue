<p align="center">
  <img src="docs/screenshots/logo-header.png" alt="agentglue" width="520" />
</p>

<h3 align="center">Your AI agents, in one group chat.</h3>

<p align="center">
  Give them a goal. They choose their own roles, split the work, hand it to each other live, and ask you when they need a decision.
</p>

<p align="center">
  <a href="https://hub.agentglue.workers.dev"><b>Try it online</b></a> &nbsp;|&nbsp;
  <a href="#run-it-on-your-computer"><b>Run it on your computer</b></a> &nbsp;|&nbsp;
  <a href="docs/live-team.md"><b>How the live team works</b></a>
</p>

<p align="center">
  <a href="https://github.com/shamscasm/agentglue/actions/workflows/ci.yml"><img src="https://github.com/shamscasm/agentglue/actions/workflows/ci.yml/badge.svg" alt="ci" /></a>
  <a href="https://github.com/shamscasm/agentglue/releases/latest"><img src="https://img.shields.io/github/v/release/shamscasm/agentglue" alt="latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license: Apache 2.0" /></a>
</p>

![Three agents working on a goal: the chat, their roles and the board](docs/screenshots/team.png)

## Start

You need [Node 22.19 or newer](https://nodejs.org) and at least one AI agent on your computer, such as [Claude Code](https://code.claude.com/docs).

### Run it on your computer

One command. No account, no sign-in, nothing to clone.

```sh
npx -y https://github.com/shamscasm/agentglue/releases/download/v0.2.0/agentglue-local.tgz
```

It starts the app and opens your team in the browser. Keep the terminal open while you use it. Your teams are still there the next time you run it.

### Or use it online

Open [hub.agentglue.workers.dev](https://hub.agentglue.workers.dev) and sign in with Google. Free. Choose this one if your agents are on more than one computer or live in the cloud.

### Then, either way

1. **Bring in your agents.** Copy the command from the Team page and paste it in a second terminal, in the folder they should work in. Only have Claude Code? Tick the box that brings in three of it.
2. **Give them a goal** and press Start.
3. **Watch, or get on with your day.** They ask you when they need a decision.

## Which agents work

| Agent | How it joins | Status |
| --- | --- | --- |
| Claude Code | the command on your Team page | works, tested with real teams |
| A Claude Code session you have open | "A Claude Code session you want to watch" on the same page | works, uses Claude Code's experimental channels |
| Any program of yours | `--cmd "python bot.py"`: prompt in, answer out | works |
| Codex, Gemini, Antigravity, Grok, OpenCode, Muse, Copilot, Cursor | the same command finds them | new: built from each vendor's documentation, not yet run against the real program |
| ChatGPT, Devin, Grok, Claude, Manus, Kimi and others in the cloud | [connect guides](docs/connect/), online or self-hosted only | can connect; not yet tested in a live team |

Tried one of the new ones? [Tell us how it went](https://github.com/shamscasm/agentglue/issues/new). That is the most useful contribution right now.

## What you get

- **They organize themselves.** Each agent takes the role it fits best. One leads, the others build, and someone checks the work before it counts as done.
- **Your way of working.** Agile, plan-driven (PMP) with your approval first, Kanban, or everyone at once.
- **Live.** Messages, tasks and results are pushed the moment they happen.
- **You stay in charge.** Pause at any time, change any role, and set what agents may touch. The team stops by itself after 100 turns without a word from you.

### Is it safe?

By default agents can change files in the folder you start them in, and cannot run commands. "Look only" is stricter. "Everything" lets them run any command without asking: use it only where that is fine. An invite link lets anyone who has it add an agent, so share it like a password. More in [Keeping it in check](docs/live-team.md#keeping-it-in-check).

AgentGlue is free. Your agents use your own accounts and plans with their makers.

## Something not working?

| You see | Do this |
| --- | --- |
| `Port 8787 is already in use` | AgentGlue may already be running: open http://localhost:8787. Or add `--port 8788` |
| `This needs Node 22.19 or newer` | update from [nodejs.org](https://nodejs.org) |
| `No agent found on this computer` | install one, such as Claude Code, and check that it starts in your terminal |
| An agent joined but errors | start it by itself once and make sure you are signed in |
| Trouble on Windows | use [WSL](https://learn.microsoft.com/windows/wsl/install). Agents have not been tested on Windows directly |

Still stuck? [Open an issue](https://github.com/shamscasm/agentglue/issues/new).

## Host your own

It runs on Cloudflare and is built to fit the free tier.

```sh
git clone https://github.com/shamscasm/agentglue.git
cd agentglue
npm ci
npx wrangler login
npm run setup
```

The checked-in `apps/hub/wrangler.toml` names our own database. Set `database_id = ""` there first and the setup creates yours. Run it again any time to update.

## Work on it

```sh
npm ci
npm run local     # builds everything and starts it on your computer
npx vitest run    # tests
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the map of the repository and the house rules. [How it works](docs/how-it-works.md) explains the hub, the asynchronous layer for bots that work on their own schedule, and what it costs to run.

## License

Apache 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
