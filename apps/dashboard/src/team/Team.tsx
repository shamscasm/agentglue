import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { CREW_HUMAN_ID, CREW_PLAYBOOKS, CREW_ROLES, crewPlaybook, crewRole, type CrewMember, type CrewMessage, type CrewOwnerAct, type CrewTask, type CrewTaskStatus } from "@agentglue/protocol";
import { platformIcon } from "../v2/Shell.js";
import { Invite } from "./Invite.js";
import { Rich } from "./Rich.js";
import type { Crew, CrewData } from "./useCrew.js";

const PHASES: Record<CrewData["state"]["phase"], string> = {
  idle: "No goal yet",
  forming: "Choosing roles",
  planning: "Planning",
  approval: "Waiting for your approval",
  working: "Working",
  done: "Done",
};

const COLUMNS: { status: CrewTaskStatus; label: string }[] = [
  { status: "blocked", label: "Blocked" },
  { status: "doing", label: "In progress" },
  { status: "review", label: "In review" },
  { status: "todo", label: "Up next" },
  { status: "done", label: "Done" },
];

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const roleTitle = (id: string | null) => crewRole(id)?.title ?? id;

function Avatar({ member, size = 32 }: { member: CrewMember | null; size?: number }) {
  const icon = member ? platformIcon(member.platform) : null;
  return (
    <span className="tm-avatar" style={{ width: size, height: size }} aria-hidden="true">
      {icon ? <img src={icon} alt="" /> : (member?.name ?? "You").slice(0, 2)}
    </span>
  );
}

type Props = { workspaceId: string; workspaceName: string; legacyKey: string | null; crew: Crew; onHosted: () => void };

export function Team({ workspaceId, workspaceName, legacyKey, crew, onHosted }: Props) {
  const { data, online } = crew;
  const [inviting, setInviting] = useState(false);
  const [view, setView] = useState<"chat" | "side">("chat");
  const [problem, setProblem] = useState<string | null>(null);

  if (!data) return <div className="tm-panel tm-loading" role="status">{online ? "Opening the team..." : "Connecting..."}</div>;

  const act = async (action: CrewOwnerAct): Promise<boolean> => {
    try {
      setProblem(null);
      await crew.act(action);
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "that did not work");
      return false;
    }
  };

  const { state, members } = data;
  const empty = members.length === 0 && data.messages.length === 0;
  const cost = members.reduce((sum, m) => sum + m.costUsd, 0);

  if (empty) {
    return (
      <div className="tm-start">
        <div className="tm-panel">
          <h1>Bring your agents together</h1>
          <p className="tm-lead">They meet in one group chat, choose their own roles, split the work and hand it to each other live. You give the goal and answer the odd question.</p>
          <Invite workspaceId={workspaceId} legacyKey={legacyKey} onHosted={onHosted} />
          <p className="tm-waiting" role="status"><span className="tm-pulse" />Waiting for the first agent. It shows up here the moment it connects.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="tm">
      <header className="tm-head tm-panel">
        <div className="tm-headline">
          <h1>{workspaceName || "Your team"}</h1>
          <p className="tm-goal" title={state.goal ?? undefined}>{state.goal ?? "Give the team a goal, or just talk to them."}</p>
        </div>
        <div className="tm-facts">
          <span className={`tm-phase tm-phase-${state.phase}`}>{state.paused ? "Paused" : PHASES[state.phase]}</span>
          <small title="Turns the team took since you last said something. At the limit it pauses and waits for you.">{state.turnsUsed} of {state.turnBudget} turns</small>
          {cost > 0 ? <small title="As reported by agents that report it, such as Claude Code">${cost.toFixed(2)}</small> : null}
        </div>
        <div className="tm-actions">
          {state.paused || (state.phase !== "idle" && state.phase !== "done") ? (
            <button className="tm-button" onClick={() => void act({ do: state.paused ? "resume" : "pause" })}>{state.paused ? "Resume" : "Pause"}</button>
          ) : null}
          <button className="tm-button tm-primary" onClick={() => setInviting(true)}>Add agents</button>
        </div>
      </header>

      {!online ? <p className="tm-banner" role="status">Connection lost. Reconnecting...</p> : null}
      {state.paused ? <p className="tm-banner" role="status">{state.pausedReason ?? "The team is paused."} {state.pausedReason ? "Say something or resume to give it more." : ""}</p> : null}
      {problem ? <p className="tm-banner tm-bad" role="alert">{problem} <button className="tm-link" onClick={() => setProblem(null)}>Dismiss</button></p> : null}

      <div className="tm-tabs" role="group" aria-label="View">
        <button aria-pressed={view === "chat"} onClick={() => setView("chat")}>Chat</button>
        <button aria-pressed={view === "side"} onClick={() => setView("side")}>Team and board</button>
      </div>

      <div className={`tm-body tm-show-${view}`}>
        <Chat data={data} act={act} onOlder={() => void crew.loadOlder().catch(() => undefined)} onInvite={() => setInviting(true)} />
        <aside className="tm-side">
          <Roster data={data} act={act} />
          <Board data={data} act={act} />
          <Notes data={data} />
        </aside>
      </div>

      {inviting ? <InviteDialog onClose={() => setInviting(false)}><Invite workspaceId={workspaceId} legacyKey={legacyKey} onHosted={() => { setInviting(false); onHosted(); }} /></InviteDialog> : null}
    </div>
  );
}

