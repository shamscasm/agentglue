import { describe, expect, it } from "vitest";
import { createFakeStore } from "@agentglue/shared/testing";
import type { Store } from "@agentglue/shared";
import { createHubHooks } from "../src/lib/hooks.js";
import type { Env } from "../src/env.js";

// The hooks layer turns store mutations into wake nudges, feed events and
// inbox delivery. These tests wire the real hooks onto a fake store exactly
// the way entry.ts does, minus the Durable Object feed (env without
// WORKSPACE_FEED short-circuits publishing).

function setup() {
  let store!: Store;
  const hooks = createHubHooks(() => store, {} as Env);
  store = createFakeStore(hooks);
  return { store };
}

async function seedTeam(store: Store) {
  const { workspace } = await store.createWorkspace({ name: "hooks team", mode: "lead" });
  const { agent: asker } = await store.createAgent(workspace.id, {
    name: "asker",
    platform: "generic-webhook",
  });
  return { workspace, asker };
}

describe("hub hooks", () => {
  it("delivers a question answer into the asking agent's inbox", async () => {
    const { store } = setup();
    const { workspace, asker } = await seedTeam(store);

    const question = await store.createQuestion({
      workspaceId: workspace.id,
      agentId: asker.id,
      question: "which repo do I deploy from?",
    });
    await store.answerQuestion(question.id, "use the main repository", "asker");

    const inbox = await store.getInbox(asker.id, { limit: 10 });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.toAgentId).toBe(asker.id);
    expect(inbox[0]!.fromAgentId).toBeNull();
    expect(inbox[0]!.body).toContain("which repo do I deploy from?");
    expect(inbox[0]!.body).toContain("use the main repository");
  });

  it("posts the answer into the question's own thread when there is one", async () => {
    const { store } = setup();
    const { workspace, asker } = await seedTeam(store);

    const thread = await store.createThread({
      workspaceId: workspace.id,
      subject: "deployment",
      createdBy: asker.id,
    });
    const question = await store.createQuestion({
      workspaceId: workspace.id,
      agentId: asker.id,
      question: "ship now?",
      threadId: thread.id,
    });
    await store.answerQuestion(question.id, "yes", "asker");

    const inbox = await store.getInbox(asker.id, { limit: 10 });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.threadId).toBe(thread.id);
  });

  it("does not deliver anything while the question is still open", async () => {
    const { store } = setup();
    const { workspace, asker } = await seedTeam(store);

    await store.createQuestion({
      workspaceId: workspace.id,
      agentId: asker.id,
      question: "unanswered",
    });
    const inbox = await store.getInbox(asker.id, { limit: 10 });
    expect(inbox).toHaveLength(0);
  });
});
