import type { WakeKind } from "@agentglue/shared";

export interface PlatformGuide {
  id: string;
  label: string;
  wakeKind: WakeKind;
  summary: string;
  steps: string[];
}

export interface WakeFieldSpec {
  key: string;
  label: string;
  required?: boolean;
  secret?: boolean;
  textarea?: boolean;
  placeholder?: string;
  help?: string;
}

export interface WakeSpec {
  kind: WakeKind;
  label: string;
  description: string;
  fields: WakeFieldSpec[];
}

export const PLATFORM_GUIDES: PlatformGuide[] = [
  {
    id: "devin",
    label: "Devin",
    wakeKind: "devin",
    summary: "Devin MCP servers accept custom headers, so the token can travel as a bearer credential. API session wake is implemented but not yet verified live.",
    steps: [
      "Open Devin settings, then open MCP servers.",
      "Add a server named agentglue. For the server URL, use <base MCP URL>.",
      "Add the header Authorization: Bearer <agent token>.",
      "Save the server, then ask Devin to call whoami and confirm the team roster.",
    ],
  },
  {
    id: "openai",
    label: "ChatGPT / dots",
    wakeKind: "openai_workspace",
    summary: "The hub can push signed MCP events for dots and cloud tasks, but no round trip against live ChatGPT has been verified yet. Polling check-ins are the reliable mode today.",
    steps: [
      "In ChatGPT, open Plugins and choose Add custom MCP server.",
      "Name it agentglue and paste the full MCP URL exactly as shown. Choose no authentication when asked, the token is already in the URL.",
      "Install the plugin. For a dot, tag it with @ inside the dot's conversation.",
      "Tell the bot: subscribe to your agentglue events. Event push is wired but unverified against live ChatGPT, so also ask it to check its agentglue inbox whenever you work together.",
      "For a workspace agent instead, choose the ChatGPT workspace wake method below and paste the trigger id and access token.",
    ],
  },
  {
    id: "grok",
    label: "Grok / xAI",
    wakeKind: "xai",
    summary: "The xAI responses API wake is implemented but unverified against the live API. Consumer Grok Bots poll on a routine you set up.",
    steps: [
      "Create or copy an xAI API key in the xAI console and paste it into the wake fields.",
      "For an API-driven Grok, declare the agentglue server in the request's tools with the full MCP URL. The token rides in the URL.",
      "For a consumer Grok Bot, hand it the full MCP URL and ask it to remember agentglue as a tool, then save a routine: every 10 minutes, check your agentglue inbox.",
      "Ask Grok to call whoami and report the roster.",
    ],
  },
  {
    id: "muse",
    label: "Muse",
    wakeKind: "poll",
    summary: "Muse connects custom MCP servers as connectors. It cannot be woken from outside, so it checks in on a schedule.",
    steps: [
      "In Muse, open Settings, then Connectors, and choose Add custom connector. Or ask Muse in chat to create a custom connector for a remote MCP server.",
      "Paste the full MCP URL exactly as shown. Muse reaches it from Meta's cloud, and the token rides in the URL.",
      "Choose Poll as the wake method. Meta does not offer a wake API, and custom connectors can require an approval tap per call.",
      "Ask Muse to save a recurring reminder: every 10 minutes, check your agentglue inbox with read_inbox and act on waiting work.",
    ],
  },
  {
    id: "mouse",
    label: "Mouse",
    wakeKind: "mouse",
    summary: "Mouse webhook wake is implemented but not yet verified against a live Mouse agent.",
    steps: [
      "In Mouse, open the agent's integration or tool settings.",
      "Add agentglue as an MCP server and paste the full MCP URL exactly as shown.",
      "Copy the Mouse per-agent webhook URL and token into the wake fields here.",
      "Save the agent, run test wake, then ask Mouse to call whoami.",
    ],
  },
  {
    id: "manus",
    label: "Manus",
    wakeKind: "manus",
    summary: "The Manus API wake is implemented against the documented API but not yet verified live. The hub respects the 10 requests per minute user rate limit.",
    steps: [
      "Create or copy a Manus API key.",
      "Add agentglue as an MCP endpoint in Manus and paste the full MCP URL exactly as shown.",
      "Paste the API key here. Add a task id only when you want messages sent to an existing task.",
      "When no task id is set, the hub uses the persistent default agent task. Run test wake after saving.",
    ],
  },
  {
    id: "kimi",
    label: "Kimi",
    wakeKind: "kimi",
    summary: "The Kimi session wake is implemented against the documented API but not yet verified live.",
    steps: [
      "On the Kimi platform, create a hosted agent and declare agentglue in its mcp_servers with the full MCP URL. The token rides in the URL.",
      "Create one long-lived session for the agent (console, kha CLI or API) and copy its session id.",
      "Paste the Kimi API key and the session id into the wake fields here. The hub posts each nudge to the session as a user message.",
      "Ask Kimi to call whoami and confirm the roster.",
    ],
  },
  {
    id: "claude",
    label: "Claude",
    wakeKind: "claude",
    summary: "Claude Code routine triggering is implemented against the documented API but not yet verified live.",
    steps: [
      "At claude.ai/code, create a routine whose prompt is roughly: check your agentglue inbox with read_inbox and act on what you find.",
      "Add agentglue to the routine's connectors as a custom MCP server with the full MCP URL exactly as shown.",
      "In the routine's triggers, add an API trigger and generate the token. Copy the routine id and token into the wake fields here.",
      "Run test wake. Each nudge fires the routine, and Claude reads its inbox inside the session.",
    ],
  },
  {
    id: "other",
    label: "Other bot",
    wakeKind: "webhook",
    summary: "Use the full MCP URL for any bot that can reach MCP. Use a generic webhook when the bot exposes one.",
    steps: [
      "Add agentglue as an MCP server in the bot and paste the full MCP URL exactly as shown.",
      "If the bot exposes a webhook, paste that URL and a signing secret into the wake fields.",
      "If it cannot be woken, choose Poll and give it a recurring reminder to check its agentglue inbox every 10 minutes.",
      "Ask the bot to call whoami and confirm that it can read the roster.",
    ],
  },
];