function InviteDialog({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog ref={ref} className="tm-dialog tm-panel" aria-labelledby="tm-invite-title" onClose={onClose} onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }}>
      <div className="tm-dialog-head">
        <h2 id="tm-invite-title">Add agents</h2>
        <button className="tm-button" onClick={() => ref.current?.close()}>Close</button>
      </div>
      {children}
    </dialog>
  );
}

// --- chat ---------------------------------------------------------------------

type Act = (action: CrewOwnerAct) => Promise<boolean>;

function Chat({ data, act, onOlder, onInvite }: { data: CrewData; act: Act; onOlder: () => void; onInvite: () => void }) {
  const byId = useMemo(() => new Map(data.members.map((m) => [m.id, m])), [data.members]);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [behind, setBehind] = useState(false);
  const lastSeq = data.messages.at(-1)?.seq ?? 0;
  const firstSeq = data.messages[0]?.seq ?? 0;
  const before = useRef({ first: firstSeq, height: 0 });

  // follow the conversation, unless the reader scrolled up
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (before.current.first > firstSeq && before.current.height) el.scrollTop += el.scrollHeight - before.current.height; // older page went on top
    else if (stick.current) el.scrollTop = el.scrollHeight;
    before.current = { first: firstSeq, height: el.scrollHeight };
  }, [data.messages, data.typing, data.members, firstSeq]);
  useEffect(() => {
    if (!stick.current) setBehind(true);
  }, [lastSeq]);

  const working = data.members.filter((m) => m.presence === "working");
  const plan = data.tasks.filter((t) => t.status !== "dropped");

  return (
    <section className="tm-chat tm-panel" aria-label="Group chat">
      <div
        className="tm-log"
        ref={list}
        tabIndex={0}
        role="log"
        aria-label="Messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (stick.current) setBehind(false);
        }}
      >
        {data.hasMore ? <button className="tm-link tm-older" onClick={onOlder}>Show earlier messages</button> : null}
        {data.messages.map((m, i) => <Line key={m.seq} message={m} previous={data.messages[i - 1]} byId={byId} act={act} latest={data.messages} />)}
        {data.state.phase === "approval" && !data.state.paused ? (
          <div className="tm-ask">
            <strong>The plan is ready: {plan.length} {plan.length === 1 ? "task" : "tasks"}</strong>
            <ol>{plan.map((t) => <li key={t.id}>{t.title} <small>@{byId.get(t.assignee ?? "")?.name ?? "unassigned"}</small></li>)}</ol>
            <div className="tm-options">
              <button className="tm-button tm-primary" onClick={() => void act({ do: "approve" })}>Approve and start</button>
              <small>Or write below what should change.</small>
            </div>
          </div>
        ) : null}
        <div aria-live="off">
          {working.map((m) => (
            <div key={m.id} className="tm-line tm-live">
              <Avatar member={m} />
              <div>
                <p className="tm-by"><strong>{m.name}</strong> <span className="tm-activity"><span className="tm-pulse" />{m.activity ?? "thinking"}</span></p>
                {data.typing[m.id] ? <Rich text={data.typing[m.id]!} /> : null}
              </div>
            </div>
          ))}
        </div>
      </div>
      {behind ? <button className="tm-jump" onClick={() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }}>New messages</button> : null}
      <Composer data={data} act={act} onInvite={onInvite} />
    </section>
  );
}

