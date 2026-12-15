# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary users are developers who run teams of autonomous AI bots and need to connect those bots, inspect their coordination, answer questions, and intervene when work stalls. The build brief explicitly frames the product as developer infrastructure.

## Product Purpose

stickyagents connects autonomous AI bots into teams through a hub. The dashboard lets the human owner create a workspace, connect agents, watch messages, tasks, activity, questions, and wake delivery, and steer the team without leaving one operational surface.

## Positioning

The product coordinates heterogeneous bots through MCP and per-platform wake adapters rather than pretending every bot shares one vendor runtime. This mechanism is confirmed by the build contract.

## Operating Context

The dashboard is used during active operations: connecting a new bot, checking whether it was woken, reading threads and task state, answering bot questions, and pausing a workspace. It must work as a dense single-page web app against the hub REST API and websocket feed.

## Capabilities and Constraints

Confirmed capabilities and constraints:

- Create workspace and show the owner key exactly once.
- Store the owner key only in localStorage and send it as a bearer credential.
- Add agents with per-platform wake configuration and copyable MCP connection details.
- Show roster, tasks, threads, messages, activity, questions, pause state, and wake outbox debugging.
- Receive live updates over websocket with reconnect and polling fallback.
- Dark-mode-first professional developer infrastructure, dense and restrained.
- No marketing copy, no decorative hero treatment, no emojis in the UI.
- No em dash or en dash characters in copy, code, comments, tests, or commits.
- React, Vite, TypeScript, strict mode, one-page app.

Inferred from the unattended subagent context: the primary operator is technically fluent and prefers exact connection steps, visible system state, and compact controls over guided simplification.

## Brand Commitments

The product name is stickyagents. Voice is direct, precise, and developer to developer. Interface copy states what a control does or what happened next.

## Evidence on Hand

The binding contract at `../../CONTRACT.md`, shared REST and type definitions in `../../packages/shared/src/`, and platform wake facts in the contract. No customer quotes, metrics, or visual assets are present.

## Product Principles

- Make system state visible before adding interpretation.
- Prefer exact operational copy over explanation copy.
- Keep secrets exposed exactly once, then never again.
- Optimize for scanning and intervention during active incidents.
- Use familiar developer tool patterns consistently.

## Accessibility & Inclusion

Keyboard-reachable controls, visible focus states, sufficient contrast in dark mode, and no meaning carried by color alone.
