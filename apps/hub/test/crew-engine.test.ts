import { describe, expect, it } from "vitest";
import { crewRig, profile } from "./crewRig.js";

// A formed team of three on the kanban playbook (no reviews), lead first.
function team(playbook = "kanban") {
  const rig = crewRig([profile("ann", { skills: ["planning"] }), profile("bob", { skills: ["typescript"] }), profile("cat", { skills: ["design"] })]);
  rig.online("ann", "bob", "cat");
  rig.engine.ownerAct({ do: "goal", text: "Ship the thing", playbook });
  rig.use("ann", "crew_take_role", { role: "lead", why: "planner" });
  rig.use("bob", "crew_take_role", { role: "engineer", why: "types" });
  rig.use("cat", "crew_take_role", { role: "designer", why: "pixels" });
  for (const id of ["ann", "bob", "cat"]) rig.done(id);
  return rig;
}

describe("forming a team", () => {
  it("asks everyone for a role at once, then hands the plan to the lead", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    expect(rig.turn("ann")!.reason).toBe("role");
    expect(rig.turn("bob")!.reason).toBe("role");
    rig.use("bob", "crew_take_role", { role: "lead", why: "I plan well" });
    rig.done("bob");
    expect(rig.state().phase).toBe("forming");
    rig.use("ann", "crew_take_role", { role: "engineer", why: "I code" });
    rig.done("ann");
    expect(rig.state().phase).toBe("planning");
    expect(rig.turn("bob")!.reason).toBe("plan");
  });

  it("gives a one-holder role to whoever claims it first", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.use("ann", "crew_take_role", { role: "lead", why: "me" });
    expect(() => rig.use("bob", "crew_take_role", { role: "lead", why: "no me" })).toThrow(/already took/);
  });

  it("points an agent at the gaps before letting it double up on a role", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.use("ann", "crew_take_role", { role: "engineer", why: "x" });
    expect(() => rig.use("bob", "crew_take_role", { role: "engineer", why: "y" })).toThrow(/Nobody leads yet/);
    rig.use("bob", "crew_take_role", { role: "engineer", why: "two are needed" });
    expect(rig.member("bob").role).toBe("engineer");
  });

  it("fills the gaps from skills when agents do not choose", () => {
    const rig = crewRig([profile("ann", { skills: ["planning", "coordination"] }), profile("bob", { skills: ["ui", "design", "css"] })]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.done("ann");
    rig.done("bob");
    expect(rig.member("ann").role).toBe("lead");
    expect(rig.member("bob").role).toBe("designer");
    expect(rig.state().phase).toBe("planning");
  });

  it("does not wait forever for a silent agent", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.use("ann", "crew_take_role", { role: "lead", why: "me" });
    rig.done("ann");
    expect(rig.state().phase).toBe("forming");
    rig.pass(91_000);
    expect(rig.state().phase).toBe("planning");
    expect(rig.turn("ann")!.reason).toBe("plan");
  });

  it("lets a lone agent start without choosing a role", () => {
    const rig = crewRig([profile("ann")]);
    rig.online("ann");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    expect(rig.turns("ann").map((t) => t.reason)).toEqual(["plan"]);
    expect(rig.member("ann").role).toBe("lead");
  });

  it("keeps a goal set before anyone arrived", () => {
    const rig = crewRig([profile("ann")]);
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.online("ann");
    expect(rig.turn("ann")!.prompt).toContain("Ship it");
  });

  it("respects a role the owner fixed", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "role", memberId: "bob", role: "writer" });
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    expect(rig.turns("bob")).toHaveLength(0);
    expect(() => rig.use("bob", "crew_take_role", { role: "lead", why: "power" })).toThrow(/owner made you/);
  });
});

