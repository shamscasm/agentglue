import {
  CREW_HUMAN_ID,
  CREW_MESSAGE_MAX,
  CREW_ROLES,
  CREW_TEXT_ACTIONS,
  CREW_TURN_BUDGET,
  crewPlaybook,
  crewRole,
  crewToolSchemas,
  fitScore,
  isCrewTool,
  parseTextActions,
  renderBriefing,
  renderMessages,
  renderTurn,
  suggestRole,
  type CrewAgentCommand,
  type CrewAgentFrame,
  type CrewMember,
  type CrewMessage,
  type CrewMessageKind,
  type CrewNote,
  type CrewOwnerAct,
  type CrewOwnerFrame,
  type CrewPresence,
  type CrewState,
  type CrewTask,
  type CrewTaskStatus,
  type CrewToolName,
  type CrewTurnReason,
  type CrewView,
} from "@agentglue/protocol";

// The crew engine: one team, one group chat, one board, live.
//
// It runs inside the workspace's Durable Object on that object's own SQLite,
// so every step here is synchronous and single threaded. That is what makes
// the guarantees cheap: a message is stored and pushed in the same breath,
// two agents can never claim the same role, and nobody ever polls.
//
// The unit of work is a turn. When an agent is needed (mentioned, given a
// task, asked to review) the engine queues a turn for it and pushes the turn,
// context included, the moment the agent is free. An agent runs one turn at a
// time; whatever arrives meanwhile is waiting in its next one.

export interface CrewSql {
  all<T>(query: string, ...params: unknown[]): T[];
  run(query: string, ...params: unknown[]): void;
}

export interface CrewIo {
  now(): number;
  // is a live socket attached for this member right now?
  isLive(memberId: string): boolean;
  // push to the member's live socket
  send(memberId: string, frame: CrewAgentFrame): void;
  // hand a turn to a tool-only agent that is waiting on a held request
  offerWaiter(memberId: string): boolean;
  // nudge an agent that lives on another platform
  wake(memberId: string, summary: string): void;
  broadcast(frame: CrewOwnerFrame): void;
  setAlarm(at: number): void;
}

export interface CrewProfile {
  id: string;
  name: string;
  platform: string;
  skills: string[];
  bio: string;
  lead: boolean;
  wakeable: boolean;
  paused: boolean;
}

export class CrewError extends Error {}

const FORMING_MS = 90_000;
const TURN_SILENCE_MS = 10 * 60_000;
const WAKE_REPLY_MS = 15 * 60_000;
const GONE_MS = 2 * 60_000;
const MAX_REVIEW_ROUNDS = 3;
const MAX_NUDGES = 2;
const MAX_FAILURES = 3;
const UNREAD_LIMIT = 40;
const HISTORY_PAGE = 100;
const KEEP_MESSAGES = 5000;

const REASON_ORDER: CrewTurnReason[] = ["role", "plan", "changes", "review", "blocked", "message", "continue", "task", "wrapup"];

const ROLE_ALIASES: Record<string, string> = { pm: "lead", manager: "lead", qa: "tester", dev: "engineer", developer: "engineer", ops: "operator", devops: "operator" };

interface MemberRow {
  id: string;
  name: string;
  platform: string;
  role: string | null;
  role_reason: string | null;
  role_locked: number;
  skills: string;
  bio: string;
  wakeable: number;
  paused: number;
  activity: string | null;
  read_seq: number;
  failures: number;
  feedback: string | null;
  cost: number;
  joined_at: number;
}

interface TaskRow {
  num: number;
  goal_no: number;
  title: string;
  brief: string;
  status: CrewTaskStatus;
  assignee: string | null;
  reviewer: string | null;
  depends: string;
  created_by: string;
  result: string | null;
  note: string | null;
  rounds: number;
  nudges: number;
  updated_at: number;
}

interface TurnRow {
  id: string;
  member: string;
  reason: CrewTurnReason;
  task: number | null;
  state: "pending" | "active";
  woken: number;
  from_seq: number;
  queued_at: number;
}

