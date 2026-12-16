# v2 implementation status

Baseline commit: 2d49ea8 (reviewed). Local Node v26.13.1, CI Node 22. No deployment, no live D1, no provider spending. All verification local unless marked otherwise.

Legend: DONE = implemented and locally verified, WIP = in progress, BLOCKED = external dependency, PENDING = not started.

## Tickets

| Ticket | State | Evidence |
|---|---|---|
| 00 Baseline | DONE | golden path 0.3s local vs test worker, self-cleanup confirmed; production and unknown remote hosts refused (harness exits 2); wrangler.test.toml isolated config; v1 fixture seeds through real routes |
| 01 Evidence | PENDING | |
| 02 Return path | PENDING | |
| 03 Delivery | PENDING | |
| 03A Automatic transport | PENDING | |
| 04 No-key onboarding | PENDING | |
| 04A Cloud accounts | PENDING | |
| 05 Dashboard | PENDING | |
| 05A First run | PENDING | |
| 06 Real clients | PENDING | |
| 07 Local sessions | PENDING | |
| 08 Missions | PENDING | |
| 09 Repeat | PENDING | |

## External checks pending (cannot run locally)

- Real Google OIDC sign-in through staging identity provider (needs deployed staging + OAuth client).
- Real provider pickup matrices: ChatGPT, Muse, Devin (need consenting owner accounts, consume metered compute).
- Cloudflare Workers OAuth Provider library behavior on a real deployment.

## Decisions log

- v1 frozen, additive v2 in packages/protocol. See docs/v2/decisions.md.
- Remote migrate script target corrected to hub (was agentglue, mismatched the binding). Not executed.

## Work log

### ticket 00, 15 Dec 2026
- commands: `npx wrangler d1 migrations apply DB --local --config wrangler.test.toml` (23+5 commands ok), `wrangler dev --config wrangler.test.toml --port 8788`, `node examples/harness/run.mjs http://localhost:8788`
- evidence: PASS 0.3s, workspace self-deleted; `node examples/harness/run.mjs https://hub.agentglue.workers.dev` refused with exit 2 before any writes
- files: apps/hub/wrangler.test.toml, apps/hub/package.json scripts, examples/harness/run.mjs allowlist, examples/harness/fixtures/v1-populated.mjs, docs/v2/{decisions,status}.md, apps/dashboard/public/photos/agentglue-sky.png (extracted from approved HTML)
- risks: none open
