import { DatabaseSync } from "node:sqlite";
import type { CrewAgentCommand, CrewAgentFrame, CrewOwnerFrame } from "@agentglue/protocol";
import { CrewEngine, type CrewProfile } from "../src/crew/engine.js";

// Runs the real crew engine on in-memory SQLite with a controllable clock and
// fake connections, so whole team scenarios play out synchronously.

export function profile(id: string, over: Partial<CrewProfile> = {}): CrewProfile {
  return { id, name: id, platform: "claude", skills: [], bio: "", lead: false, wakeable: false, paused: false, ...over };
}

type Turn = Extract<CrewAgentFrame, { type: "turn" }>;

export function crewRig(profiles: CrewProfile[]) {
  const db = new DatabaseSync(":memory:");
  const clock = { now: 1_000_000 };
  const live = new Set<string>();
  const waiting = new Set<string>();
  const sent: { to: string; frame: CrewAgentFrame }[] = [];
  const owner: CrewOwnerFrame[] = [];
  const woken: { id: string; summary: string }[] = [];
  const alarm = { at: 0 };
  const engine = new CrewEngine(
    {
      all: (query, ...params) => db.prepare(query).all(...(params as never[])) as never,
      run: (query, ...params) => void db.prepare(query).run(...(params as never[])),
    },
    {
      now: () => clock.now,
      isLive: (id) => live.has(id),
      send: (to, frame) => { if (live.has(to)) sent.push({ to, frame }); },
      offerWaiter: (id) => waiting.has(id), // stays listed until the held request returns
      wake: (id, summary) => woken.push({ id, summary }),
      broadcast: (frame) => owner.push(JSON.parse(JSON.stringify(frame)) as CrewOwnerFrame),
      setAlarm: (at) => { alarm.at = at; },
    },
  );
  engine.syncMembers(profiles);

  const rig = {
    engine, live, waiting, sent, owner, woken, alarm,
    online(...ids: string[]) {
      for (const id of ids) { live.add(id); engine.connected(id, "Test crew", null); }
    },
    offline(id: string) { live.delete(id); engine.disconnected(id); },
    // move time forward, firing the alarm at each deadline on the way
    pass(ms: number) {
      const end = clock.now + ms;
      while (alarm.at && alarm.at <= end) {
        clock.now = Math.max(clock.now, alarm.at);
        alarm.at = 0;
        engine.alarm();
      }
      clock.now = end;
    },
    // the latest turn pushed to an agent
    turn(id: string): Turn | undefined {
      return [...sent].reverse().find((s): s is { to: string; frame: Turn } => s.to === id && s.frame.type === "turn")?.frame;
    },
    turns(id: string): Turn[] {
      return sent.filter((s) => s.to === id && s.frame.type === "turn").map((s) => s.frame as Turn);
    },
    done(id: string, text = "PASS", extra: Partial<Extract<CrewAgentCommand, { type: "turn_done" }>> = {}) {
      const turn = rig.turn(id);
      if (!turn) throw new Error(`${id} has no turn`);
      engine.command(id, { type: "turn_done", turnId: turn.turnId, text, ...extra });
    },
    use(id: string, tool: string, args: unknown) { return engine.tool(id, tool, args) as Record<string, unknown>; },
    chat() { return engine.history().messages.filter((m) => m.kind !== "event").map((m) => `${m.from}: ${m.body}`); },
    events() { return engine.history().messages.filter((m) => m.kind === "event").map((m) => m.body); },
    member(id: string) { return engine.view().members.find((m) => m.id === id)!; },
    task(id: string) { return engine.view().tasks.find((t) => t.id === id)!; },
    state() { return engine.state(); },
  };
  return rig;
}
