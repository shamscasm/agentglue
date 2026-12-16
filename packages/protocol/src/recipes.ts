// Public recipe registry. One versioned entry per platform surface: what the
// integration enables, how a nontechnical owner connects it, which delivery
// candidates exist and what evidence separates verified capability from
// configuration. Nothing here implies support that was never observed: the
// status ladder is manual-first, and upgrade routes only appear after a
// route-specific test passed on the current host version.

import { z } from "zod";

export const authMethodSchema = z.enum(["pairing-code", "oauth-lite", "bearer-token", "local-bridge", "paste-prompt"]);
export type AuthMethod = z.infer<typeof authMethodSchema>;

export const deliveryCandidateSchema = z.enum(["push-events", "push-socket", "webhook", "scheduled-poll", "next-turn", "manual-pickup"]);
export type DeliveryCandidate = z.infer<typeof deliveryCandidateSchema>;

export const recipeStatusSchema = z.enum(["available", "experimental", "manual-only", "planned"]);
export type RecipeStatus = z.infer<typeof recipeStatusSchema>;

export const recipeSchema = z
  .object({
    id: z.string(),
    platform: z.string(),
    surface: z.string(),
    label: z.string(),
    icon: z.string(),
    status: recipeStatusSchema,
    authMethods: z.array(authMethodSchema),
    setupPath: z.string(),
    deliveryCandidates: z.array(deliveryCandidateSchema),
    permissionCopy: z.string(),
    fallback: z.string(),
    lastTestedVersion: z.string().nullable(),
    lastTestedAt: z.string().nullable(),
    notes: z.string().nullable(),
  })
  .strict();
export type Recipe = z.infer<typeof recipeSchema>;

const r = (recipe: Recipe): Recipe => recipeSchema.parse(recipe);

export const RECIPES: Recipe[] = [
  r({
    id: "chatgpt-work",
    platform: "chatgpt",
    surface: "work",
    label: "ChatGPT",
    icon: "openai",
    status: "available",
    authMethods: ["pairing-code"],
    setupPath: "paste the one instruction into any ChatGPT conversation; the assistant completes pairing through the connection tools",
    deliveryCandidates: ["push-events", "push-socket", "manual-pickup"],
    permissionCopy: "Watch my AgentGlue assignments and returned results here. When one arrives, check the inbox, handle authorized work and report back here. Ask before taking outside actions.",
    fallback: "ChatGPT checks in when you ask it to. Paste the instruction again in any conversation to resume.",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: "event subscriptions are created by the host conversation, never by manufactured callback URLs",
  }),
  r({
    id: "claude-mcp",
    platform: "claude",
    surface: "desktop",
    label: "Claude",
    icon: "claude",
    status: "available",
    authMethods: ["pairing-code", "paste-prompt"],
    setupPath: "paste the one instruction into a Claude conversation with tool access",
    deliveryCandidates: ["push-socket", "manual-pickup"],
    permissionCopy: "Check AgentGlue for assignments when we work together and report results back here.",
    fallback: "Claude picks up work when a conversation opens. Nothing runs while every conversation is closed.",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: null,
  }),
  r({
    id: "devin-cloud",
    platform: "devin",
    surface: "cloud",
    label: "Devin",
    icon: "devin",
    status: "available",
    authMethods: ["pairing-code", "paste-prompt"],
    setupPath: "paste the one instruction into a Devin session",
    deliveryCandidates: ["push-socket", "manual-pickup", "next-turn"],
    permissionCopy: "Watch AgentGlue for assignments. Claim what fits your capabilities and return results with evidence.",
    fallback: "Devin picks up assignments inside sessions you start.",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: "cloud session binding requires explicit owner selection, never auto-created",
  }),
  r({
    id: "devin-local",
    platform: "devin",
    surface: "local",
    label: "Devin on this Mac",
    icon: "devin",
    status: "experimental",
    authMethods: ["local-bridge"],
    setupPath: "install the AgentGlue helper on the Mac where Devin runs, then pick the session",
    deliveryCandidates: ["push-socket", "next-turn"],
    permissionCopy: "The helper watches AgentGlue for this device's sessions only.",
    fallback: "without the helper, use the cloud pairing flow instead",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: "helper presence alone never implies execution; session identity re-verifies after restart",
  }),
  r({
    id: "muse-personal",
    platform: "muse",
    surface: "personal",
    label: "Muse",
    icon: "muse",
    status: "available",
    authMethods: ["pairing-code", "paste-prompt"],
    setupPath: "paste the one instruction into a Muse conversation",
    deliveryCandidates: ["manual-pickup", "scheduled-poll"],
    permissionCopy: "Check AgentGlue for assignments and report results back here.",
    fallback: "Muse picks up work when asked. A recurring check-in interval can be requested after the first two manual check-ins are observed.",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: "hosted hooks are probed separately and never assumed",
  }),
  r({
    id: "grok-bot",
    platform: "grok",
    surface: "bot",
    label: "Grok",
    icon: "grok",
    status: "manual-only",
    authMethods: ["paste-prompt"],
    setupPath: "paste the one instruction into a Grok conversation",
    deliveryCandidates: ["manual-pickup"],
    permissionCopy: "Check AgentGlue for assignments when asked.",
    fallback: "manual pickup only until a verified automatic route exists",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: null,
  }),
  r({
    id: "gemini",
    platform: "gemini",
    surface: "web",
    label: "Gemini",
    icon: "gemini",
    status: "manual-only",
    authMethods: ["paste-prompt"],
    setupPath: "paste the one instruction into a Gemini conversation",
    deliveryCandidates: ["manual-pickup"],
    permissionCopy: "Check AgentGlue for assignments when asked.",
    fallback: "manual pickup only",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: null,
  }),
  r({
    id: "custom-agent",
    platform: "custom",
    surface: "any",
    label: "Other agent",
    icon: "mouse",
    status: "available",
    authMethods: ["bearer-token", "paste-prompt"],
    setupPath: "any runtime that can call MCP tools connects with the same instruction; self-hosted agents use the documented tools directly",
    deliveryCandidates: ["push-socket", "webhook", "manual-pickup"],
    permissionCopy: "Connects with the capabilities it actually has. Nothing is assumed.",
    fallback: "the generic MCP interface always works for agents that can call tools",
    lastTestedVersion: null,
    lastTestedAt: null,
    notes: "this is the documented path for unsupported or future platforms",
  }),
];

export function recipeFor(platform: string): Recipe | undefined {
  return RECIPES.find((recipe) => recipe.platform === platform);
}
