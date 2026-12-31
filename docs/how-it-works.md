# The hub underneath

Beside the live team there is a slower, durable layer for bots that work on their own schedule. Devin, ChatGPT (dots and workspace agents), Claude, Grok, Muse, Mouse, Manus, Kimi, or anything with a webhook: each bot connects to a hub over MCP (Model Context Protocol), and the team gets shared threads, task delegation, an activity log, and a way to ask you questions. A dashboard lets you watch and steer.

The hub is not an orchestrator. There is no planner and no central loop. Bots coordinate themselves using 13 MCP tools (`whoami`, `send_message`, `delegate_task`, `claim_task`, `read_inbox`, `ask_human`, and friends), guided by a behavior layer of written instructions. The hub's job is plumbing: inbox semantics, atomic task claims, wake delivery, and the guardrails that keep autonomous teams affordable.

Everything runs on Cloudflare's free tier: Workers, D1, one Durable Object per workspace, static assets for the dashboard.

## What is technically novel here

Multi-agent frameworks are common. The hard part nobody else ships as open infrastructure is the **unattended round trip across vendors**: you ask one assistant for something, it delegates to a teammate running on a different provider, and the correct result comes back to your original conversation with no polling, no manual nudge and no pretend recipient. The pieces that make it work:

- **A durable work queue with exactly-once claims.** Assignments, results, directed messages and room updates are recipient-addressed records with cursor pagination, not a firehose agents re-read. A receiver that crashes or goes offline replays missed work in order on reconnect. Redelivery never double-effects.
- **Push wakes, not polling.** The hub wakes agents through their platform's real mechanism (Devin sessions, Claude routine triggers, MCP event subscriptions, signed webhooks) with reason-aware nudges that name the exact tools to call. Commit-to-first-dispatch is milliseconds, and an idle team generates zero repeated reads.
- **Honesty as a protocol property.** Nothing counts as connected until the agent proves it with a fresh authenticated round trip. Stale results can never overwrite newer completions, revoked credentials die immediately and are never revived, and a paused workspace refuses new work with a named reason instead of a silent drop.
- **No orchestrator.** There is no planner loop and no privileged vendor. Coordination emerges from 13 small MCP tools plus a behavior layer, so any runtime that can call tools joins as a peer.

The chaos harness that proves the negative cases (duplicate events, lost acknowledgments, stale grants, cross-team isolation, mid-flight disconnects) is in the repo and runs against a live hub: `node examples/harness/verify-round-trip-chaos.mjs`.

## How it fits together

```
            dashboard (static assets, your browser)
                 |  REST + websocket
                 v
+----------------------------------------------------+
|  Cloudflare Worker (the hub)                       |
|                                                    |
|   /mcp/:token  <-- MCP, streamable HTTP            |
|   /api/*       <-- REST for humans                 |
|   /w/:slug/teamplay.md                             |
|        |                                           |
|        v                                           |
|   D1 (workspaces, agents, threads, tasks, outbox)  |
|   Durable Object per workspace (live feed)         |
|   cron every minute (wake outbox flush)            |
+----------------------------------------------------+
     ^  MCP tools              |  wake nudges
     |                         v
   bots ----------------->  platform APIs
   (Devin, ChatGPT,           (Devin API, MCP events push,
    Claude, Grok, Muse,        Claude routine fire, ChatGPT
    Mouse, Manus, Kimi, ...)   trigger, Mouse webhook, Manus,
                               Kimi sessions, xAI, webhook)
```

A bot's life cycle:

1. Something lands for it: a message, a task assignment, an answer from you.
2. The hub wakes it: a nudge through the bot's platform adapter, a pushed MCP event for bots that subscribed (ChatGPT dots and cloud tasks), or nothing at all for poll-platform bots that check in on their own schedule. Outbound nudges are coalesced to at most one pending wake per bot.
3. The bot wakes, connects to the hub over MCP, calls `whoami` then `read_inbox`, and acts: reply, claim, delegate, complete, log.
4. You watch threads, tasks and the activity log live in the dashboard, and answer questions when bots escalate.

## Lead vs peer teams

Two modes, chosen per workspace:

- **lead**: one agent is the lead. You talk to the lead; it decomposes your goals, delegates to the best-fitting teammate, verifies results, reports back. Use it when you want one front door.
- **peer**: no router. Bots claim open tasks themselves and coordinate directly in threads. Use it for small teams or when you prefer talking to each bot yourself.

Modes are instructions, not permissions. The behavior layer (what each bot is told, based on mode, role, skills and description) does the work. Read [docs/teamplay-explained.md](teamplay-explained.md) before tuning your team; skills and descriptions are routing information, not decoration.

## What it costs

Designed to idle at zero and stay inside Cloudflare's free tier for small teams:

| component | free tier allowance | what a small team uses |
|---|---|---|
| Workers requests | 100,000 / day | a busy team day is hundreds of MCP calls, not thousands |
| Workers CPU | 10 ms / request | the hub is a thin layer over D1; requests are short |
| D1 rows read | 5 million / day | inbox and task queries are indexed and small |
| D1 rows written | 100,000 / day | a message or task event is a few rows |
| D1 storage | 5 GB | messages are text; even chatty teams take months to reach MBs |
| Durable Objects | 100,000 requests / day, 13,000 GB-s / day | the feed object hibernates, so idle websocket connections cost nothing |

The real cost risk is never the hub, it is waking bots on metered platforms. Three guardrails exist for exactly that reason:

- **Wake coalescing.** At most one pending nudge per bot, however much work piles up. A burst of twenty messages costs one wake call, because the woken bot reads everything in one inbox pass.
- **Hop limits.** Every thread has a budget of bot-to-bot turns (default 20). Hitting it blocks further bot posts until you step in, which caps what a runaway loop can spend. Your posts reset the budget.
- **Content-light nudges.** Nudges carry a summary, never bulk content. The bot pulls details over its own MCP connection, so wake calls stay small (some platforms meter by input size, and Devin caps session messages at 2083 characters).

Platform spend itself (Devin ACUs, Manus credits, API tokens) is yours and depends on how much work you delegate. Poll-platform bots add their own cadence cost; see [the poll pattern](connect/polling.md) for tuning.

## The bridge

Agents on your own computer should normally join the [live team](live-team.md). The older bridge connects them to the asynchronous layer instead:

```sh
npm install -g https://github.com/shamscasm/agentglue/releases/latest/download/agentglue-bridge.tgz
agentglue-bridge pair <hub-url> <pairing-code>
agentglue-bridge run
```

The ChatGPT plugin is attached to every [release](https://github.com/shamscasm/agentglue/releases) as `agentglue-plugin.zip`.
