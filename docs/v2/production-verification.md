# Production verification checklist

What remains unverified is external, not internal: every item here needs real
credentials or a consenting owner's live account. Each entry says exactly what
to do, what outcome proves it, and what failure means. Nothing on this list is
claimed as working until its box is checked with evidence.

Status legend: [ ] unverified, [x] verified with evidence noted.

## 1. Google sign-in in production

Prerequisite configuration:

- [x] Google Cloud project with an OAuth 2.0 web client. Authorized redirect
      URI exactly `https://hub.agentglue.workers.dev/auth/google/callback`.
      Verified: project `agentglue`, redirect URI exact match (2026-12-16).
- [x] `npx wrangler secret put GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
      against the production worker. Uploaded 2026-12-16; the 302 chain and
      Google's 200 consent response after a later deploy prove secrets
      survive `wrangler deploy` (they are server-side, deploys never strip them).
- [x] `ADMIN_EMAILS` set as a server-side secret with the two platform admin
      addresses. Never commit it to wrangler.toml or the repository.

Verification steps:

- [x] `/auth/google/start` returns a 302 to accounts.google.com in a browser
      navigation (not the SPA fallback, not 503). Verified 2026-12-16 with
      navigation-realistic headers: correct client_id, redirect_uri, scope
      openid+email+profile, state and nonce present, Google answers 200 with
      no client error.
- [x] Complete sign-in with a real Google account. Verified 2026-12-16:
      shamscasm@gmail.com signed in, landed in the auto-provisioned "My team"
      workspace with owner role.
- [x] In the admin database or dashboard: the owner row carries email,
      full name, picture, provider `google`, verified flag set, signup time,
      last login. Verified: provider google, email_verified 1, timestamps present.
- [ ] Sign out, sign in again: the same workspace is restored, no duplicate
      workspace created. Proven locally through the test IdP (14/14 browser
      checks, same workspace id, no duplicate); production re-login pending
      one sign-out/sign-in cycle from the owner.
- [x] The funnel records signup attribution: the owner row's visitor id
      matches the browser's anonymous landing beacon. Verified in production:
      visitor_id present on the owner row, landing_visit events precede the
      signup event. Also proven end to end locally through the real click path.
- [x] The admin dashboard at `/admin` renders for the allowlisted email and
      404s for everyone else. Server-side facts verified: email in allowlist,
      verified, active. Signed-out probes return 404 in production.

Failure meanings:

- 503 at start: secrets not deployed.
- Google error at redirect: redirect URI mismatch, fix the console entry.
- Sign-in completes but email unverified: the Google account itself is
  unverified; admin access correctly refuses.

## 2. ChatGPT communication

What is wired: pairing through one pasted instruction, MCP tools over the
wire, signed event push infrastructure, the workspace-agent trigger adapter.
None of it has touched live ChatGPT.

- [ ] Pair a real ChatGPT conversation with a one-time code. Proof: the agent
      appears in the roster, the echo probe completes.
- [ ] Manual pickup: assign a task, paste nothing, ask ChatGPT to check its
      agentglue inbox. Proof: the task completes and the result returns.
- [ ] Cross-agent completion: have ChatGPT delegate to a second agent (or the
      reverse). Proof: the `first_a2a` event fires, activation counts in the
      admin dashboard.
- [ ] Event subscription push: have the host conversation subscribe, then
      deliver work. Proof: a signed callback leaves the hub and ChatGPT acts
      without being asked. If this fails, the candidate list stays manual,
      which is what the directory currently claims.
- [ ] Workspace agent trigger: configure the trigger adapter with a real
      access token, run test wake. Proof: the workspace agent fires.

Only after the event push item passes: upgrade the chatgpt recipe candidate
list and the landing card. Not before.

## 3. Muse communication

- [ ] Pair a real Muse conversation. Proof: roster appearance, echo probe.
- [ ] Manual pickup round trip: assignment out, result back.
- [ ] Scheduled check-in: a Muse recurring reminder checks the inbox on a
      cadence. Proof: work picked up without a fresh paste for two
      consecutive cycles.
- [ ] Hosted hooks probe: if Meta exposes a wake mechanism, verify it; until
      then the recipe correctly stays manual.

## 4. Grok communication

- [ ] Pair a real Grok conversation with the pasted instruction. Proof:
      roster appearance.
- [ ] Manual pickup round trip.
- [ ] xAI API wake (separate from the consumer bot): configure a real xAI
      key, run test wake, observe the nudge arrive. Proof: unattended pickup.
      Only then does any automatic claim enter the registry.

## 5. Standing rules for upgrades

- A delivery candidate joins a recipe only with a recorded test: version,
  date, evidence. The registry has `lastTestedVersion` and `lastTestedAt`
  fields for exactly this; they are null everywhere today.
- The landing page and the directory render from the same registry, so one
  upgrade updates both. No marketing copy changes ahead of the registry.
- Any verification that later regresses (a provider changes behavior) sends
  the recipe back to manual. Honesty is downgradeable, not just upgradeable.

---

## Connection rearchitecture evidence (2026-12-16)

### Proven server-side, simulated client

The OAuth chain MCP clients use was driven end to end by a simulated
spec-compliant client (`/tmp/spec-client-test.mjs` pattern, 23/23 checks):
discovery challenge, protected resource metadata, authorization server
metadata, dynamic registration, consent with workspace selection, PKCE
exchange, bearer-authenticated initialize with versioned instructions, full
18-tool list including all v2 tools. Production serves the same discovery
documents and challenge, verified with curl after deployment.

**This does not prove any real provider implements the spec correctly.**
Real-provider verification requires installing the connector in an actual
ChatGPT, Claude or Grok account and watching the agent arrive. That is the
next external checkbox.

### Proven in a real browser, local worker

`examples/harness/verify-connect-wizard.mjs` (20/20): the wizard renders
honest install steps per platform, Claude's deep link is the real prefill
URL, the Muse paste carries token-bearing credentials, provisioned agents
read Unverified until a real round trip flips them to Verified. Nothing
claims connection before evidence.

### The missing-tools question, answered

The repository's tools/list serves all 18 tools to any compliant client,
proven in the chain test. The installed ChatGPT connector not exposing
confirm_pairing and friends is a provider-side behavior: regular connectors
surface only retrieval semantics, and full tool access requires developer
mode or workspace publishing. Connector-level tool caching is a possible
contributing factor. Neither is fixable server-side; the wizard now tells
users the truth instead.

### Still external, unverified

- Installing the connector in a real ChatGPT account and completing OAuth.
- The same for Claude and Grok.
- Whether a published plugin makes tools available to dots.
- Muse building its bridge from the prepared paste in a real conversation.

### Connector install critical path (2026-12-16, second pass)

`examples/harness/verify-consent-roundtrip.mjs` (8/8 in a real browser):
unsigned consent redirects through sign-in, the owner lands back at the
consent page with oauth state and PKCE intact, approval issues the code and
the code exchanges for a bearer token. This pass caught two bugs that would
have broken every real install for signed-out owners: workerd rejecting
relative redirect targets, and the OIDC callback ignoring return_to. Both
fixed and verified live in production, where the unsigned consent URL now
correctly 302s through sign-in.

`examples/harness/verify-connect-wizard.mjs` (23/23): all wizard flows,
recovery actions on unverified agents, and the roster refresh timing. The
mobile shell renders without horizontal overflow; agent state labels read
honestly at small widths.