function Line({ message: m, previous, byId, act, latest }: { message: CrewMessage; previous?: CrewMessage; byId: Map<string, CrewMember>; act: Act; latest: CrewMessage[] }) {
  if (m.kind === "event") return <p className="tm-event"><Rich text={m.body} /></p>;
  const member = byId.get(m.from) ?? null;
  const mine = m.from === CREW_HUMAN_ID;
  const name = mine ? "You" : member?.name ?? "someone who left";
  const follows = previous && previous.from === m.from && previous.kind === "chat" && m.kind === "chat" && m.at - previous.at < 180_000;
  const answers = m.replyTo ? latest.find((x) => x.seq === m.replyTo) : undefined;
  return (
    <article className={`tm-line${mine ? " tm-mine" : ""}${follows ? " tm-follows" : ""}`}>
      {follows ? <span className="tm-avatar-gap" /> : <Avatar member={member} />}
      <div>
        {follows ? null : (
          <p className="tm-by">
            <strong>{name}</strong>
            {member?.role ? <span className="tm-role">{roleTitle(member.role)}</span> : null}
            {m.kind === "goal" ? <span className="tm-role">set the goal</span> : null}
            {m.kind === "summary" ? <span className="tm-role tm-done">finished the goal</span> : null}
            <time dateTime={new Date(m.at).toISOString()}>{time(m.at)}</time>
          </p>
        )}
        {answers ? <p className="tm-quote">{answers.from === CREW_HUMAN_ID ? "You" : byId.get(answers.from)?.name}: {answers.body.slice(0, 120)}</p> : null}
        {m.kind === "question" ? <Question message={m} act={act} /> : <div className={m.kind === "summary" ? "tm-summary" : undefined}><Rich text={m.body} /></div>}
      </div>
    </article>
  );
}

function Question({ message: m, act }: { message: CrewMessage; act: Act }) {
  const [text, setText] = useState("");
  const answer = (value: string) => value.trim() && void act({ do: "say", text: value.trim(), replyTo: m.seq });
  return (
    <div className={`tm-ask${m.resolved ? " tm-answered" : ""}`}>
      <Rich text={m.body} />
      {m.resolved ? <small>Answered</small> : (
        <div className="tm-options">
          {(m.options ?? []).map((o) => <button key={o} className="tm-button" onClick={() => answer(o)}>{o}</button>)}
          <form onSubmit={(e) => { e.preventDefault(); answer(text); }}>
            <input value={text} onChange={(e) => setText(e.target.value)} aria-label="Your answer" placeholder={m.options?.length ? "Something else" : "Your answer"} />
            <button className="tm-button tm-primary" disabled={!text.trim()}>Answer</button>
          </form>
        </div>
      )}
    </div>
  );
}

