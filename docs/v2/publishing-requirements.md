# Publishing AgentGlue as a native integration: requirements and dependencies

Researched 2026-12-16 from official documentation. Nothing here is verified
end to end with a real provider account yet; each section names what would
prove it. Until publication completes, the wizard's guided-install flows are
the honest install paths.

## ChatGPT app/plugin

**Requirements (developers.openai.com):**
1. Verified OpenAI organization: individual or business identity verification
   through the developer platform.
2. A public HTTPS MCP server. Ours is `https://hub.agentglue.workers.dev/mcp`,
   already OAuth-capable after the discovery work in this pass.
3. A plugin ZIP submitted through the developer platform: manifest, icons,
   screenshots, descriptions, skill declarations.
4. Automated scans plus manual review. Stable metadata is required; server
   changes propagate after approval without resubmission, but metadata or
   skill changes need a new ZIP.

**What publication unlocks:** directory listing at chatgpt.com/plugins/<id>,
deep links into the app, availability to custom GPTs and dots, no developer
mode requirement for users, full tool access for everyone.

**Open questions requiring real verification:** whether published-plugin
tools are available to dots in practice; how write-action approval prompts
present to users; whether the OAuth consent renders inside ChatGPT's
installer chrome or an external browser.

**Cost:** organization verification is free but requires legal identity
documents. Timeline for review is not documented publicly.

## OpenAI dots

No separate publication path exists. Dots consume the connected-apps
ecosystem, so ChatGPT plugin publication is the prerequisite. Whether a dot
can be assigned an app as part of its persistent tooling needs verification
with a real dot once the plugin is published.

## Muse (Meta)

**Requirements (platform.muse.ai connector guidelines):**
1. A developer account on the Muse platform.
2. Connector submission with tool classifications: read, write, sensitive
   write. Each class has its own user-approval behavior.
3. Meta review. Custom connectors users build in conversation are not
   reviewed by Meta, but platform connectors are.

**What publication unlocks:** one-click install from Muse's connector
settings instead of the conversational bridge-building flow.

**Open questions:** whether MCP servers can be submitted directly or the
platform expects connectors written against a Meta-specific API; review
timeline.

## Grok (xAI)

Custom MCP connectors are already a first-class consumer feature, so
publication matters less here. The open question is whether a connector
catalog or gallery exists for discovery. Enterprise provisioning through
the cloud console is documented for business accounts. Verification with a
real Grok account is the next step; no publication blocker is currently
known.

## Claude

Custom connectors install through the prefill deep link today. Claude also
has a connector directory; submission requirements were not researched in
this pass and are a follow-up.

## External dependencies summary

| Provider | Dependency | Blocks |
| --- | --- | --- |
| ChatGPT | OpenAI org verification + plugin review | dots, custom GPTs, no-dev-mode full tools |
| Muse | platform.muse.ai account + connector review | one-click install |
| Grok | none known for consumer install | nothing blocking |
| Claude | directory submission requirements unknown | directory presence only; deep link works today |

## Honest product posture until publication

The wizard never implies publication exists. ChatGPT users see the real
install steps with the developer-mode caveat. Muse users see the
conversational flow, which is genuinely how Muse connects things. The
integration directory continues to label every platform by verified
capability, not by what publication will eventually unlock.