describe("working", () => {
  it("runs independent tasks in parallel and passes results to dependents", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [
      { title: "API", brief: "build api", assignee: "bob" },
      { title: "Look", brief: "design", assignee: "@cat" },
      { title: "Join", brief: "wire both", assignee: "bob", dependsOn: ["#1", "#2"] },
    ] });
    expect(rig.turn("bob")!.taskId).toBe("T1");
    expect(rig.turn("cat")!.taskId).toBe("T2");
    rig.done("ann", "Plan is up.");
    rig.use("bob", "crew_update_task", { id: "T1", status: "done", text: "api at /v1" });
    rig.done("bob");
    expect(rig.task("T3").status).toBe("todo");
    rig.use("cat", "crew_update_task", { id: "T2", status: "done", text: "blue buttons" });
    rig.done("cat");
    const joined = rig.turn("bob")!;
    expect(joined.taskId).toBe("T3");
    expect(joined.prompt).toContain("api at /v1");
    expect(joined.prompt).toContain("blue buttons");
  });

  it("matches unassigned work to the right role", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "Draw", brief: "a logo", role: "designer" }] });
    expect(rig.task("T1").assignee).toBe("cat");
  });

  it("adds nothing when one reference in the list is wrong", () => {
    const rig = team();
    expect(() => rig.use("ann", "crew_add_tasks", { tasks: [{ title: "a", brief: "b" }, { title: "c", brief: "d", assignee: "zed" }] })).toThrow(/no teammate/);
    expect(rig.engine.view().tasks).toHaveLength(0);
  });

  it("sends finished work to a reviewer and back, three rounds at most", () => {
    const rig = team("agile");
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob", reviewer: "cat" }] });
    rig.done("ann", "Go.");
    for (let round = 1; round <= 3; round += 1) {
      rig.use("bob", "crew_update_task", { id: "T1", status: "done", text: `try ${round}` });
      rig.done("bob");
      expect(rig.turn("cat")!.reason).toBe("review");
      rig.use("cat", "crew_review_task", { id: "T1", verdict: "changes", text: "nope" });
      rig.done("cat");
      if (round < 3) expect(rig.turn("bob")!.reason).toBe("changes");
    }
    expect(rig.task("T1").status).toBe("blocked");
    expect(rig.turn("ann")!.reason).toBe("blocked");
  });

  it("never lets an agent review its own work", () => {
    const rig = team("agile");
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob", reviewer: "bob" }] });
    rig.use("bob", "crew_update_task", { id: "T1", status: "done", text: "ok" });
    expect(rig.task("T1").reviewer).not.toBe("bob");
    expect(() => rig.use("bob", "crew_review_task", { id: "T1", verdict: "approve", text: "great" })).toThrow();
  });

  it("nudges an agent that stops halfway, then tells the lead", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Go.");
    rig.done("bob", "working on it");
    expect(rig.turn("bob")!.reason).toBe("continue");
    rig.done("bob", "still");
    rig.done("bob", "still");
    expect(rig.task("T1").status).toBe("blocked");
    expect(rig.turn("ann")!.reason).toBe("blocked");
  });

  it("wraps up when the board is clear and closes the goal", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Go.");
    rig.use("bob", "crew_update_task", { id: "T1", status: "done", text: "shipped at url" });
    rig.done("bob");
    expect(rig.turn("ann")!.reason).toBe("wrapup");
    expect(rig.turn("ann")!.prompt).toContain("shipped at url");
    expect(() => rig.use("bob", "crew_finish_goal", { summary: "hi" })).toThrow(/leads/);
    rig.use("ann", "crew_finish_goal", { summary: "All live." });
    rig.done("ann");
    expect(rig.state().phase).toBe("done");
    expect(rig.chat().at(-1)).toBe("ann: All live.");
  });

  it("closes the goal itself when the lead forgets to", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Go.");
    rig.use("bob", "crew_update_task", { id: "T1", status: "done", text: "ok" });
    rig.done("bob");
    rig.done("ann", "Everything is done!");
    expect(rig.state().phase).toBe("done");
  });

  it("holds the plan until the owner approves it", () => {
    const rig = team("pmp");
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Here is the plan.");
    expect(rig.state().phase).toBe("approval");
    expect(rig.turns("bob").filter((t) => t.reason === "task")).toHaveLength(0);
    rig.engine.ownerAct({ do: "approve" });
    expect(rig.turn("bob")!.taskId).toBe("T1");
  });

  it("runs actions written as text and reports the broken ones back", () => {
    const rig = team();
    rig.done("ann", 'Plan:\n```crew\n{"tool":"crew_add_tasks","args":{"tasks":[{"title":"API","brief":"x","assignee":"bob"}]}}\n{oops}\n```');
    expect(rig.task("T1").assignee).toBe("bob");
    expect(rig.chat().at(-1)).toBe("ann: Plan:");
    expect(rig.turn("ann")!.prompt).toContain("not valid JSON");
  });
});

