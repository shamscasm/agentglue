# v2 decisions: reconciling the v1 developer brief with the cloud owner UX

Dated 15 December 2026. Branch work implements AgentGlue-Devin-Plan.md (cloud edition 1.1) against the reviewed baseline 2d49ea8.

## What changes and what stays

The v1 contract (CONTRACT.md) was written for a developer-operated, single-tenant-per-key product: one workspace, one owner key, bots connecting with token-in-URL MCP. The v1.1 plan redirects the product at non-technical owners of existing assistants: hosted multi-tenant cloud, human accounts through Google OIDC, pairing codes instead of exposed secrets, and evidence-honest delivery.

Decisions:

1. **v1 stays intact and additive v2 sits beside it.** The shared package stays frozen as a v1 constraint. New cross-cutting contracts (auth, connections, work, missions, events) live in the new `packages/protocol` workspace. Existing MCP tools, REST routes, the Store interface and owner-key auth keep passing their regression tests unchanged.
2. **Owner keys are legacy, not deleted.** Existing workspaces and owner-key sign-in keep working. The cloud path adds accounts beside them; legacy import happens only through the explicit claim flow in section 03.1.6. No existing row is rewritten without a migration record.
3. **The hub remains authoritative for state.** Sockets, bridges and provider callbacks are transports. Every piece of work is durable in D1 before any hint leaves. A transport acceptance never marks completion.
4. **Honest delivery over fast-looking delivery.** Labels distinguish automatic, waiting for pickup, next turn, scheduled and on request. Simulated fixtures are quarantined to tests and the offline demo, never shipped in production paths.
5. **No deployment, no live D1, no provider spending.** All verification runs against local D1 (wrangler --local / miniflare) and test fixtures. Real provider checks are documented as pending external checks with exact commands, not faked.
6. **Node version policy unchanged.** Baseline CI runs Node 22 while the repo contract references 26 and local dev runs v26. Baseline suite must pass on CI's version; no policy change in this branch.
7. **Multi-tenancy reuses per-workspace isolation.** The existing workspace-scoped rows plus per-workspace Durable Objects stay the isolation unit. Tenant boundaries are enforced in a centralized requireWorkspaceContext, never by body-provided identifiers.
8. **Em dash rule, ESM .js imports, strict TS, Zod, npm workspaces, HubError envelope all remain binding** per CONTRACT.md and the no-long-dashes rule.