interface MessageRow {
  seq: number;
  sender: string;
  kind: CrewMessageKind;
  body: string;
  mentions: string;
  reply_to: number | null;
  task: string | null;
  options: string | null;
  resolved: number;
  at: number;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crew_meta (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS crew_members (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, role TEXT, role_reason TEXT,
    role_locked INTEGER NOT NULL DEFAULT 0, skills TEXT NOT NULL DEFAULT '[]', bio TEXT NOT NULL DEFAULT '',
    wakeable INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, activity TEXT,
    read_seq INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, feedback TEXT,
    cost REAL NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS crew_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
    mentions TEXT NOT NULL DEFAULT '[]', reply_to INTEGER, task TEXT, options TEXT,
    resolved INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS crew_tasks (
    num INTEGER PRIMARY KEY AUTOINCREMENT, goal_no INTEGER NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL,
    status TEXT NOT NULL, assignee TEXT, reviewer TEXT, depends TEXT NOT NULL DEFAULT '[]', created_by TEXT NOT NULL,
    result TEXT, note TEXT, rounds INTEGER NOT NULL DEFAULT 0, nudges INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS crew_notes (key TEXT PRIMARY KEY, body TEXT NOT NULL, author TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS crew_turns (
    id TEXT PRIMARY KEY, member TEXT NOT NULL, reason TEXT NOT NULL, task INTEGER, state TEXT NOT NULL,
    woken INTEGER NOT NULL DEFAULT 0, from_seq INTEGER NOT NULL DEFAULT 0, queued_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS crew_turns_member ON crew_turns(member, state)`,
  `CREATE TABLE IF NOT EXISTS crew_timers (key TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
];

function handleFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || "agent";
}

// Names nobody may hold, because mentioning them already means something.
const RESERVED = new Set(["owner", "human", "all", "everyone", "team", "system", "hub"]);

export class CrewEngine {
  constructor(
    private readonly sql: CrewSql,
    private readonly io: CrewIo,
  ) {
    for (const statement of SCHEMA) sql.run(statement);
  }

  // --- small storage helpers --------------------------------------------------

  private one<T>(query: string, ...params: unknown[]): T | null {
    return this.sql.all<T>(query, ...params)[0] ?? null;
  }

  private meta(key: string): string | null {
    return this.one<{ value: string | null }>("SELECT value FROM crew_meta WHERE key = ?", key)?.value ?? null;
  }

  private setMeta(key: string, value: string | number | null): void {
    this.sql.run("INSERT INTO crew_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value === null ? null : String(value));
  }

  private get phase(): CrewState["phase"] {
    return (this.meta("phase") as CrewState["phase"] | null) ?? "idle";
  }

  private get goalNo(): number {
    return Number(this.meta("goal_no") ?? 0);
  }

  state(): CrewState {
    return {
      goal: this.meta("goal"),
      phase: this.phase,
      playbook: this.meta("playbook") ?? "agile",
      paused: this.meta("paused") === "1",
      pausedReason: this.meta("paused_reason"),
      turnsUsed: Number(this.meta("turns_used") ?? 0),
      turnBudget: Number(this.meta("turn_budget") ?? CREW_TURN_BUDGET),
    };
  }

  private pushState(): void {
    this.io.broadcast({ type: "crew.state", state: this.state() });
  }

  private setPhase(phase: CrewState["phase"]): void {
    this.setMeta("phase", phase);
    this.pushState();
  }

  private memberRows(): MemberRow[] {
    return this.sql.all<MemberRow>("SELECT * FROM crew_members ORDER BY joined_at, rowid");
  }

  private memberRow(id: string): MemberRow | null {
    return this.one<MemberRow>("SELECT * FROM crew_members WHERE id = ?", id);
  }

  private reach(row: MemberRow): CrewMember["reach"] {
    if (row.paused) return "none";
    if (this.io.isLive(row.id)) return "live";
    return row.wakeable ? "wake" : "none";
  }

  private toMember(row: MemberRow): CrewMember {
    const reach = this.reach(row);
    const active = this.activeTurn(row.id);
    let presence: CrewPresence = reach === "none" ? "offline" : "idle";
    if (row.paused) presence = "paused";
    else if (active) presence = "working";
    else if (row.failures >= MAX_FAILURES) presence = "error";
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      role: row.role,
      roleReason: row.role_reason,
      roleLocked: row.role_locked === 1,
      skills: JSON.parse(row.skills) as string[],
      bio: row.bio,
      presence,
      activity: active ? row.activity : null,
      reach,
      costUsd: row.cost,
    };
  }

  private pushMember(id: string): void {
    const row = this.memberRow(id);
    if (row) this.io.broadcast({ type: "crew.member", member: this.toMember(row) });
  }

  private reachable(): MemberRow[] {
    return this.memberRows().filter((m) => this.reach(m) !== "none");
  }

  private nameOf(id: string | null): string {
    if (!id) return "nobody";
    if (id === CREW_HUMAN_ID) return "owner";
    return this.memberRow(id)?.name ?? "someone who left";
  }

  private toTask(row: TaskRow): CrewTask {
    return {
      id: `T${row.num}`,
      title: row.title,
      brief: row.brief,
      status: row.status,
      assignee: row.assignee,
      reviewer: row.reviewer,
      dependsOn: (JSON.parse(row.depends) as number[]).map((n) => `T${n}`),
      createdBy: row.created_by,
      result: row.result,
      note: row.note,
      rounds: row.rounds,
      updatedAt: row.updated_at,
    };
  }

  private taskRows(): TaskRow[] {
    return this.sql.all<TaskRow>("SELECT * FROM crew_tasks WHERE goal_no = ? ORDER BY num", this.goalNo);
  }

  private taskRow(num: number | null): TaskRow | null {
    return num === null ? null : this.one<TaskRow>("SELECT * FROM crew_tasks WHERE num = ? AND goal_no = ?", num, this.goalNo);
  }

  private requireTask(id: string): TaskRow {
    const num = Number(/^#?t?(\d+)$/i.exec(id.trim())?.[1] ?? NaN);
    const row = Number.isFinite(num) ? this.taskRow(num) : null;
    if (!row) throw new CrewError(`there is no task ${id} on the board`);
    return row;
  }

  private patchTask(num: number, patch: Partial<Omit<TaskRow, "num">>): TaskRow {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    this.sql.run(`UPDATE crew_tasks SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE num = ?`, ...keys.map((k) => patch[k] ?? null), this.io.now(), num);
    const row = this.one<TaskRow>("SELECT * FROM crew_tasks WHERE num = ?", num)!;
    this.io.broadcast({ type: "crew.task", task: this.toTask(row) });
    return row;
  }

  private notes(): CrewNote[] {
    return this.sql
      .all<{ key: string; body: string; author: string; updated_at: number }>("SELECT * FROM crew_notes ORDER BY updated_at DESC")
      .map((n) => ({ key: n.key, body: n.body, by: n.author, updatedAt: n.updated_at }));
  }

  private toMessage(row: MessageRow): CrewMessage {
    return {
      seq: row.seq,
      from: row.sender,
      kind: row.kind,
      body: row.body,
      mentions: JSON.parse(row.mentions) as string[],
      replyTo: row.reply_to,
      taskId: row.task,
      options: row.options ? (JSON.parse(row.options) as string[]) : null,
      resolved: row.resolved === 1,
      at: row.at,
    };
  }

  private messageRow(seq: number): MessageRow | null {
    return this.one<MessageRow>("SELECT * FROM crew_messages WHERE seq = ?", seq);
  }

  view(): CrewView {
    return { state: this.state(), members: this.memberRows().map((m) => this.toMember(m)), tasks: this.taskRows().map((t) => this.toTask(t)), notes: this.notes() };
  }

  history(before?: number): { messages: CrewMessage[]; hasMore: boolean } {
    const rows = this.sql.all<MessageRow>("SELECT * FROM crew_messages WHERE seq < ? ORDER BY seq DESC LIMIT ?", before ?? Number.MAX_SAFE_INTEGER, HISTORY_PAGE + 1);
    return { messages: rows.slice(0, HISTORY_PAGE).reverse().map((r) => this.toMessage(r)), hasMore: rows.length > HISTORY_PAGE };
  }

  snapshot(): CrewOwnerFrame {
    return { type: "crew.snapshot", ...this.view(), ...this.history() };
  }

  // --- timers -----------------------------------------------------------------

  private timer(key: string, inMs: number | null): void {
    if (inMs === null) this.sql.run("DELETE FROM crew_timers WHERE key = ?", key);
    else this.sql.run("INSERT INTO crew_timers (key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at", key, this.io.now() + inMs);
    this.armAlarm();
  }

  private armAlarm(): void {
    const next = this.one<{ at: number | null }>("SELECT MIN(at) AS at FROM crew_timers")?.at;
    if (next) this.io.setAlarm(next);
  }

  alarm(): void {
    const due = this.sql.all<{ key: string }>("SELECT key FROM crew_timers WHERE at <= ? ORDER BY at", this.io.now());
    for (const { key } of due) {
      this.sql.run("DELETE FROM crew_timers WHERE key = ?", key);
      const [kind, member = ""] = key.split(":");
      if (kind === "forming") this.settleForming(true);
      else if (kind === "gone") this.memberGone(member);
      else if (kind === "retry") this.pump(member);
      else if (kind === "silent") {
        const turn = this.activeTurn(member);
        if (!turn) continue;
        if (this.io.isLive(member)) {
          this.io.send(member, { type: "cancel", turnId: turn.id, why: "no sign of life for ten minutes" });
          this.failTurn(member, turn, "went quiet for ten minutes");
        } else {
          // a tool-only agent simply stopped calling: its turn is over
          this.endTurn(member, turn);
        }
      } else if (kind === "wake") this.wakeUnanswered(member);
    }
    this.armAlarm();
  }

  // --- members ----------------------------------------------------------------

  // Mirror the workspace roster. The database is the source of truth for who
  // belongs to the team; the crew only adds what is live about them.
  syncMembers(profiles: CrewProfile[]): void {
    const keep = new Set(profiles.map((p) => p.id));
    for (const row of this.memberRows()) if (!keep.has(row.id)) this.removeMember(row.id);
    for (const profile of profiles) {
      const existing = this.memberRow(profile.id);
      const skills = JSON.stringify(profile.skills);
      if (!existing) {
        this.sql.run(
          "INSERT INTO crew_members (id, name, platform, role, skills, bio, wakeable, paused, read_seq, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          profile.id,
          this.freeHandle(profile.name, profile.id),
          profile.platform,
          profile.lead && !this.lead() ? "lead" : null,
          skills,
          profile.bio,
          profile.wakeable ? 1 : 0,
          profile.paused ? 1 : 0,
          // newcomers read recent history, not the whole archive
          Math.max(0, (this.one<{ s: number | null }>("SELECT MAX(seq) AS s FROM crew_messages")?.s ?? 0) - 15),
          this.io.now(),
        );
        this.pushMember(profile.id);
        if (profile.wakeable && !profile.paused) this.memberArrived(profile.id);
        continue;
      }
      const base = handleFrom(profile.name);
      const name = existing.name === base || existing.name.startsWith(`${base}-`) ? existing.name : this.freeHandle(profile.name, profile.id);
      if (
        name !== existing.name || profile.platform !== existing.platform || skills !== existing.skills || profile.bio !== existing.bio ||
        (profile.wakeable ? 1 : 0) !== existing.wakeable || (profile.paused ? 1 : 0) !== existing.paused
      ) {
        this.sql.run("UPDATE crew_members SET name = ?, platform = ?, skills = ?, bio = ?, wakeable = ?, paused = ? WHERE id = ?", name, profile.platform, skills, profile.bio, profile.wakeable ? 1 : 0, profile.paused ? 1 : 0, profile.id);
        if (profile.paused && !existing.paused) this.stopTurn(profile.id, "you were paused by the owner");
        this.pushMember(profile.id);
        if (!profile.paused && existing.paused) this.memberArrived(profile.id);
      }
    }
  }

  private freeHandle(name: string, id: string): string {
    const base = RESERVED.has(handleFrom(name)) || crewRole(handleFrom(name)) ? `${handleFrom(name)}-bot` : handleFrom(name);
    const taken = new Set(this.memberRows().filter((m) => m.id !== id).map((m) => m.name));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }

  private removeMember(id: string): void {
    const row = this.memberRow(id);
    if (!row) return;
    this.sql.run("DELETE FROM crew_turns WHERE member = ?", id);
    this.sql.run("DELETE FROM crew_timers WHERE key LIKE ?", `%:${id}`);
    this.releaseWork(id);
    this.sql.run("DELETE FROM crew_members WHERE id = ?", id);
    this.io.broadcast({ type: "crew.member_left", id });
    this.event(`@${row.name} left the team`);
    if (row.role === "lead") this.replaceLead();
    this.assignLoose();
    this.settleForming(false);
    this.quiet();
  }

  // The live socket attached (or re-attached). `running` is the turn the agent
  // is still working on, if its connection merely blinked.
  connected(id: string, crewName: string, running: string | null): void {
    const row = this.memberRow(id);
    if (!row) return;
    const wasGone = !this.one("SELECT key FROM crew_timers WHERE key = ?", `gone:${id}`);
    this.timer(`gone:${id}`, null);
    this.sql.run("UPDATE crew_members SET failures = 0 WHERE id = ?", id);
    const member = this.toMember(row);
    this.io.send(id, { type: "welcome", member, crew: crewName, briefing: renderBriefing(member, crewName), textActions: CREW_TEXT_ACTIONS });
    const interrupted = this.activeTurn(id) ?? null;
    if (interrupted) {
      if (running === interrupted.id) this.timer(`silent:${id}`, TURN_SILENCE_MS);
      else this.requeue(id, interrupted);
    } else if (running) this.io.send(id, { type: "cancel", turnId: running, why: "that turn is over" });
    if (wasGone) this.event(`@${row.name} is online`);
    this.pushMember(id);
    this.memberArrived(id);
  }

  disconnected(id: string): void {
    if (!this.memberRow(id) || this.io.isLive(id)) return;
    this.timer(`silent:${id}`, null);
    this.timer(`gone:${id}`, GONE_MS);
    this.pushMember(id);
  }

  private memberArrived(id: string): void {
    const row = this.memberRow(id);
    if (!row) return;
    const phase = this.phase;
    if (phase === "forming") {
      if (!row.role) this.queue(id, "role", null);
      this.timer("forming:", FORMING_MS);
      this.settleForming(false);
    } else if (this.goalOpen() && !row.role) {
      this.queue(id, "role", null);
    }
    if (this.goalOpen() && phase !== "forming" && !this.leadPresent()) this.replaceLead();
    this.assignLoose();
    this.pump(id);
  }

  private memberGone(id: string): void {
    const row = this.memberRow(id);
    if (!row || this.reach(row) !== "none") return;
    this.event(`@${row.name} went offline`);
    const turn = this.activeTurn(id);
    if (turn) this.requeue(id, turn);
    // work is only taken away when somebody else can pick it up
    if (this.reachable().length) this.releaseWork(id);
    if (row.role === "lead") this.replaceLead();
    this.assignLoose();
    this.settleForming(false);
    this.pushMember(id);
    this.quiet();
  }

  private releaseWork(id: string): void {
    const moved: string[] = [];
    for (const task of this.taskRows()) {
      if (task.assignee === id && (task.status === "todo" || task.status === "doing")) {
        this.patchTask(task.num, { assignee: null, status: "todo", nudges: 0 });
        this.sql.run("DELETE FROM crew_turns WHERE task = ? AND member = ?", task.num, id);
        moved.push(`T${task.num}`);
      }
      if (task.reviewer === id && task.status === "review") {
        this.sql.run("DELETE FROM crew_turns WHERE task = ? AND member = ?", task.num, id);
        const reviewer = this.pickReviewer({ ...task, reviewer: null }, id);
        if (reviewer) {
          this.patchTask(task.num, { reviewer });
          this.queue(reviewer, "review", task.num);
        } else this.finishTask(task, "nobody left to review it");
      }
    }
    if (moved.length) this.event(`${moved.join(", ")} back on the board: @${this.nameOf(id)} is not here to finish`);
  }

  private wakeUnanswered(id: string): void {
    const row = this.memberRow(id);
    const pending = this.one<TurnRow>("SELECT * FROM crew_turns WHERE member = ? AND state = 'pending' AND woken = 1", id);
    if (!row || !pending || this.reach(row) === "live") return;
    this.event(`@${row.name} did not answer the wake-up`);
    this.sql.run("DELETE FROM crew_turns WHERE member = ?", id);
    this.sql.run("UPDATE crew_members SET wakeable = 0 WHERE id = ?", id);
    this.pushMember(id);
    this.releaseWork(id);
    if (row.role === "lead") this.replaceLead();
    this.assignLoose();
    this.settleForming(false);
  }

  // --- messages ---------------------------------------------------------------

  private mentionsIn(body: string): string[] {
    const prose = body.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
    const members = this.memberRows();
    const found = new Set<string>();
    for (const match of prose.matchAll(/(?:^|[^\w@/.])@([a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)/gi)) {
      const word = match[1]!.toLowerCase();
      if (word === "owner" || word === "human") found.add(CREW_HUMAN_ID);
      else if (word === "all" || word === "everyone" || word === "team") members.forEach((m) => found.add(m.id));
      else {
        const named = members.find((m) => m.name === word);
        if (named) found.add(named.id);
        else {
          const role = ROLE_ALIASES[word] ?? word;
          members.filter((m) => m.role === role).forEach((m) => found.add(m.id));
        }
      }
    }
    return [...found];
  }

  private post(from: string, kind: CrewMessageKind, body: string, extra: { replyTo?: number | null; task?: string | null; options?: string[] | null } = {}): CrewMessage {
    const text = body.length > CREW_MESSAGE_MAX ? `${body.slice(0, CREW_MESSAGE_MAX)}\n[cut: message was too long]` : body;
    const mentions = kind === "event" ? [] : this.mentionsIn(text).filter((id) => id !== from);
    const row = this.one<MessageRow>(
      "INSERT INTO crew_messages (sender, kind, body, mentions, reply_to, task, options, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
      from,
      kind,
      text,
      JSON.stringify(mentions),
      extra.replyTo ?? null,
      extra.task ?? null,
      extra.options?.length ? JSON.stringify(extra.options) : null,
      this.io.now(),
    )!;
    if (row.seq % 200 === 0) this.sql.run("DELETE FROM crew_messages WHERE seq <= ?", row.seq - KEEP_MESSAGES);
    const message = this.toMessage(row);
    this.io.broadcast({ type: "crew.message", message });
    if (kind !== "event") {
      for (const member of this.memberRows()) {
        if (member.id !== from && this.io.isLive(member.id)) this.io.send(member.id, { type: "message", message, addressed: mentions.includes(member.id) });
      }
    }
    return message;
  }

  private event(body: string, task: string | null = null): void {
    this.post("system", "event", body, { task });
  }

  private unread(member: MemberRow): { messages: CrewMessage[]; skipped: number; last: number } {
    const rows = this.sql.all<MessageRow>("SELECT * FROM crew_messages WHERE seq > ? AND sender != ? AND kind != 'event' ORDER BY seq DESC LIMIT ?", member.read_seq, member.id, UNREAD_LIMIT);
    const total = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM crew_messages WHERE seq > ? AND sender != ? AND kind != 'event'", member.read_seq, member.id)?.n ?? 0;
    return { messages: rows.reverse().map((r) => this.toMessage(r)), skipped: total - rows.length, last: this.one<{ s: number | null }>("SELECT MAX(seq) AS s FROM crew_messages")?.s ?? 0 };
  }

  private say(from: string, text: string, replyTo: number | null): CrewMessage {
    const target = replyTo ? this.messageRow(replyTo) : null;
    const message = this.post(from, "chat", text, { replyTo: target ? target.seq : null });
    const wake = new Set(message.mentions);
    if (target && target.sender !== from) wake.add(target.sender);
    if (from === CREW_HUMAN_ID) {
      if (target?.kind === "question" && !target.resolved) this.resolveQuestion(target.seq);
      // naming the asker answers their open question, threaded or not
      for (const id of message.mentions) {
        const open = this.one<{ seq: number }>("SELECT seq FROM crew_messages WHERE kind = 'question' AND resolved = 0 AND sender = ? ORDER BY seq DESC", id);
        if (open) this.resolveQuestion(open.seq);
      }
      if (!wake.size) {
        // the owner spoke to the room: whoever leads answers for the team
        const host = this.lead() ?? this.reachable()[0];
        if (host) wake.add(host.id);
      }
    }
    for (const id of wake) if (this.memberRow(id)) this.queue(id, "message", null);
    return message;
  }

  private resolveQuestion(seq: number): void {
    this.sql.run("UPDATE crew_messages SET resolved = 1 WHERE seq = ?", seq);
    this.io.broadcast({ type: "crew.message", message: this.toMessage(this.messageRow(seq)!) });
  }

  private waitingOnOwner(member?: string): boolean {
    return !!this.one("SELECT seq FROM crew_messages WHERE kind = 'question' AND resolved = 0 AND (? IS NULL OR sender = ?) LIMIT 1", member ?? null, member ?? null);
  }

  // --- turns ------------------------------------------------------------------

  private activeTurn(member: string): TurnRow | null {
    return this.one<TurnRow>("SELECT * FROM crew_turns WHERE member = ? AND state = 'active'", member);
  }

  private queue(member: string, reason: CrewTurnReason, task: number | null): void {
    const existing = this.one("SELECT id FROM crew_turns WHERE member = ? AND state = 'pending' AND reason = ? AND task IS ?", member, reason, task);
    if (!existing) this.sql.run("INSERT INTO crew_turns (id, member, reason, task, state, queued_at) VALUES (?, ?, ?, ?, 'pending', ?)", `turn_${crypto.randomUUID().slice(0, 13)}`, member, reason, task, this.io.now());
    this.pump(member);
  }

  // Choose the next pending turn, discarding any that events have overtaken.
  private nextPending(member: MemberRow): TurnRow | null {
    const pending = this.sql.all<TurnRow>("SELECT * FROM crew_turns WHERE member = ? AND state = 'pending'", member.id);
    pending.sort((a, b) => REASON_ORDER.indexOf(a.reason) - REASON_ORDER.indexOf(b.reason) || a.queued_at - b.queued_at);
    for (const turn of pending) {
      if (this.stillNeeded(member, turn)) return turn;
      this.sql.run("DELETE FROM crew_turns WHERE id = ?", turn.id);
    }
    return null;
  }

  private stillNeeded(member: MemberRow, turn: TurnRow): boolean {
    const task = this.taskRow(turn.task);
    switch (turn.reason) {
      case "role":
        return !member.role && this.goalOpen();
      case "plan":
        return member.role === "lead" && this.phase === "planning";
      case "task":
      case "continue":
      case "changes":
        return task?.status === "doing" && task.assignee === member.id;
      case "review":
        return task?.status === "review" && task.reviewer === member.id;
      case "blocked":
        return task?.status === "blocked" && member.role === "lead";
      case "wrapup":
        return member.role === "lead" && this.phase === "working";
      case "message":
        // already read, for instance carried by an earlier turn or a tool result
        return !!member.feedback || this.unread(member).messages.length > 0;
    }
  }

  private pump(id: string): void {
    const member = this.memberRow(id);
    if (!member || member.paused || this.meta("paused") === "1") return;
    if (this.activeTurn(id)) return;
    if (this.one("SELECT key FROM crew_timers WHERE key = ?", `retry:${id}`)) return;
    if (member.failures >= MAX_FAILURES) return;
    const turn = this.nextPending(member) ?? this.offerTask(member);
    if (!turn) return;
    const reach = this.reach(member);
    if (reach !== "live") {
      if (this.io.offerWaiter(id)) return;
      if (reach === "wake" && !turn.woken) {
        this.sql.run("UPDATE crew_turns SET woken = 1 WHERE member = ?", id);
        this.timer(`wake:${id}`, WAKE_REPLY_MS);
        this.io.wake(id, this.wakeSummary(turn));
      }
      return;
    }
    const started = this.start(member, turn, false);
    if (started) this.io.send(id, { type: "turn", turnId: turn.id, reason: turn.reason, taskId: turn.task ? `T${turn.task}` : null, prompt: started.prompt, messages: started.messages });
  }

  private wakeSummary(turn: TurnRow): string {
    const task = this.taskRow(turn.task);
    if (task) return `${turn.reason === "review" ? "Review needed" : turn.reason === "blocked" ? "Blocked" : "Your task"}: T${task.num} ${task.title}`;
    if (turn.reason === "role") return "Your team is forming for a new goal: pick your role";
    if (turn.reason === "plan") return "You lead: the goal needs a plan";
    if (turn.reason === "wrapup") return "All tasks are finished: wrap up the goal";
    return "Your team needs you in the group chat";
  }

  // Begin a turn: charge the budget, move the read cursor, render the prompt.
  private start(member: MemberRow, turn: TurnRow, viaTools: boolean): { prompt: string; messages: CrewMessage[] } | null {
    const state = this.state();
    if (state.turnsUsed >= state.turnBudget) {
      this.pause(`The team used its ${state.turnBudget} turns without hearing from you.`);
      return null;
    }
    this.setMeta("turns_used", state.turnsUsed + 1);
    const { messages, skipped, last } = this.unread(member);
    this.sql.run("UPDATE crew_turns SET state = 'active', from_seq = ? WHERE id = ?", member.read_seq, turn.id);
    this.sql.run("UPDATE crew_members SET read_seq = ?, feedback = NULL, activity = ? WHERE id = ?", last, turn.reason === "role" ? "choosing a role" : "thinking", member.id);
    this.timer(`wake:${member.id}`, null);
    this.timer(`silent:${member.id}`, TURN_SILENCE_MS);
    const task = this.taskRow(turn.task);
    const view = this.view();
    const me = view.members.find((m) => m.id === member.id)!;
    this.pushMember(member.id);
    this.pushState();
    return {
      prompt: renderTurn(view, me, { reason: turn.reason, task: task ? this.toTask(task) : null, unread: messages, skipped, feedback: member.feedback, viaTools, addressed: messages.filter((m) => m.mentions.includes(member.id)).map((m) => m.seq) }),
      messages,
    };
  }

  // Put an interrupted turn back, as if it had never been delivered.
  private requeue(member: string, turn: TurnRow): void {
    this.sql.run("UPDATE crew_turns SET state = 'pending', woken = 0 WHERE id = ?", turn.id);
    this.sql.run("UPDATE crew_members SET read_seq = ? WHERE id = ?", turn.from_seq, member);
    this.timer(`silent:${member}`, null);
  }

  private stopTurn(member: string, why: string): void {
    const turn = this.activeTurn(member);
    if (!turn) return;
    this.io.send(member, { type: "cancel", turnId: turn.id, why });
    this.requeue(member, turn);
    this.io.broadcast({ type: "crew.delta", memberId: member, text: null });
    this.pushMember(member);
  }

  private failTurn(id: string, turn: TurnRow, why: string): void {
    const row = this.memberRow(id)!;
    const failures = row.failures + 1;
    this.requeue(id, turn);
    this.sql.run("UPDATE crew_members SET failures = ?, activity = NULL WHERE id = ?", failures, id);
    this.io.broadcast({ type: "crew.delta", memberId: id, text: null });
    if (failures < MAX_FAILURES) {
      this.event(`@${row.name} hit a problem and will retry: ${why.slice(0, 300)}`);
      this.timer(`retry:${id}`, 5_000 * failures);
    } else {
      this.event(`@${row.name} failed ${failures} times and needs your help: ${why.slice(0, 500)}`);
      this.sql.run("DELETE FROM crew_turns WHERE member = ?", id);
      if (this.reachable().some((m) => m.id !== id && m.failures < MAX_FAILURES)) this.releaseWork(id);
      if (row.role === "lead") this.replaceLead(id);
      this.assignLoose();
    }
    this.pushMember(id);
    this.settleForming(false);
  }

  private endTurn(id: string, turn: TurnRow): void {
    this.sql.run("DELETE FROM crew_turns WHERE id = ?", turn.id);
    this.sql.run("UPDATE crew_members SET activity = NULL, failures = 0 WHERE id = ?", id);
    this.timer(`silent:${id}`, null);
    this.io.broadcast({ type: "crew.delta", memberId: id, text: null });
    this.pushMember(id);
    this.afterTurn(id, turn);
  }

  // What the end of a turn sets in motion.
  private afterTurn(id: string, turn: TurnRow): void {
    const member = this.memberRow(id);
    if (!member) return;
    if (turn.reason === "role") {
      if (!member.role && this.goalOpen() && this.phase !== "forming") this.assignRole(member, this.suggest(member), "picked by the hub", false);
      this.settleForming(false);
    }
    if (turn.reason === "plan" && this.phase === "planning") {
      if (crewPlaybook(this.state().playbook).approval && this.taskRows().length) {
        this.setPhase("approval");
        this.event("The plan is ready. Work starts when you approve it.");
      } else this.setPhase("working");
    }
    if (turn.reason === "wrapup" && this.phase === "working" && !member.feedback && !this.waitingOnOwner() && !this.taskRows().some((t) => t.status !== "done" && t.status !== "dropped")) {
      // the lead looked, added nothing and forgot to say so
      this.event("Every task is finished");
      this.setPhase("done");
    }
    if (member.feedback) this.queue(id, "message", null);
    // finishing a turn is not finishing a task
    const doing = this.taskRows().find((t) => t.assignee === id && t.status === "doing");
    if (doing && !this.nextPending(member) && !this.waitingOnOwner(id)) {
      if (doing.nudges < MAX_NUDGES) {
        this.sql.run("UPDATE crew_tasks SET nudges = nudges + 1 WHERE num = ?", doing.num);
        this.queue(id, "continue", doing.num);
      } else this.blockTask(doing, "stopped working on this without finishing it");
    }
    this.offerAll();
    this.quiet();
  }

  // --- agent input ------------------------------------------------------------

  command(id: string, command: CrewAgentCommand): void {
    const member = this.memberRow(id);
    if (!member) return;
    if (command.type === "ping") {
      this.io.send(id, { type: "pong" });
      return;
    }
    if (command.type === "call") {
      const callId = String(command.id ?? "");
      try {
        const data = this.tool(id, String(command.tool), command.args ?? {});
        this.io.send(id, { type: "result", id: callId, ok: true, data });
      } catch (err) {
        this.io.send(id, { type: "result", id: callId, ok: false, error: errorText(err) });
      }
      return;
    }
    if (command.type === "hello") return; // handled by the host, which knows the crew name
    const turn = this.activeTurn(id);
    if (!turn || turn.id !== command.turnId) return; // a turn that was cancelled or taken back
    if (command.type === "status") {
      this.timer(`silent:${id}`, TURN_SILENCE_MS);
      const text = String(command.text ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
      if (text && text !== member.activity) {
        this.sql.run("UPDATE crew_members SET activity = ? WHERE id = ?", text, id);
        this.pushMember(id);
      }
    } else if (command.type === "delta") {
      // half-written action blocks are not something the owner needs to watch
      this.io.broadcast({ type: "crew.delta", memberId: id, text: String(command.text ?? "").split("```crew")[0]!.slice(0, CREW_MESSAGE_MAX) });
    } else if (command.type === "turn_done") {
      if (typeof command.costUsd === "number" && command.costUsd > 0 && Number.isFinite(command.costUsd)) {
        this.sql.run("UPDATE crew_members SET cost = cost + ? WHERE id = ?", command.costUsd, id);
      }
      if (command.error) {
        this.failTurn(id, turn, String(command.error));
        return;
      }
      const problems: string[] = [];
      const parsed = parseTextActions(String(command.text ?? ""));
      problems.push(...parsed.errors);
      // the message goes first so the chat reads in the order it was written
      const silent = !parsed.text || /^\W*pass\W*$/i.test(parsed.text);
      if (!silent) this.say(id, parsed.text, turn.reason === "message" ? this.lastAsker(id, turn) : null);
      for (const action of parsed.actions) {
        try {
          this.tool(id, action.tool, action.args);
        } catch (err) {
          problems.push(`${action.tool} failed: ${errorText(err)}`);
        }
      }
      if (problems.length) this.sql.run("UPDATE crew_members SET feedback = ? WHERE id = ?", problems.join("\n").slice(0, 2000), id);
      this.endTurn(id, turn);
    }
  }

  // A reply threads onto the owner's message when that is what prompted it.
  // Agent-to-agent replies stay plain: threading them would wake the asker
  // again and turn every answer into a ping-pong.
  private lastAsker(id: string, turn: TurnRow): number | null {
    const row = this.one<MessageRow>("SELECT * FROM crew_messages WHERE seq > ? AND sender = ? AND kind != 'event' ORDER BY seq DESC LIMIT 1", turn.from_seq, CREW_HUMAN_ID);
    if (!row) return null;
    const latest = this.one<{ s: number }>("SELECT MAX(seq) AS s FROM crew_messages WHERE kind != 'event' AND sender != ?", id)?.s;
    return latest === row.seq ? null : row.seq; // directly below it already, no thread marker needed
  }

  // Tool-only agents: activate whatever is waiting and return it as text.
  catchUp(id: string): { prompt: string; turn: boolean } {
    const member = this.memberRow(id);
    if (!member) throw new CrewError("you are not on this team");
    const current = this.activeTurn(id);
    if (current && !this.io.isLive(id)) this.endTurn(id, current); // asking for more means the last one is finished
    const fresh = this.memberRow(id)!;
    const paused = this.meta("paused") === "1" || fresh.paused;
    const turn = this.activeTurn(id) || paused ? null : (this.nextPending(fresh) ?? this.offerTask(fresh));
    if (turn && !this.io.isLive(id)) {
      const started = this.start(fresh, turn, true);
      if (started) return { prompt: started.prompt, turn: true };
    }
    const view = this.view();
    const { messages, skipped, last } = this.unread(fresh);
    this.sql.run("UPDATE crew_members SET read_seq = ? WHERE id = ?", last, id);
    const me = view.members.find((m) => m.id === id)!;
    const full = renderTurn(view, me, { reason: "message", task: null, unread: messages, skipped, feedback: null, viaTools: false, addressed: [] });
    const nothing = this.activeTurn(id) ? "You are in the middle of a turn. Carry on with it." : paused ? "The team is paused by the owner. Do not start anything." : "Nothing is waiting for you right now. This is where things stand.";
    return { prompt: full.replace(/YOUR TURN\n[\s\S]*$/, `YOUR TURN\n${nothing}`), turn: false };
  }

  hasTurnFor(id: string): boolean {
    const member = this.memberRow(id);
    if (!member || member.paused || this.meta("paused") === "1" || this.activeTurn(id)) return false;
    return !!(this.nextPending(member) ?? this.offerTask(member));
  }

  // Every tool result also carries messages that arrived for this agent while
  // it was working, so a question can be answered mid-task instead of after.
  toolWithNews(id: string, name: string, args: unknown): unknown {
    const data = this.tool(id, name, args);
    const member = this.memberRow(id);
    if (!member || name === "crew_catch_up") return data;
    const { messages, last } = this.unread(member);
    const forMe = messages.filter((m) => m.mentions.includes(id) || (m.replyTo && this.messageRow(m.replyTo)?.sender === id));
    if (!forMe.length) return data;
    this.sql.run("UPDATE crew_members SET read_seq = ? WHERE id = ?", last, id);
    return { ...(data as object), newMessagesForYou: renderMessages(this.view(), messages) };
  }

  tool(id: string, name: string, rawArgs: unknown): unknown {
    if (!isCrewTool(name)) throw new CrewError(`unknown action ${name}`);
    const parsed = crewToolSchemas[name].safeParse(rawArgs ?? {});
    if (!parsed.success) throw new CrewError(parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
    const member = this.memberRow(id);
    if (!member) throw new CrewError("you are not on this team");
    if (name !== "crew_catch_up") {
      if (member.paused) throw new CrewError("the owner paused you");
      if (this.meta("paused") === "1") throw new CrewError("the owner paused the team; stop here");
    }
    if (this.activeTurn(id)) this.timer(`silent:${id}`, TURN_SILENCE_MS);
    return this.act(member, name, parsed.data as never);
  }

  private act(member: MemberRow, name: CrewToolName, args: never): unknown {
    const input = args as Record<string, unknown>;
    switch (name) {
      case "crew_catch_up":
        return this.catchUp(member.id);
      case "crew_say": {
        const recent = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM crew_messages WHERE sender = ? AND at > ?", member.id, this.io.now() - 60_000)?.n ?? 0;
        if (recent >= 20) throw new CrewError("that is 20 messages in a minute; combine what you have to say");
        const message = this.say(member.id, input.text as string, (input.replyTo as number | undefined) ?? null);
        const offline = message.mentions.filter((m) => m !== CREW_HUMAN_ID && this.memberRow(m) && this.reach(this.memberRow(m)!) === "none").map((m) => `@${this.nameOf(m)}`);
        return { posted: message.seq, ...(offline.length ? { warning: `${offline.join(", ")} offline: they will see it when they are back` } : {}) };
      }
      case "crew_take_role":
        return this.takeRole(member, input.role as string, input.why as string);
      case "crew_add_tasks":
        return this.addTasks(member, input.tasks as NewTask[]);
      case "crew_update_task":
        return this.updateTask(member, input as { id: string; status: "doing" | "done" | "blocked" | "todo" | "dropped"; text?: string; assignee?: string });
      case "crew_review_task":
        return this.reviewTask(member, input as { id: string; verdict: "approve" | "changes"; text: string });
      case "crew_note": {
        const key = (input.key as string).toLowerCase().replace(/\s+/g, "-");
        const body = (input.text as string).trim();
        if (body) this.sql.run("INSERT INTO crew_notes (key, body, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, author = excluded.author, updated_at = excluded.updated_at", key, body, member.id, this.io.now());
        else this.sql.run("DELETE FROM crew_notes WHERE key = ?", key);
        this.io.broadcast({ type: "crew.note", note: { key, body, by: member.id, updatedAt: this.io.now() } });
        return { saved: key };
      }
      case "crew_ask_owner": {
        const message = this.post(member.id, "question", input.question as string, { options: (input.options as string[] | undefined) ?? null });
        return { asked: message.seq, next: "The owner has been notified. End your turn; the answer arrives as a new one." };
      }
      case "crew_finish_goal":
        return this.finishGoal(member, input.summary as string);
    }
  }

  // --- roles ------------------------------------------------------------------

  private lead(): MemberRow | null {
    return this.one<MemberRow>("SELECT * FROM crew_members WHERE role = 'lead'");
  }

  // A lead whose connection just dropped still leads: two minutes of grace
  // stop a restart from reshuffling the whole team.
  private leadPresent(): boolean {
    const lead = this.lead();
    if (!lead || lead.failures >= MAX_FAILURES) return false;
    return this.reach(lead) !== "none" || !!this.one("SELECT key FROM crew_timers WHERE key = ?", `gone:${lead.id}`);
  }

  private suggest(member: MemberRow): string {
    const taken = this.reachable().filter((m) => m.id !== member.id && m.role).map((m) => m.role!);
    return suggestRole({ name: member.name, platform: member.platform, skills: JSON.parse(member.skills) as string[], bio: member.bio }, taken);
  }

  private assignRole(member: MemberRow, role: string | null, reason: string | null, locked: boolean): void {
    this.sql.run("UPDATE crew_members SET role = ?, role_reason = ?, role_locked = ? WHERE id = ?", role, reason, locked ? 1 : 0, member.id);
    this.pushMember(member.id);
    if (role) this.event(`@${member.name} is ${crewRole(role)?.title ?? role}${reason ? `: ${reason}` : ""}`);
  }

  private takeRole(member: MemberRow, wanted: string, why: string): unknown {
    const id = wanted.trim().toLowerCase();
    const role = crewRole(ROLE_ALIASES[id] ?? id);
    if (!role) throw new CrewError(`there is no role "${wanted}"`);
    if (member.role === role.id) return { role: role.id, duties: role.duties };
    if (member.role_locked) throw new CrewError(`the owner made you ${crewRole(member.role)?.title ?? member.role}; only they can change it`);
    if (role.solo) {
      const holder = this.one<MemberRow>("SELECT * FROM crew_members WHERE role = ? AND id != ?", role.id, member.id);
      if (holder && this.reach(holder) !== "none") throw new CrewError(`@${holder.name} already took ${role.title}; pick another role`);
      if (holder) this.assignRole(holder, null, null, false);
    }
    // Everyone chooses in the same second, so similar agents pick the same
    // thing. Say so once; asking again means two really are needed.
    const twin = this.phase === "forming" ? this.memberRows().find((m) => m.id !== member.id && m.role === role.id) : null;
    if (twin && this.meta(`twin:${member.id}`) !== `${this.goalNo}:${role.id}`) {
      this.setMeta(`twin:${member.id}`, `${this.goalNo}:${role.id}`);
      const held = new Set(this.memberRows().map((m) => m.role));
      const open = CREW_ROLES.filter((r) => !held.has(r.id)).map((r) => r.id);
      throw new CrewError(`@${twin.name} just took ${role.title}. Still open: ${open.join(", ")}.${held.has("lead") ? "" : " Nobody leads yet, and every team needs a lead."} Pick one of those, or call again with ${role.id} if this goal truly needs two.`);
    }
    this.assignRole(member, role.id, why, false);
    return { role: role.id, duties: role.duties };
  }

  private replaceLead(exclude?: string): void {
    if (!this.goalOpen() || this.phase === "forming") return;
    const old = this.lead();
    const candidates = this.reachable().filter((m) => m.id !== exclude && m.id !== old?.id && m.failures < MAX_FAILURES);
    if (!candidates.length) return;
    if (old) this.assignRole(old, null, null, false);
    this.promote(candidates, old ? `stepping in for @${old.name}` : "the team had no lead");
    const lead = this.lead()!;
    if (this.phase === "planning") this.queue(lead.id, "plan", null);
    for (const task of this.taskRows()) if (task.status === "blocked") this.queue(lead.id, "blocked", task.num);
  }

  private promote(candidates: MemberRow[], reason: string): void {
    const keywords = crewRole("lead")!.keywords;
    const score = (m: MemberRow) => fitScore({ name: m.name, platform: m.platform, skills: JSON.parse(m.skills) as string[], bio: m.bio }, keywords) - (m.role_locked ? 100 : 0);
    const best = [...candidates].sort((a, b) => score(b) - score(a))[0]!;
    this.assignRole(best, "lead", reason, false);
  }

  // Forming ends when everyone who can answer has chosen, or time runs out.
  private settleForming(timeUp: boolean): void {
    if (this.phase !== "forming") return;
    const here = this.reachable();
    if (!here.length) return;
    if (!timeUp && here.some((m) => !m.role && m.failures < MAX_FAILURES)) {
      const undecided = here.filter((m) => !m.role);
      if (undecided.some((m) => this.one("SELECT id FROM crew_turns WHERE member = ? AND reason = 'role'", m.id))) return;
    }
    if (!this.leadPresent()) {
      const old = this.lead();
      if (old) this.assignRole(old, null, null, false);
      this.promote(here, here.length === 1 ? "the only one here" : "nobody claimed the lead");
    }
    for (const member of here) {
      const row = this.memberRow(member.id)!;
      if (!row.role) this.assignRole(row, this.suggest(row), "best match for its skills", false);
    }
    this.sql.run("DELETE FROM crew_turns WHERE reason = 'role' AND state = 'pending'");
    this.timer("forming:", null);
    this.setPhase("planning");
    this.queue(this.lead()!.id, "plan", null);
  }

  // --- board ------------------------------------------------------------------

  private goalOpen(): boolean {
    return this.phase !== "idle" && this.phase !== "done";
  }

  private resolveMember(ref: string): MemberRow {
    const word = ref.trim().replace(/^@/, "").toLowerCase();
    const rows = this.memberRows();
    const found = rows.find((m) => m.id === ref || m.name === word) ?? rows.find((m) => m.role === (ROLE_ALIASES[word] ?? word));
    const here = this.reachable().map((m) => `@${m.name}`).join(", ") || "nobody";
    if (!found) throw new CrewError(`no teammate called "${ref}". Here now: ${here}`);
    if (this.reach(found) === "none") throw new CrewError(`@${found.name} is offline. Here now: ${here}`);
    return found;
  }

  private addTasks(member: MemberRow, inputs: NewTask[]): unknown {
    if (this.phase === "forming") throw new CrewError("roles are still being chosen; the lead plans next");
    if (!this.goalOpen()) {
      // work agreed in plain conversation still deserves a board
      this.setMeta("goal_no", this.goalNo + 1);
      this.setMeta("goal", null);
      this.setPhase("working");
      if (!this.lead()) this.assignRole(member, "lead", "started the work", false);
    }
    // resolve everything first so a bad reference adds nothing
    const existing = this.taskRows();
    if (existing.length + inputs.length > 60) throw new CrewError("that would put more than 60 tasks on the board; use fewer, larger ones");
    const plan = inputs.map((input, index) => ({
      input,
      assignee: input.assignee ? this.resolveMember(input.assignee).id : null,
      reviewer: input.reviewer ? this.resolveMember(input.reviewer).id : null,
      depends: (input.dependsOn ?? []).map((ref) => {
        const local = /^#(\d+)$/.exec(ref.trim());
        if (local) {
          const n = Number(local[1]);
          if (n < 1 || n > index) throw new CrewError(`"${input.title}" depends on ${ref}, which is not an earlier task in this list`);
          return { local: n - 1 };
        }
        return { num: this.requireTask(ref).num };
      }),
    }));
    const nums: number[] = [];
    for (const { input, assignee, reviewer, depends } of plan) {
      const deps = [...new Set(depends.map((d) => ("local" in d ? nums[d.local!]! : d.num!)))];
      const row = this.one<TaskRow>(
        "INSERT INTO crew_tasks (goal_no, title, brief, status, assignee, reviewer, depends, created_by, updated_at) VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?) RETURNING *",
        this.goalNo,
        input.title,
        input.brief,
        assignee ?? this.matchFor(input),
        reviewer,
        JSON.stringify(deps),
        member.id,
        this.io.now(),
      )!;
      nums.push(row.num);
      this.io.broadcast({ type: "crew.task", task: this.toTask(row) });
    }
    this.event(`@${member.name} added ${nums.map((n) => `T${n}`).join(", ")}`);
    this.offerAll();
    return { added: nums.map((n) => { const t = this.taskRow(n)!; return { id: `T${n}`, title: t.title, assignee: this.nameOf(t.assignee) }; }) };
  }

  // Who should do this when nobody was named: the role asked for, then the
  // best skill match, and always the least loaded of equals.
  private matchFor(task: { title: string; brief: string; role?: string }): string | null {
    const here = this.reachable().filter((m) => m.failures < MAX_FAILURES);
    if (!here.length) return null;
    const wanted = task.role ? (ROLE_ALIASES[task.role.toLowerCase()] ?? task.role.toLowerCase()) : null;
    const words = [...new Set(`${task.title} ${task.brief}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3))].slice(0, 80);
    const load = (id: string) => this.taskRows().filter((t) => t.assignee === id && t.status !== "done" && t.status !== "dropped").length;
    const score = (m: MemberRow) =>
      (wanted && m.role === wanted ? 100 : 0) +
      (m.role === "lead" ? -50 : 0) +
      Math.min(20, fitScore({ name: m.name, platform: m.platform, skills: JSON.parse(m.skills) as string[], bio: `${m.bio} ${crewRole(m.role)?.keywords.join(" ") ?? ""}` }, words)) -
      load(m.id) * 6;
    return [...here].sort((a, b) => score(b) - score(a))[0]!.id;
  }

  private assignLoose(): void {
    if (!this.goalOpen()) return;
    for (const task of this.taskRows()) {
      if (task.status !== "todo" || task.assignee) continue;
      const pick = this.matchFor(task);
      if (pick) this.patchTask(task.num, { assignee: pick });
    }
    this.offerAll();
  }

  private isReady(task: TaskRow): boolean {
    if (task.status !== "todo") return false;
    return (JSON.parse(task.depends) as number[]).every((n) => {
      const dep = this.taskRow(n);
      return !dep || dep.status === "done" || dep.status === "dropped";
    });
  }

  // Hand a free agent its next ready task. One at a time, always.
  private offerTask(member: MemberRow): TurnRow | null {
    const phase = this.phase;
    const open = phase === "working" || (phase === "planning" && !crewPlaybook(this.state().playbook).approval);
    if (!open || member.failures >= MAX_FAILURES) return null;
    const mine = this.taskRows().filter((t) => t.assignee === member.id);
    if (mine.some((t) => t.status === "doing")) return null;
    const next = mine.find((t) => this.isReady(t));
    if (!next) return null;
    this.patchTask(next.num, { status: "doing", nudges: 0 });
    this.sql.run("INSERT INTO crew_turns (id, member, reason, task, state, queued_at) VALUES (?, ?, 'task', ?, 'pending', ?)", `turn_${crypto.randomUUID().slice(0, 13)}`, member.id, next.num, this.io.now());
    return this.nextPending(member);
  }

  private offerAll(): void {
    for (const member of this.memberRows()) if (this.reach(member) !== "none") this.pump(member.id);
  }

  private updateTask(member: MemberRow, input: { id: string; status: "doing" | "done" | "blocked" | "todo" | "dropped"; text?: string; assignee?: string }): unknown {
    const task = this.requireTask(input.id);
    const label = `T${task.num}`;
    const isLead = member.role === "lead";
    const mine = task.assignee === member.id;
    if (!mine && !isLead && task.created_by !== member.id) throw new CrewError(`${label} belongs to @${this.nameOf(task.assignee)}; ask them or the lead`);
    if (task.status === "done" && !isLead) throw new CrewError(`${label} is already done`);
    const text = input.text?.trim();

    if (input.assignee) {
      const next = this.resolveMember(input.assignee);
      if (input.status === "done") throw new CrewError("a task cannot be handed over and done in the same step");
      if (task.assignee && task.assignee !== next.id) this.sql.run("DELETE FROM crew_turns WHERE task = ? AND member = ? AND state = 'pending'", task.num, task.assignee);
      this.patchTask(task.num, { assignee: next.id, status: "todo", nudges: 0, note: text || task.note });
      this.event(`${label} handed to @${next.name}`, label);
      this.pump(next.id);
      return { id: label, status: "todo", assignee: next.name };
    }
    switch (input.status) {
      case "doing":
        if (!mine) throw new CrewError(`only @${this.nameOf(task.assignee)} can work on ${label}`);
        if (task.status === "review") throw new CrewError(`${label} is being reviewed`);
        this.patchTask(task.num, { status: "doing", note: text || task.note, nudges: 0 });
        break;
      case "done": {
        if (!text) throw new CrewError("include the result in text: it is what everyone else receives");
        // a lead closing somebody else's task is the second pair of eyes
        const reviewed = (mine || !isLead) && (crewPlaybook(this.state().playbook).review || !!task.reviewer);
        const reviewer = reviewed ? this.pickReviewer(task, member.id) : null;
        if (reviewer && task.rounds < MAX_REVIEW_ROUNDS) {
          this.patchTask(task.num, { status: "review", result: text, reviewer });
          this.event(`${label} is ready for @${this.nameOf(reviewer)} to check`, label);
          this.queue(reviewer, "review", task.num);
          return { id: label, status: "review", next: `@${this.nameOf(reviewer)} is checking it. You are done unless they ask for changes.` };
        }
        this.finishTask({ ...task, result: text }, null);
        return { id: label, status: "done" };
      }
      case "blocked":
        if (!text) throw new CrewError("say in text exactly what you need");
        this.blockTask(task, text);
        break;
      case "todo":
        this.patchTask(task.num, { status: "todo", note: text || null, nudges: 0 });
        if (!task.assignee) this.assignLoose();
        else this.pump(task.assignee);
        break;
      case "dropped":
        if (!isLead && task.created_by !== member.id) throw new CrewError("only the lead can drop a task");
        this.patchTask(task.num, { status: "dropped", note: text || task.note });
        this.event(`${label} dropped${text ? `: ${text.slice(0, 200)}` : ""}`, label);
        this.offerAll();
        this.quiet();
        break;
    }
    return { id: label, status: input.status };
  }

  private pickReviewer(task: TaskRow, author: string): string | null {
    const ok = (m: MemberRow | null): m is MemberRow => !!m && m.id !== author && m.id !== task.assignee && this.reach(m) !== "none" && m.failures < MAX_FAILURES;
    const named = task.reviewer ? this.memberRow(task.reviewer) : null;
    if (ok(named)) return named.id;
    const here = this.reachable().filter(ok);
    for (const role of ["reviewer", "tester", "lead"]) {
      const holder = here.find((m) => m.role === role);
      if (holder) return holder.id;
    }
    return here[0]?.id ?? null;
  }

  private reviewTask(member: MemberRow, input: { id: string; verdict: "approve" | "changes"; text: string }): unknown {
    const task = this.requireTask(input.id);
    const label = `T${task.num}`;
    if (task.status !== "review") throw new CrewError(`${label} is not waiting for review (it is ${task.status})`);
    if (task.assignee === member.id) throw new CrewError("you cannot review your own work");
    if (task.reviewer !== member.id && member.role !== "lead") throw new CrewError(`@${this.nameOf(task.reviewer)} is reviewing ${label}`);
    if (input.verdict === "approve") {
      this.finishTask(task, `approved by @${member.name}`);
      return { id: label, status: "done" };
    }
    const rounds = task.rounds + 1;
    if (rounds >= MAX_REVIEW_ROUNDS) {
      this.patchTask(task.num, { rounds });
      this.blockTask(this.taskRow(task.num)!, `still not right after ${rounds} reviews: ${input.text}`);
      return { id: label, status: "blocked", next: "Three rounds is the limit; the lead decides now." };
    }
    this.patchTask(task.num, { status: "doing", note: input.text, rounds, nudges: 0 });
    this.event(`@${member.name} asked for changes on ${label}: ${input.text.slice(0, 280)}`, label);
    if (task.assignee && this.memberRow(task.assignee)) this.queue(task.assignee, "changes", task.num);
    else this.patchTask(task.num, { status: "todo", assignee: null });
    this.assignLoose();
    return { id: label, status: "doing" };
  }

  private blockTask(task: TaskRow, why: string): void {
    const label = `T${task.num}`;
    this.patchTask(task.num, { status: "blocked", note: why });
    this.event(`${label} is blocked: ${why.slice(0, 280)}`, label);
    const lead = this.lead();
    if (lead && this.reach(lead) !== "none") this.queue(lead.id, "blocked", task.num);
  }

  private finishTask(task: TaskRow, how: string | null): void {
    const label = `T${task.num}`;
    this.patchTask(task.num, { status: "done", result: task.result, note: null });
    this.event(`@${this.nameOf(task.assignee)} finished ${label} ${task.title}${how ? `, ${how}` : ""}`, label);
    this.offerAll();
    this.quiet();
  }

  // Nothing running and nothing queued: either the goal is met, or the team is
  // stuck and somebody has to be told. Silence is never an outcome.
  private quiet(): void {
    if (this.phase !== "working" || this.meta("paused") === "1") return;
    const tasks = this.taskRows();
    const live = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
    const lead = this.lead();
    const leadHere = lead && this.reach(lead) !== "none" && lead.failures < MAX_FAILURES;
    const version = `${tasks.length}:${tasks.filter((t) => t.status === "done").length}:${live.length}`;
    if (!live.length && tasks.length) {
      if (leadHere && this.meta("wrapup") !== version) {
        this.setMeta("wrapup", version);
        this.queue(lead.id, "wrapup", null);
      }
      return;
    }
    const busy = this.sql.all<{ member: string }>("SELECT DISTINCT member FROM crew_turns");
    if (busy.some(({ member }) => { const m = this.memberRow(member); return !!m && this.reach(m) !== "none"; }) || this.waitingOnOwner()) return;
    if (!live.length) {
      // the lead chose conversation over a board; close it out once it settles
      if (leadHere && this.meta("goal") && this.meta("wrapup") !== version) {
        this.setMeta("wrapup", version);
        this.queue(lead.id, "wrapup", null);
      }
      return;
    }
    if (!this.reachable().length || this.meta("stuck") === version) return;
    this.setMeta("stuck", version);
    this.event(`The team needs you: ${live.map((t) => `T${t.num} is ${t.status}`).join(", ")} and nobody can move it forward.`);
  }

  // --- goal -------------------------------------------------------------------

  private startGoal(text: string, playbook: string | undefined): void {
    for (const member of this.memberRows()) this.stopTurn(member.id, "the owner set a new goal");
    this.sql.run("DELETE FROM crew_turns");
    this.sql.run("UPDATE crew_messages SET resolved = 1 WHERE kind = 'question' AND resolved = 0");
    this.sql.run("UPDATE crew_members SET failures = 0, feedback = NULL");
    this.setMeta("goal", text);
    this.setMeta("goal_no", this.goalNo + 1);
    this.setMeta("wrapup", null);
    this.setMeta("stuck", null);
    if (playbook) this.setMeta("playbook", crewPlaybook(playbook).id);
    this.clearPause();
    this.setPhase("forming");
    this.post(CREW_HUMAN_ID, "goal", text);
    const here = this.reachable();
    // the cleared board belongs to the old goal
    this.io.broadcast(this.snapshot());
    if (!here.length) return; // the first agent to arrive picks it up from here
    this.timer("forming:", FORMING_MS);
    if (here.length > 1) for (const member of here) if (!member.role) this.queue(member.id, "role", null);
    this.settleForming(false);
  }

  private finishGoal(member: MemberRow, summary: string): unknown {
    if (!this.goalOpen()) throw new CrewError("there is no open goal");
    const lead = this.lead();
    if (lead && lead.id !== member.id && this.reach(lead) !== "none") throw new CrewError(`@${lead.name} leads and closes the goal`);
    const open = this.taskRows().filter((t) => t.status !== "done" && t.status !== "dropped");
    const others = open.filter((t) => t.assignee !== member.id || t.status === "review");
    if (others.length) throw new CrewError(`${others.map((t) => `T${t.num} (${t.status})`).join(", ")} still open: finish or drop them first`);
    for (const task of open) this.patchTask(task.num, { status: "done", result: task.result ?? "covered in the summary" });
    this.post(member.id, "summary", summary);
    this.sql.run("DELETE FROM crew_turns WHERE state = 'pending' AND reason != 'message'");
    this.setPhase("done");
    return { done: true };
  }

  // --- owner ------------------------------------------------------------------

  private pause(reason: string | null): void {
    this.setMeta("paused", "1");
    this.setMeta("paused_reason", reason);
    for (const member of this.memberRows()) this.stopTurn(member.id, "the team was paused");
    this.event(reason ?? "You paused the team");
    this.pushState();
  }

  private clearPause(): void {
    this.setMeta("paused", null);
    this.setMeta("paused_reason", null);
    this.setMeta("turns_used", 0);
  }

  ownerAct(act: CrewOwnerAct): unknown {
    switch (act.do) {
      case "say": {
        const text = act.text.trim();
        if (!text) throw new CrewError("write something first");
        // hearing from the owner is what the budget waits for
        const paused = this.meta("paused") === "1";
        const outOfTurns = paused && this.meta("paused_reason");
        if (outOfTurns) this.clearPause();
        else if (!paused) this.setMeta("turns_used", 0);
        this.pushState();
        this.setMeta("stuck", null);
        this.sql.run("UPDATE crew_members SET failures = 0");
        const message = this.say(CREW_HUMAN_ID, text, act.replyTo ?? null);
        this.offerAll();
        return { seq: message.seq };
      }
      case "goal": {
        const text = act.text.trim();
        if (!text) throw new CrewError("describe the goal first");
        this.startGoal(text, act.playbook);
        return { ok: true };
      }
      case "approve":
        if (this.phase !== "approval") throw new CrewError("there is no plan waiting for approval");
        this.setMeta("turns_used", 0);
        this.setPhase("working");
        this.event("You approved the plan");
        this.offerAll();
        return { ok: true };
      case "pause":
        if (this.meta("paused") !== "1") this.pause(null);
        return { ok: true };
      case "resume":
        this.clearPause();
        this.sql.run("UPDATE crew_members SET failures = 0");
        this.event("You resumed the team");
        this.pushState();
        this.offerAll();
        this.quiet();
        return { ok: true };
      case "role": {
        const member = this.memberRow(act.memberId);
        if (!member) throw new CrewError("that agent is not on the team");
        if (act.role && !crewRole(act.role)) throw new CrewError("unknown role");
        const old = act.role === "lead" ? this.lead() : null;
        if (old && old.id !== member.id) this.assignRole(old, this.suggest(old), "after you changed the lead", false);
        this.assignRole(member, act.role, act.role ? "chosen by you" : null, !!act.role);
        if (act.role === "lead" && this.phase === "planning") this.queue(member.id, "plan", null);
        this.settleForming(false);
        return { ok: true };
      }
      case "playbook":
        this.setMeta("playbook", crewPlaybook(act.playbook).id);
        this.pushState();
        return { ok: true };
      case "budget":
        this.setMeta("turn_budget", Math.min(1000, Math.max(5, Math.floor(act.turns))));
        this.pushState();
        return { ok: true };
      case "task": {
        const task = this.requireTask(act.taskId);
        const label = `T${task.num}`;
        if (act.assignee !== undefined) {
          const next = act.assignee ? this.memberRow(act.assignee) : null;
          if (act.assignee && !next) throw new CrewError("that agent is not on the team");
          if (task.assignee) this.dropTaskTurns(task, "the owner reassigned this task");
          this.patchTask(task.num, { assignee: next?.id ?? null, status: "todo", nudges: 0 });
          this.event(`You gave ${label} to ${next ? `@${next.name}` : "whoever fits"}`, label);
          this.assignLoose();
        } else if (act.status) {
          this.dropTaskTurns(task, "the owner changed this task");
          if (act.status === "done") this.finishTask({ ...task, result: task.result ?? "closed by the owner" }, "closed by you");
          else {
            this.patchTask(task.num, { status: act.status, nudges: 0, rounds: 0 });
            this.event(act.status === "dropped" ? `You dropped ${label}` : `You sent ${label} back to the board`, label);
            this.assignLoose();
            this.quiet();
          }
        }
        return { ok: true };
      }
      case "history":
        return this.history(act.before);
      case "reset":
        for (const member of this.memberRows()) this.stopTurn(member.id, "the owner cleared the chat");
        for (const table of ["crew_messages", "crew_tasks", "crew_notes", "crew_turns", "crew_timers", "crew_meta"]) this.sql.run(`DELETE FROM ${table}`);
        this.sql.run("UPDATE crew_members SET role = NULL, role_reason = NULL, role_locked = 0, read_seq = 0, failures = 0, feedback = NULL, activity = NULL, cost = 0");
        this.io.broadcast(this.snapshot());
        return { ok: true };
    }
  }

  private dropTaskTurns(task: TaskRow, why: string): void {
    for (const turn of this.sql.all<TurnRow>("SELECT * FROM crew_turns WHERE task = ?", task.num)) {
      if (turn.state === "active") this.stopTurn(turn.member, why);
      this.sql.run("DELETE FROM crew_turns WHERE id = ?", turn.id);
    }
  }
}

interface NewTask {
  title: string;
  brief: string;
  assignee?: string;
  role?: string;
  reviewer?: string;
  dependsOn?: string[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