describe("talking", () => {
  it("wakes only who is mentioned, by name or by role", () => {
    const rig = team();
    rig.done("ann", "Just chatting.");
    const before = rig.turns("cat").length;
    rig.use("ann", "crew_say", { text: "@bob how long?" });
    expect(rig.turn("bob")!.reason).toBe("message");
    expect(rig.turns("cat")).toHaveLength(before);
    rig.use("ann", "crew_say", { text: "and @designer, thoughts?" });
    expect(rig.turn("cat")!.reason).toBe("message");
  });

  it("does not treat code or email addresses as mentions", () => {
    const rig = team();
    rig.done("ann", "x");
    const before = rig.turns("bob").length;
    rig.use("ann", "crew_say", { text: "see `@bob` and me@bob.com and\n```\n@bob\n```" });
    expect(rig.turns("bob")).toHaveLength(before);
  });

  it("delivers messages that arrive mid-turn exactly once", () => {
    const rig = team();
    rig.done("ann", "x");
    rig.engine.ownerAct({ do: "say", text: "@bob one" });
    rig.engine.ownerAct({ do: "say", text: "@bob two" });
    rig.engine.ownerAct({ do: "say", text: "@bob three" });
    rig.done("bob", "answer to one");
    const second = rig.turn("bob")!;
    expect(second.prompt).toContain("@bob two");
    expect(second.prompt).toContain("@bob three");
    expect(second.prompt.split("NEW IN CHAT")[1]).not.toContain("@bob one");
    const count = rig.turns("bob").length;
    rig.done("bob");
    expect(rig.turns("bob")).toHaveLength(count);
  });

  it("answers the owner through the lead when nobody is named, outside any goal", () => {
    const rig = crewRig([profile("ann"), profile("bob")]);
    rig.online("ann", "bob");
    rig.engine.ownerAct({ do: "say", text: "hello?" });
    expect(rig.turns("ann").length + rig.turns("bob").length).toBe(1);
  });

  it("threads a question and its answer", () => {
    const rig = team();
    const asked = rig.use("ann", "crew_ask_owner", { question: "Blue or red?", options: ["Blue", "Red"] });
    rig.done("ann");
    rig.engine.ownerAct({ do: "say", text: "Blue", replyTo: asked.asked as number });
    expect(rig.engine.history().messages.find((m) => m.seq === asked.asked)!.resolved).toBe(true);
    expect(rig.turn("ann")!.prompt).toContain("Blue");
  });
});

