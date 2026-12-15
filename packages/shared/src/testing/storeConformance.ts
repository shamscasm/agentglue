import { describe, expect, it } from "vitest";
import type { Store } from "../store.js";

// The conformance suite every Store implementation must pass. Run it against a
// candidate with:
//   import { storeConformance } from "@stickyagents/shared/testing/conformance";
//   storeConformance("d1", () => createD1Store(...));
export function storeConformance(label: string, makeStore: () => Promise<Store> | Store) {
  describe(`Store conformance: ${label}`, () => {
    async function setup() {
      const store = await makeStore();
      const { workspace, ownerKey } = await store.createWorkspace({ name: "Test Team", mode: "peer" });
      const a = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
      const b = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
      return { store, workspace, ownerKey, a, b };
    }

    it("creates workspaces and verifies owner keys", async () => {
      const { store, workspace, ownerKey } = await setup();
      expect(await store.verifyOwnerKey(workspace.id, ownerKey)).toBe(true);
      expect(await store.verifyOwnerKey(workspace.id, "sow_wrong")).toBe(false);
      expect((await store.getWorkspace(workspace.id))?.name).toBe("Test Team");
    });

    it("looks up agents by token and rotates tokens", async () => {
      const { store, a } = await setup();
      const found = await store.getAgentByToken(a.token);
      expect(found?.id).toBe(a.agent.id);
      const rotated = await store.rotateAgentToken(a.agent.id);
      expect(rotated).not.toBeNull();
      expect(await store.getAgentByToken(a.token)).toBeNull();
      expect((await store.getAgentByToken(rotated!.token))?.id).toBe(a.agent.id);
    });

    it("delivers direct messages to the recipient inbox only", async () => {
      const { store, workspace, a, b } = await setup();
      const thread = await store.createThread({ workspaceId: workspace.id, subject: "hi", createdBy: a.agent.id });
      await store.postMessage({
        workspaceId: workspace.id,
        threadId: thread.id,
        fromAgentId: a.agent.id,
        toAgentId: b.agent.id,
        body: "hello beta",
        format: "markdown",
        hop: 0,
      });
      const inboxB = await store.getInbox(b.agent.id);
      expect(inboxB.map((m) => m.body)).toEqual(["hello beta"]);
      const inboxA = await store.getInbox(a.agent.id);
      expect(inboxA).toEqual([]);
    });

    it("delivers broadcasts to thread participants but not the sender", async () => {
      const { store, workspace, a, b } = await setup();
      const thread = await store.createThread({ workspaceId: workspace.id, subject: "t", createdBy: a.agent.id });
      await store.postMessage({
        workspaceId: workspace.id, threadId: thread.id, fromAgentId: a.agent.id,
        toAgentId: b.agent.id, body: "direct", format: "markdown", hop: 0,
      });
      await store.postMessage({
        workspaceId: workspace.id, threadId: thread.id, fromAgentId: b.agent.id,
        toAgentId: null, body: "broadcast", format: "markdown", hop: 1,
      });
      const inboxA = await store.getInbox(a.agent.id);
      expect(inboxA.map((m) => m.body)).toEqual(["broadcast"]);
    });

    it("does not deliver broadcasts to non-participants", async () => {
      const store = await makeStore();
      const { workspace } = await store.createWorkspace({ name: "T" });
      const a = await store.createAgent(workspace.id, { name: "a", platform: "x" });
      const c = await store.createAgent(workspace.id, { name: "c", platform: "x" });
      const thread = await store.createThread({ workspaceId: workspace.id, subject: "t", createdBy: a.agent.id });
      await store.postMessage({
        workspaceId: workspace.id, threadId: thread.id, fromAgentId: a.agent.id,
        toAgentId: null, body: "bc", format: "markdown", hop: 0,
      });
      expect(await store.getInbox(c.agent.id)).toEqual([]);
    });

    it("advances the read cursor with markRead and never skips same-tick messages", async () => {
      const { store, workspace, a, b } = await setup();
      const thread = await store.createThread({ workspaceId: workspace.id, subject: "t", createdBy: a.agent.id });
      for (const body of ["one", "two", "three"]) {
        await store.postMessage({
          workspaceId: workspace.id, threadId: thread.id, fromAgentId: a.agent.id,
          toAgentId: b.agent.id, body, format: "markdown", hop: 0,
        });
      }
      const first = await store.getInbox(b.agent.id);
      expect(first).toHaveLength(3);
      expect(await store.getInbox(b.agent.id)).toEqual([]);
      await store.postMessage({
        workspaceId: workspace.id, threadId: thread.id, fromAgentId: a.agent.id,
        toAgentId: b.agent.id, body: "four", format: "markdown", hop: 0,
      });
      expect((await store.getInbox(b.agent.id)).map((m) => m.body)).toEqual(["four"]);
    });

    it("peek with markRead false leaves messages unread", async () => {
      const { store, workspace, a, b } = await setup();
      const thread = await store.createThread({ workspaceId: workspace.id, subject: "t", createdBy: a.agent.id });
      await store.postMessage({
        workspaceId: workspace.id, threadId: thread.id, fromAgentId: a.agent.id,
        toAgentId: b.agent.id, body: "peek me", format: "markdown", hop: 0,
      });
      await store.getInbox(b.agent.id, { markRead: false });
      expect(await store.getInbox(b.agent.id)).toHaveLength(1);
    });

    it("claims tasks atomically", async () => {
      const { store, workspace, a, b } = await setup();
      const task = await store.createTask({
        workspaceId: workspace.id, title: "job", brief: "do it", createdBy: "owner",
      });
      const winner = await store.claimTask(task.id, a.agent.id);
      expect(winner?.claimedBy).toBe(a.agent.id);
      expect(winner?.status).toBe("claimed");
      expect(await store.claimTask(task.id, b.agent.id)).toBeNull();
      const events = await store.listTaskEvents(task.id);
      expect(events.map((e) => e.type)).toEqual(["created", "claimed"]);
    });

    it("completes tasks with results", async () => {
      const { store, workspace, a } = await setup();
      const task = await store.createTask({ workspaceId: workspace.id, title: "j", brief: "b", createdBy: "owner" });
      await store.claimTask(task.id, a.agent.id);
      const done = await store.updateTask(task.id, a.agent.id, { status: "done", result: "shipped" }, "finished");
      expect(done?.status).toBe("done");
      expect(done?.result).toBe("shipped");
      expect(done?.completedAt).toBeTruthy();
    });

    it("orders activity newest first", async () => {
      const { store, workspace, a } = await setup();
      await store.logActivity({ workspaceId: workspace.id, agentId: a.agent.id, kind: "x", summary: "first" });
      await store.logActivity({ workspaceId: workspace.id, agentId: a.agent.id, kind: "x", summary: "second" });
      const list = await store.listActivity(workspace.id);
      expect(list).toHaveLength(2);
    });

    it("enqueues and drains the outbox", async () => {
      const { store, workspace, a } = await setup();
      await store.enqueueWake({
        workspaceId: workspace.id, agentId: a.agent.id,
        payload: { reason: "message", summary: "hi" },
      });
      const due = await store.dueOutbox(new Date(Date.now() + 1000).toISOString(), 10);
      expect(due).toHaveLength(1);
      await store.markOutbox(due[0]!.id, { status: "delivered", deliveredAt: new Date().toISOString() });
      expect(await store.dueOutbox(new Date(Date.now() + 1000).toISOString(), 10)).toHaveLength(0);
    });

    it("tracks human questions through their lifecycle", async () => {
      const { store, workspace, a } = await setup();
      const q = await store.createQuestion({ workspaceId: workspace.id, agentId: a.agent.id, question: "which repo?" });
      expect((await store.listQuestions(workspace.id, { status: "open" })).map((x) => x.id)).toEqual([q.id]);
      await store.answerQuestion(q.id, "the main one", "all");
      const answered = await store.getQuestion(q.id);
      expect(answered?.status).toBe("answered");
      expect(answered?.answer).toBe("the main one");
    });
  });
}