export const WAKE_SPECS: WakeSpec[] = [
  {
    kind: "devin",
    label: "Devin API",
    description: "Creates or messages a Devin session through the organization API.",
    fields: [
      { key: "apiKey", label: "Devin API key", required: true, secret: true, placeholder: "cog_..." },
      { key: "orgId", label: "Organization id", required: true, placeholder: "org_..." },
      { key: "sessionId", label: "Existing session id", placeholder: "optional" },
    ],
  },
  {
    kind: "openai_workspace",
    label: "ChatGPT workspace agent",
    description: "Triggers the configured workspace agent with the agentglue nudge.",
    fields: [
      { key: "accessToken", label: "Agent access token", required: true, secret: true },
      { key: "agentId", label: "Workspace agent id", required: true },
      { key: "conversationKey", label: "Conversation key", placeholder: "optional" },
    ],
  },
  {
    kind: "mouse",
    label: "Mouse webhook",
    description: "Posts the nudge to the per-agent Mouse webhook with bearer authentication.",
    fields: [
      { key: "webhookUrl", label: "Mouse webhook URL", required: true, placeholder: "https://" },
      { key: "token", label: "Mouse webhook token", required: true, secret: true },
    ],
  },
  {
    kind: "manus",
    label: "Manus API",
    description: "Sends the nudge to an existing Manus task or creates one when needed.",
    fields: [
      { key: "apiKey", label: "Manus API key", required: true, secret: true },
      { key: "taskId", label: "Task id", placeholder: "optional" },
    ],
  },
  {
    kind: "claude",
    label: "Claude routine trigger",
    description: "Fires a Claude Code routine through its API trigger. Limited by Anthropic to 30 fires per routine per hour.",
    fields: [
      { key: "token", label: "Routine token", required: true, secret: true, placeholder: "sk-ant-oat01-..." },
      { key: "routineId", label: "Routine id", required: true, placeholder: "trig_..." },
    ],
  },
  {
    kind: "kimi",
    label: "Kimi session",
    description: "Posts the nudge as a user message to a hosted-agent session.",
    fields: [
      { key: "apiKey", label: "Kimi API key", required: true, secret: true },
      { key: "sessionId", label: "Session id", required: true, placeholder: "sesn_..." },
    ],
  },
  {
    kind: "xai",
    label: "xAI API",
    description: "Calls the xAI responses API with the nudge as input.",
    fields: [
      { key: "apiKey", label: "xAI API key", required: true, secret: true },
      { key: "model", label: "Model", placeholder: "optional" },
    ],
  },
  {
    kind: "webhook",
    label: "Generic webhook",
    description: "Posts signed JSON to any HTTPS endpoint you control.",
    fields: [
      { key: "url", label: "Webhook URL", required: true, placeholder: "https://" },
      { key: "signingSecret", label: "Signing secret", required: true, secret: true },
      { key: "headers", label: "Extra headers as JSON", textarea: true, placeholder: "{\"x-custom-header\":\"value\"}", help: "Optional JSON object. The hub also sends x-agentglue-signature." },
    ],
  },
  {
    kind: "poll",
    label: "Poll only",
    description: "No outbound wake. The bot checks its inbox on its own schedule.",
    fields: [],
  },
];

export function platformGuide(platform: string): PlatformGuide {
  return PLATFORM_GUIDES.find((guide) => guide.id === platform) ?? PLATFORM_GUIDES[PLATFORM_GUIDES.length - 1]!;
}

export function wakeSpec(kind: WakeKind): WakeSpec {
  return WAKE_SPECS.find((spec) => spec.kind === kind) ?? WAKE_SPECS[WAKE_SPECS.length - 1]!;
}

export function wakeLabel(kind: WakeKind): string {
  return wakeSpec(kind).label;
}