describe("when things go wrong", () => {
  it("resumes a turn after a blink and redelivers it after a restart", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    const turn = rig.turn("bob")!;
    const count = rig.turns("bob").length;
    rig.offline("bob");
    rig.live.add("bob");
    rig.engine.connected("bob", "Test crew", turn.turnId);
    expect(rig.turns("bob")).toHaveLength(count);
    rig.offline("bob");
    rig.online("bob");
    expect(rig.turns("bob")).toHaveLength(count + 1);
    expect(rig.turn("bob")!.taskId).toBe("T1");
  });

  it("moves work to someone else when an agent leaves for good", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.offline("bob");
    rig.pass(60_000);
    expect(rig.task("T1").assignee).toBe("bob");
    rig.pass(61_000);
    expect(rig.task("T1").assignee).toBe("cat");
    expect(rig.turn("cat")!.taskId).toBe("T1");
  });

  it("elects a new lead when the lead disappears", () => {
    const rig = team();
    rig.offline("ann");
    rig.pass(121_000);
    const lead = rig.engine.view().members.find((m) => m.role === "lead")!;
    expect(lead.id).not.toBe("ann");
    expect(rig.turn(lead.id)!.reason).toBe("plan");
  });

  it("retries a failing agent, then gives its work away", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Go.");
    for (let i = 0; i < 3; i += 1) {
      rig.done("bob", undefined, { error: "rate limited" });
      rig.pass(20_000);
    }
    expect(rig.member("bob").presence).toBe("error");
    expect(rig.task("T1").assignee).toBe("cat");
    // a word from the owner gives it another chance
    rig.engine.ownerAct({ do: "say", text: "@bob try again" });
    expect(rig.turn("bob")!.reason).toBe("message");
  });

  it("takes back a turn that went silent", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    const first = rig.turn("bob")!;
    rig.pass(11 * 60_000);
    expect(rig.sent.some((s) => s.to === "bob" && s.frame.type === "cancel")).toBe(true);
    expect(rig.turns("bob").length).toBeGreaterThan(1);
    rig.engine.command("bob", { type: "turn_done", turnId: "turn_stale", text: "late" });
    expect(rig.chat().join()).not.toContain("late");
    expect(first.taskId).toBe("T1");
  });

  it("pauses when the turn budget runs out and continues when the owner speaks", () => {
    const rig = team();
    rig.engine.ownerAct({ do: "budget", turns: 5 });
    rig.done("ann", "x");
    for (let i = 0; i < 10 && !rig.state().paused; i += 1) {
      const from = i % 2 ? "bob" : "cat";
      const to = i % 2 ? "cat" : "bob";
      try { rig.use(from, "crew_say", { text: `@${to} ping ${i}` }); rig.done(to, "ok"); } catch { break; }
    }
    expect(rig.state().paused).toBe(true);
    expect(() => rig.use("bob", "crew_say", { text: "hi" })).toThrow(/paused/);
    rig.engine.ownerAct({ do: "say", text: "go on" });
    expect(rig.state().paused).toBe(false);
  });

  it("stops everyone on pause and picks up where they were on resume", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    const count = rig.turns("bob").length;
    rig.engine.ownerAct({ do: "pause" });
    expect(rig.sent.at(-1)!.frame.type).toBe("cancel");
    rig.engine.ownerAct({ do: "resume" });
    expect(rig.turns("bob")).toHaveLength(count + 1);
    expect(rig.turn("bob")!.taskId).toBe("T1");
  });

  it("says so when nobody can move the work forward", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.done("ann", "Go.");
    rig.use("bob", "crew_update_task", { id: "T1", status: "blocked", text: "need a key" });
    rig.done("bob");
    rig.done("ann", "hmm");
    expect(rig.events().at(-1)).toMatch(/The team needs you: T1 is blocked/);
  });
});

describe("agents without a socket", () => {
  it("wakes them once and serves the turn when they call", () => {
    const rig = crewRig([profile("dot", { wakeable: true })]);
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    expect(rig.woken).toHaveLength(1);
    const got = rig.engine.catchUp("dot");
    expect(got.turn).toBe(true);
    expect(got.prompt).toContain("Ship it");
    expect(got.prompt).toContain("crew_say");
    rig.use("dot", "crew_finish_goal", { summary: "ok" });
    expect(rig.engine.catchUp("dot").turn).toBe(false);
    expect(rig.state().phase).toBe("done");
  });

  it("answers a held request the moment there is a turn", () => {
    const rig = crewRig([profile("dot", { wakeable: true })]);
    rig.waiting.add("dot");
    rig.engine.ownerAct({ do: "say", text: "@dot hi" });
    expect(rig.woken).toHaveLength(0);
    expect(rig.engine.hasTurnFor("dot")).toBe(true);
  });

  it("moves on when a wake-up is ignored", () => {
    const rig = crewRig([profile("ann"), profile("dot", { wakeable: true })]);
    rig.online("ann");
    rig.engine.ownerAct({ do: "goal", text: "Ship it" });
    rig.use("ann", "crew_take_role", { role: "lead", why: "x" });
    rig.done("ann");
    rig.pass(91_000);
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "dot" }] });
    rig.done("ann", "Go.");
    rig.pass(16 * 60_000);
    expect(rig.task("T1").assignee).toBe("ann");
  });
});

describe("roster", () => {
  it("frees the work of an agent that is removed", () => {
    const rig = team();
    rig.use("ann", "crew_add_tasks", { tasks: [{ title: "API", brief: "x", assignee: "bob" }] });
    rig.engine.syncMembers([profile("ann", { skills: ["planning"] }), profile("cat", { skills: ["design"] })]);
    expect(rig.member("bob")).toBeUndefined();
    expect(rig.task("T1").assignee).toBe("cat");
  });

  it("gives every agent a unique, unreserved handle", () => {
    const rig = crewRig([profile("a", { name: "Claude" }), profile("b", { name: "claude" }), profile("c", { name: "Owner" }), profile("d", { name: "!!" })]);
    expect(rig.engine.view().members.map((m) => m.name)).toEqual(["claude", "claude-2", "owner-bot", "agent"]);
  });
});