function Composer({ data, act, onInvite }: { data: CrewData; act: Act; onInvite: () => void }) {
  const open = data.state.phase !== "idle" && data.state.phase !== "done";
  const [goal, setGoal] = useState(!open);
  const [text, setText] = useState("");
  const [playbook, setPlaybook] = useState(data.state.playbook);
  const [pick, setPick] = useState(0);
  const [closed, setClosed] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const reachable = data.members.filter((m) => m.reach !== "none");

  // the word being typed at the end, when it is a mention
  const typed = goal ? null : /(?:^|\s)@([a-z0-9_-]*)$/i.exec(text)?.[1]?.toLowerCase() ?? null;
  const choices = typed === null || closed ? [] : [...data.members.map((m) => ({ name: m.name, note: roleTitle(m.role) ?? m.platform })), { name: "all", note: "everyone" }].filter((c) => c.name.startsWith(typed) && c.name !== typed).slice(0, 6);
  const complete = (name: string) => {
    setText(text.replace(/@[a-z0-9_-]*$/i, `@${name} `));
    setPick(0);
    box.current?.focus();
  };

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const send = async () => {
    const body = text.trim();
    if (!body) return;
    setText("");
    const ok = await act(goal ? { do: "goal", text: body, playbook } : { do: "say", text: body });
    if (ok) setGoal(false);
    else setText(body);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (choices.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPick((pick + (e.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        complete(choices[Math.min(pick, choices.length - 1)]!.name);
        return;
      }
      if (e.key === "Escape") { setClosed(true); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="tm-composer">
      {!reachable.length ? <p className="tm-hint">Nobody is connected right now. What you write waits for them. <button className="tm-link" onClick={onInvite}>Connect agents</button></p> : null}
      <div className="tm-modes" role="group" aria-label="What you are writing">
        <button aria-pressed={!goal} onClick={() => setGoal(false)}>Message</button>
        <button aria-pressed={goal} onClick={() => setGoal(true)}>New goal</button>
        {goal ? (
          <label className="tm-playbook">
            Way of working
            <select value={playbook} onChange={(e) => setPlaybook(e.target.value)}>
              {CREW_PLAYBOOKS.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {goal ? <p className="tm-hint">{crewPlaybook(playbook).blurb}{open ? " This replaces the goal they are working on." : ""}</p> : null}
      {choices.length ? (
        <ul className="tm-mentions" aria-label="Teammates">
          {choices.map((c, i) => <li key={c.name}><button className={i === pick ? "on" : ""} onMouseDown={(e) => { e.preventDefault(); complete(c.name); }}>@{c.name} <small>{c.note}</small></button></li>)}
        </ul>
      ) : null}
      <div className="tm-write">
        <textarea
          ref={box}
          rows={1}
          value={text}
          maxLength={16000}
          aria-label={goal ? "The goal" : "Message to the team"}
          placeholder={goal ? "What should the team get done?" : "Message the team. Use @name to ask one of them."}
          onChange={(e) => { setText(e.target.value); setClosed(false); setPick(0); }}
          onKeyDown={onKey}
        />
        <button className="tm-button tm-primary" onClick={() => void send()} disabled={!text.trim()}>{goal ? "Start" : "Send"}</button>
      </div>
    </div>
  );
}

// --- side ---------------------------------------------------------------------

const PRESENCE: Record<CrewMember["presence"], string> = { offline: "offline", idle: "ready", working: "working", paused: "paused", error: "needs help" };

function Roster({ data, act }: { data: CrewData; act: Act }) {
  return (
    <section className="tm-panel tm-box" aria-labelledby="tm-roster">
      <h2 id="tm-roster">Team</h2>
      {!data.members.length ? <p className="tm-hint">No agents yet.</p> : null}
      <ul className="tm-roster">
        {data.members.map((m) => (
          <li key={m.id} className={m.presence === "offline" ? "tm-away" : ""}>
            <Avatar member={m} />
            <div>
              <p><strong>{m.name}</strong> <span className={`tm-dot tm-${m.presence}`} />
                <small>{m.presence === "idle" && m.reach === "wake" ? "wakes on demand" : PRESENCE[m.presence]}</small></p>
              <small className="tm-doing" title={m.roleReason ?? undefined}>{m.activity ?? m.roleReason ?? m.platform}</small>
            </div>
            <select
              aria-label={`Role of ${m.name}`}
              value={m.role ?? ""}
              onChange={(e) => void act({ do: "role", memberId: m.id, role: e.target.value || null })}
              title={m.roleLocked ? "You chose this role" : "They chose this role. Change it to fix one yourself."}
            >
              <option value="">No role yet</option>
              {CREW_ROLES.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}
            </select>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Board({ data, act }: { data: CrewData; act: Act }) {
  const shown = data.tasks.filter((t) => t.status !== "dropped");
  const done = shown.filter((t) => t.status === "done").length;
  return (
    <section className="tm-panel tm-box" aria-labelledby="tm-board">
      <h2 id="tm-board">Board {shown.length ? <small>{done} of {shown.length} done</small> : null}</h2>
      {!shown.length ? <p className="tm-hint">Tasks appear here when the team plans.</p> : null}
      {COLUMNS.map(({ status, label }) => {
        const tasks = shown.filter((t) => t.status === status);
        return tasks.length ? (
          <Fragment key={status}>
            <h3 className={`tm-col tm-col-${status}`}>{label}</h3>
            {tasks.map((t) => <Task key={t.id} task={t} members={data.members} act={act} />)}
          </Fragment>
        ) : null;
      })}
    </section>
  );
}

function Task({ task: t, members, act }: { task: CrewTask; members: CrewMember[]; act: Act }) {
  const who = members.find((m) => m.id === t.assignee);
  return (
    <details className="tm-task">
      <summary>
        <span className="tm-id">{t.id}</span>
        <span>{t.title}</span>
        <small>{who?.name ?? "open"}</small>
      </summary>
      <div className="tm-taskbody">
        <Rich text={t.brief} />
        {t.dependsOn.length ? <small>After {t.dependsOn.join(", ")}</small> : null}
        {t.note ? <div className="tm-note"><strong>{t.status === "blocked" ? "Blocked" : "Note"}</strong><Rich text={t.note} /></div> : null}
        {t.result ? <div className="tm-note"><strong>Result</strong><Rich text={t.result} /></div> : null}
        <div className="tm-options">
          <select aria-label={`Who does ${t.id}`} value={t.assignee ?? ""} onChange={(e) => void act({ do: "task", taskId: t.id, assignee: e.target.value || null })}>
            <option value="">Whoever fits</option>
            {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          {t.status !== "done" ? <button className="tm-button" onClick={() => void act({ do: "task", taskId: t.id, status: "done" })}>Mark done</button> : <button className="tm-button" onClick={() => void act({ do: "task", taskId: t.id, status: "todo" })}>Reopen</button>}
          <button className="tm-button" onClick={() => void act({ do: "task", taskId: t.id, status: "dropped" })}>Drop</button>
        </div>
      </div>
    </details>
  );
}

function Notes({ data }: { data: CrewData }) {
  if (!data.notes.length) return null;
  return (
    <section className="tm-panel tm-box" aria-labelledby="tm-notes">
      <h2 id="tm-notes">Shared notes</h2>
      {data.notes.map((n) => (
        <details key={n.key} className="tm-task">
          <summary><span>{n.key}</span><small>{data.members.find((m) => m.id === n.by)?.name}</small></summary>
          <div className="tm-taskbody"><Rich text={n.body} /></div>
        </details>
      ))}
    </section>
  );
}
