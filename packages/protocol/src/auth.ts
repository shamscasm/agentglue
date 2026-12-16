// Auth and identity contracts for the cloud product. Hosted owners are
// verified sign-in identities. Agents are scoped service identities, never
// human workspace members.

import { z } from "zod";

export const ownerSessionShape = z.object({
  ownerId: z.string(),
  expiresAt: z.string(),
  absoluteExpiresAt: z.string(),
});
export type OwnerSessionShape = z.infer<typeof ownerSessionShape>;

export const workspaceMembership = z.object({
  workspaceId: z.string(),
  role: z.literal("owner"),
  status: z.enum(["active", "archived"]),
  version: z.number().int(),
});
export type WorkspaceMembership = z.infer<typeof workspaceMembership>;

// GET /api/v2/session bootstrap response: redacted user plus the workspaces
// this identity may open, and where the client should resume.
export const sessionBootstrap = z.object({
  owner: z.object({
    id: z.string(),
    createdAt: z.string(),
  }),
  workspaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      mode: z.enum(["lead", "peer"]),
      role: z.literal("owner"),
    }),
  ),
  resumeWorkspaceId: z.string().nullable(),
});
export type SessionBootstrap = z.infer<typeof sessionBootstrap>;

export const onboardingState = z.object({
  step: z.enum(["choose", "connect", "invite", "test", "done"]),
  pendingIntentId: z.string().nullable(),
  completed: z.boolean(),
  dismissed: z.boolean(),
});
export type OnboardingState = z.infer<typeof onboardingState>;
