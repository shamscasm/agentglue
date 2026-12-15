import type { WakeAdapter, WakeKind } from "@agentglue/shared";
import { devinAdapter } from "./devin.js";
import { manusAdapter } from "./manus.js";
import { claudeAdapter } from "./claude.js";
import { kimiAdapter } from "./kimi.js";
import { mouseAdapter } from "./mouse.js";
import { openaiWorkspaceAdapter } from "./openaiWorkspace.js";
import { webhookAdapter } from "./webhook.js";
import { xaiAdapter } from "./xai.js";

// Registry of outbound wake adapters, keyed by wake kind. The "poll" kind is
// deliberately absent: polling bots wake themselves on their own schedule and
// the hub never calls out to them.
export const wakeAdapters = {
  devin: devinAdapter,
  openai_workspace: openaiWorkspaceAdapter,
  mouse: mouseAdapter,
  manus: manusAdapter,
  claude: claudeAdapter,
  kimi: kimiAdapter,
  xai: xaiAdapter,
  webhook: webhookAdapter,
} satisfies Partial<Record<WakeKind, WakeAdapter>>;

export { devinAdapter } from "./devin.js";
export { manusAdapter } from "./manus.js";
export { claudeAdapter } from "./claude.js";
export { kimiAdapter } from "./kimi.js";
export { mouseAdapter } from "./mouse.js";
export { openaiWorkspaceAdapter } from "./openaiWorkspace.js";
export { webhookAdapter } from "./webhook.js";
export { xaiAdapter } from "./xai.js";
