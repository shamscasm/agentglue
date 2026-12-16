# Provider capability audit, fresh-user perspective

Researched 2026-12-16 against official documentation. Every claim links its
source. "Verified" means observed end to end with a real account; everything
here is documentation-sourced unless explicitly marked verified. This document
drives the connection architecture: nothing in the product may claim more
than what is written here.

## ChatGPT (web)

**Install path (documented, OpenAI help center 12584461):** Settings, then
Apps and Connectors, then Add custom MCP server. The dialog takes a name,
the MCP URL including the `/mcp` path, and an authentication choice. OAuth
2.0 is a supported authentication mode. No deep link exists for custom
connectors: the prefill deep link is an open feature request
(openai-apps-sdk-examples issue 223), so any one-click install for ChatGPT
is fabricated unless the app is published in the directory.

**Tool exposure tiers, the answer to the missing-tools mystery:**
- Regular connector: ChatGPT uses the server for deep research style
  retrieval and surfaces only `search` and `fetch` semantics to the model.
  Other tools exist on the server but the model never sees them.
- Developer mode (beta, Pro and above, web only): full MCP client support,
  all tools, read and write. Enabled in Settings, Apps and Connectors,
  Advanced settings.
- Business/Enterprise: admins publish workspace-approved connectors that
  members use with full tool access, no developer mode needed.
- Free tier: no custom MCP connectors at all.

A connector installed before new tools deploy can also hold a stale tool
list. Both causes produce the same symptom: confirm_pairing, pull_work and
friends invisible. Neither is a bug in our server; the tools list serves
all 18 tools to any compliant client.

**Platform constraints (documented):** web only for developer mode, not
mobile; custom connectors cannot be added to custom GPTs; agent mode does
not support custom connectors.

**Publishing path (developers.openai.com):** verified organization, public
HTTPS MCP server, plugin ZIP through the developer platform, automated
scans plus manual review. Published plugins get directory pages at
chatgpt.com/plugins/<id> and deep links into tools. Once published, server
changes propagate without resubmission.

## OpenAI dots

Always-on agents powered by GPT-6 Astra, available Plus/Pro/Business/
Enterprise since late 2026. They use the connected-apps ecosystem. There is
no documented path for dots to use custom (unpublished) MCP connectors, and
custom connectors are explicitly rejected for custom GPTs, so the honest
assumption is the same for dots until verified otherwise: a published
AgentGlue plugin is the prerequisite for dot integration. External
dependency, documented.

## Muse (Meta)

**No native MCP installation UI exists.** Meta's own help center says
custom connectors are created by asking Muse in conversation: Muse builds
its own client bridge, retrieves the API details it needs, and stores
credentials in its Secure Credentials Store. Parallel.ai's November 2026
write-up confirms: asked to connect an MCP server, Muse says it has no
one-click integration but can build a small bridge, and asks exactly two
questions: the URL and the auth.

This means the conversational flow is genuinely correct for Muse, unlike
anywhere else: the paste must carry the full token-bearing MCP URL, because
Muse really does build the connector from that information. A bare pairing
code is useless everywhere, including here.

**Publishing path:** platform.muse.ai connector guidelines, review process
classifying tools read/write/sensitive-write. External dependency.

## Grok

**Native custom MCP connectors for all users** (docs.grok.com, connectors):
web users click + then Connectors then Add connector; mobile uses Settings,
Connectors. Business and Enterprise teams need admin provisioning first.
Remote MCP supports OAuth automatically, static authorization headers, and
allowed-tools filtering. The xAI API supports remote MCP tools directly in
the tools array with server_url and authorization.

Grok therefore has the same guided-install shape as ChatGPT, minus the
developer-mode tier confusion: custom connectors are a first-class consumer
feature. End-to-end verification with a real account is still pending.

## Claude

claude.ai supports a prefill deep link for custom connectors:
`claude.ai/customize/connectors?modal=add-custom-connector&connectorName=...&connectorUrl=...`
(documented in the ChatGPT feature request as prior art). This makes Claude
the one platform with a genuine one-click install today. OAuth is supported
for connectors.

## Self-hosted agents and the local bridge

No platform mediation at all: the documented MCP interface with a bearer
token, verified live end to end. This is the only fully verified automatic
path today.

## What this means for the architecture

1. OAuth is the correct primary flow for ChatGPT, Grok and Claude. The
   consent screen already exists; what is missing is spec-compliant
   discovery (RFC 9728 and 8414 metadata plus the WWW-Authenticate
   challenge). With those, the install is: add connector with URL, sign in
   with Google, pick workspace, name agent. Two to three interactions, zero
   pasting, and the agent arrives pre-verified because the token exchange
   is itself an authenticated round trip.
2. Muse keeps a conversational flow, but the paste must carry the full
   token-bearing MCP URL and explicit instructions to build the connector.
   That is the shortest genuinely functional path for Muse, and it is
   honest because Muse really does build connectors this way.
3. Pairing codes remain only as the fallback for surfaces that can reach
   MCP but cannot do OAuth and cannot carry a URL token, and for
   re-verifying existing agents. They never stand alone as the primary
   story again.
4. The wizard must know which flow fits which platform and say the real
   steps, with copyable values and honest expectations about what happens
   next. No indefinite waiting screens: every state has a recovery action.

## Correction and update (2026-12-16, current documentation)

Earlier sections of this document describe developer mode as the gate for
full ChatGPT tool access. That is no longer how ChatGPT works. Current
verified documentation (OpenAI Help Center, updated days before this writing,
and developers.openai.com/plugins):

- Custom MCP servers are added at chatgpt.com/plugins: plus, then Add custom
  MCP server. There is no developer mode toggle in this flow.
- Plan tiers decide tool exposure. Pro: read-only tools only. Business,
  Enterprise and Edu: read and write tools, with admin-controlled creation
  permissions. Free is not listed as supporting custom MCP servers.
- ChatGPT discovers the tool list when the plugin is created. There is no
  documented refresh mechanism. A server that adds tools later serves them
  only to connectors created after the addition. Reinstalling the plugin is
  the user-facing refresh path.
- OAuth with dynamic client registration is supported ("ChatGPT can also use
  DCR when configured"), which is what AgentGlue implements.
- MCP tool annotations are the per-tool exposure signal. Tools marked
  readOnlyHint are the ones restricted tiers may surface. AgentGlue now
  annotates every tool honestly and carries a manifest version in both
  tools/list _meta and the whoami response, so a stale snapshot is
  detectable through the one tool every snapshot contains.

This explains the historical report of a ChatGPT connection exposing only
the older tool set: either the plugin was created before the v2 tools
existed (snapshot staleness), or the unannotated write-shaped tools were
invisible on the plan tier in use. Both mechanisms are now addressed
server-side; the reinstall path is documented in the wizard and the runbook.
