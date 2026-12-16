import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { createD1Store } from "../src/store/d1Store.js";

describe("time and volume budgets", () => {
  it("daily volume ceiling refuses creation past the limit", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "budgeted", mode: "peer" });
    await store.updateWorkspace(workspace.id, { maxTasksPerDay: 3 } as never);
    const agent = await store.createAgent(workspace.id, { name: "a", platform: "openai" });
    for (let i = 0; i < 3; i += 1) {
      await store.createTask({ workspaceId: workspace.id, title: `t${i}`, brief: "b", createdBy: agent.agent.id });
    }
    await expect(
      store.createTask({ workspaceId: workspace.id, title: "overflow", brief: "b", createdBy: agent.agent.id }),
    ).rejects.toThrow(/daily task budget/);
  });

  it("configured delegation depth actually reaches enforcement", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "depth", mode: "peer" });
    await store.updateWorkspace(workspace.id, { maxDelegationDepth: 2 } as never);
    // the bug this pins: workspaceFromRow used to drop the budget columns,
    // so every workspace silently enforced the default of five.
    const reread = await store.getWorkspace(workspace.id);
    expect((reread as { maxDelegationDepth?: number }).maxDelegationDepth).toBe(2);
  });

  it("null volume ceiling means unlimited", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "unlimited", mode: "peer" });
    const agent = await store.createAgent(workspace.id, { name: "a", platform: "openai" });
    for (let i = 0; i < 6; i += 1) {
      await store.createTask({ workspaceId: workspace.id, title: `t${i}`, brief: "b", createdBy: agent.agent.id });
    }
  });
});
