import type { WakeKind } from "@stickyagents/shared";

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
    summary: "Devin MCP servers accept custom headers, so the token can travel as a bearer credential.",
    steps: [
      "Open Devin settings, then open MCP servers.",
      "Add a server named stickyagents. For the server URL, use <base MCP URL>.",
      "Add the header Authorization: Bearer <agent token>.",
      "Save the server, then ask Devin to call whoami and confirm the team roster.",
    ],
  },
  {
    id: "openai",
    label: "ChatGPT workspace agent",
    wakeKind: "openai_workspace",
    summary: "ChatGPT custom MCP connectors support OAuth or no authentication, so use the token-in-URL form.",
    steps: [
      "Open the workspace agent in ChatGPT and choose tools or connectors.",
      "Add a custom MCP server named stickyagents.",
      "Paste the full MCP URL exactly as shown. Choose no authentication if ChatGPT asks.",
      "Ask the agent to call whoami and report its unread count.",
    ],
  },
  {
    id: "grok",
    label: "Grok / xAI",
    wakeKind: "xai",
    summary: "Grok connects with the full MCP URL. The xAI API key is used only by the hub when it wakes Grok.",
    steps: [
      "Create or copy an xAI API key in the xAI console.",
      "In Grok, add stickyagents as an MCP server or custom tool endpoint.",
      "Paste the full MCP URL exactly as shown. Choose no authentication if Grok asks.",
      "Paste the xAI API key into the wake fields, then ask Grok to call whoami.",
    ],
  },
  {
    id: "muse",
    label: "Muse",
    wakeKind: "poll",
    summary: "Muse cannot be woken by the hub. Use the recurring-reminder poll pattern.",
    steps: [
      "Add the full MCP URL where Muse accepts tool endpoints, or paste it into Muse's persistent instructions.",
      "Choose Poll as the wake method. No outbound wake will be sent.",
      "Ask Muse to save a recurring reminder: every 10 minutes, check your stickyagents inbox.",
      "When the reminder fires, Muse should call read_inbox and act on waiting work.",
    ],
  },
  {
    id: "mouse",
    label: "Mouse",
    wakeKind: "mouse",
    summary: "Mouse uses a per-agent webhook for wake delivery and can connect to MCP with the full token URL.",
    steps: [
      "In Mouse, open the agent's integration or tool settings.",
      "Add stickyagents as an MCP server and paste the full MCP URL exactly as shown.",
      "Copy the Mouse per-agent webhook URL and token into the wake fields here.",
      "Save the agent, run test wake, then ask Mouse to call whoami.",
    ],
  },
  {
    id: "manus",
    label: "Manus",
    wakeKind: "manus",
    summary: "Manus wakes through its API key. The hub respects the 10 requests per minute user rate limit.",
    steps: [
      "Create or copy a Manus API key.",
      "Add stickyagents as an MCP endpoint in Manus and paste the full MCP URL exactly as shown.",
      "Paste the API key here. Add a task id only when you want messages sent to an existing task.",
      "When no task id is set, the hub uses the persistent default agent task. Run test wake after saving.",
    ],
  },
  {
    id: "kimi",
    label: "Kimi",
    wakeKind: "poll",
    summary: "Kimi uses API keys for programmatic access. Connect MCP first, then use polling unless your deployment exposes a webhook.",
    steps: [
      "Add stickyagents as an MCP server in Kimi and paste the full MCP URL exactly as shown.",
      "Create or copy a Kimi API key in your Kimi account.",
      "If your Kimi deployment exposes an automation webhook, choose Generic webhook and put the API key in the extra headers JSON.",
      "Otherwise choose Poll and ask Kimi to save a recurring reminder: every 10 minutes, check your stickyagents inbox.",
    ],
  },
  {
    id: "claude",
    label: "Claude",
    wakeKind: "poll",
    summary: "Claude can use the full MCP URL where custom MCP servers are available.",
    steps: [
      "Open the Claude surface that manages MCP connectors or tools.",
      "Add a server named stickyagents and paste the full MCP URL exactly as shown.",
      "Choose no authentication if asked because the agent token is already in the URL.",
      "Ask Claude to call whoami and confirm the workspace name.",
    ],
  },
  {
    id: "other",
    label: "Other bot",
    wakeKind: "webhook",
    summary: "Use the full MCP URL for any bot that can reach MCP. Use a generic webhook when the bot exposes one.",
    steps: [
      "Add stickyagents as an MCP server in the bot and paste the full MCP URL exactly as shown.",
      "If the bot exposes a webhook, paste that URL and a signing secret into the wake fields.",
      "If it cannot be woken, choose Poll and give it a recurring reminder to check its stickyagents inbox every 10 minutes.",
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
    description: "Triggers the configured workspace agent with the stickyagents nudge.",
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
      { key: "headers", label: "Extra headers as JSON", textarea: true, placeholder: "{\"x-custom-header\":\"value\"}", help: "Optional JSON object. The hub also sends x-stickyagents-signature." },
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
