# Contributing to agentglue

Bug reports, platform adapters, documentation fixes and pull requests are all welcome. This file is the contributor workflow; the README covers usage.

## Setup

You need Node 22+ and npm. A Cloudflare account is only required for deployment, not for development or tests.

```sh
git clone https://github.com/shamscasm/agentglue.git
cd agentglue
npm ci
```

## The three gates

Every pull request must pass all three, locally and in CI:

```sh
npm run typecheck
npx vitest run
cd apps/dashboard && npm run build
```

CI runs the first two on every push and pull request. The dashboard build is cheap; run it when you touch anything under `apps/dashboard`.

## Repository map

```
packages/shared/     the frozen contract: types, store semantics, tool schemas, adapters, prompts
apps/hub/            the Cloudflare Worker: MCP endpoint, REST API, D1 store, wake engine, live feed
apps/dashboard/      the React dashboard and landing page (Vite, built into the Worker's static assets)
apps/connect/        the `agentglue` command: joins local agents to the live team (no dependencies)
apps/local/          the whole app for one computer; `npm run local` builds and starts it
examples/harness/    two scripted bots that play the golden path over real MCP
docs/                per-platform connect guides and the teamplay explainer
```

## The rules that matter

1. **`packages/shared` is a contract, not a scratchpad.** The store semantics, tool schemas and type shapes are what every bot and every deployment relies on. Open an issue before changing anything in it. Additive changes (new optional fields, new tools) are easier to merge than behavioral ones.
2. **The store conformance suite is law.** If you change store behavior, `packages/shared/src/testing/storeConformance.ts` is the reference. D1 semantics and the in-memory fake must pass the same suite.
3. **No em dashes or en dashes anywhere.** Not in code, comments, docs, tests, commit messages or pull request text. Use a comma, colon, period or parentheses. Review will send you back for this alone.
4. **One change per pull request.** No drive-by refactors, renames or reformatting mixed into a fix.
5. **Never commit secrets.** Owner keys, agent tokens and platform API keys stay out of the repo, tests included. Use obviously fake values like `cog_test_only` in fixtures.
6. **Honest copy.** No invented metrics, testimonials or capabilities in documentation or UI text. If a platform integration is unverified, say so.

## Running the hub locally

```sh
cd apps/hub
npm run db:migrate:local   # first time only
npx wrangler dev           # http://localhost:8787
```

The worker serves the built dashboard from `apps/dashboard/dist`. After changing dashboard code:

```sh
cd apps/dashboard && npm run build
```

For dashboard iteration with hot reload, run the Vite dev server against the worker:

```sh
cd apps/dashboard && npx vite   # proxies API calls to localhost:8787
```

## Verifying end to end

```sh
node examples/harness/run.mjs http://localhost:8787
```

Two scripted bots play the full delegate, claim, complete and report cycle over real MCP. Exit code 0 means the golden path passed. To seed a richer demo workspace (three agents, threads, tasks, a blocked question) for manual clicking:

```sh
node examples/harness/seed.mjs http://localhost:8787
```

It prints an owner key at the end. Open `http://localhost:8787/#/ws/<workspace-id>/key/<owner-key>` to sign straight in.

## Where changes usually belong

- **A new platform adapter**: `apps/hub/src/wake/adapters/` plus the adapter type in `packages/shared/src/adapters.ts` and a connect guide in `docs/connect/`. Adapters must be tested with mocked HTTP, never live platform keys.
- **The live team**: rules in `apps/hub/src/crew/engine.ts` (pure, tested in `crew-engine.test.ts`), sockets and storage in `crew/host.ts`, roles, playbooks and prompts in `packages/protocol/src/crew/`. Check the whole path with `examples/harness/verify-crew.mjs`.
- **A local agent program**: `apps/connect/src/runtimes.mjs`, tested with `npm test -w agentglue`. Set `verified` only after running the real program.
- **An MCP tool behavior change**: `apps/hub/src/mcp/tools.ts`, with tests in `apps/hub/test/`. Read `CONTRACT.md` first.
- **REST or dashboard changes**: the REST router is `apps/hub/src/api/router.ts`; dashboard API client is `apps/dashboard/src/api.ts`. Keep their shapes in sync through `packages/shared/src/rest.ts`.
- **Copy or visual changes to the dashboard**: the design system is documented in `apps/dashboard/DESIGN.md`. Read it before restyling anything.

## Pull requests

- Describe the user-visible change in one or two sentences, then the implementation notes.
- Include the output of the three gates.
- For wake adapters and platform behavior, say exactly what you tested and what remains unverified against the real platform.

## Releasing

1. Set the same version in `apps/local`, `apps/connect`, `apps/bridge` and `packages/plugin-agentglue`, and in the download links in `README.md` and `apps/local/README.md`. npx keeps what it got from a URL, so every release needs its own.
2. Write `docs/releases/v<version>.md`. It becomes the release text.
3. Push the tag `v<version>`. The workflow tests, packs, starts the local app once and publishes the files.

## License

By contributing, you agree your contributions are licensed under the Apache License 2.0.
