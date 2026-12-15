import { useMemo, useState, type FormEvent } from "react";
import type {
  ActivityEntry,
  HumanQuestion,
  Message,
  OutboxRow,
  PublicAgent,
  Task,
  TaskEvent,
  TaskStatus,
  Thread,
  Workspace,
} from "@agentglue/shared";
import { api, ApiError, type DashboardSession } from "../api.js";
import { dateTime, platformLabel, plural, relativeTime, shortId, timeStamp } from "../format.js";
import { wakeLabel } from "../platforms.js";
import { CopyButton, EmptyState, InlineError, Panel, SkeletonRows, StatusPill } from "./ui.js";

const TASK_STATUSES: TaskStatus[] = ["open", "claimed", "in_progress", "blocked", "done", "cancelled"];

export type ConnectionState = "connecting" | "live" | "polling" | "offline";

export interface TeamScreenProps {
  session: DashboardSession;
  workspace: Workspace;
  agents: PublicAgent[];
  threads: Thread[];
  tasks: Task[];
  activity: ActivityEntry[];
  questions: HumanQuestion[];
  outbox: OutboxRow[];
  messages: Message[];
  selectedThreadId: string | null;
  loading: boolean;
  messagesLoading: boolean;
  connection: ConnectionState;
  outboxOpen: boolean;
  onSelectThread: (threadId: string) => void;
  onToggleOutbox: (open: boolean) => void;
  refreshAll: () => Promise<void>;
  refreshMessages: (threadId?: string) => Promise<void>;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return fallback;
}

export function TeamScreen(props: TeamScreenProps) {
  const agentNames = useMemo(() => new Map(props.agents.map((agent) => [agent.id, agent.name])), [props.agents]);

  function agentName(id: string | null | undefined): string {
    if (!id) return "unassigned";
    return agentNames.get(id) ?? shortId(id);
  }

  if (props.loading) {
    return (
      <div className="team-grid loading-grid">
        <SkeletonRows rows={7} />
        <SkeletonRows rows={7} />
        <SkeletonRows rows={7} />
      </div>
    );
  }

  return (
    <div className="team-grid">
      <div className="team-column left-column">
        <RosterPanel {...props} agentName={agentName} />
        <TaskBoard {...props} agentName={agentName} />
      </div>
      <ThreadPanel {...props} agentName={agentName} />
      <div className="team-column right-column">
        <QuestionsPanel {...props} agentName={agentName} />
        <ActivityPanel {...props} agentName={agentName} />
      </div>
      {props.outboxOpen ? <OutboxDrawer {...props} agentName={agentName} /> : null}
    </div>
  );
}

function RosterPanel({ session, agents, refreshAll, agentName: _agentName }: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAgent, setBusyAgent] = useState<string | null>(null);
  const [rotated, setRotated] = useState<{ agentId: string; token: string; mcpUrl?: string } | null>(null);

  const sorted = useMemo(
    () =>
      [...agents].sort((a, b) => {
        if (a.role !== b.role) return a.role === "lead" ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [agents],
  );

  async function toggleAgent(agent: PublicAgent) {
    setBusyAgent(agent.id);
    setError(null);
    setNotice(null);
    try {
      await api.updateAgent(session, agent.id, { status: agent.status === "active" ? "paused" : "active" });
      await refreshAll();
    } catch (err) {
      setError(errorMessage(err, "agent update failed"));
    } finally {
      setBusyAgent(null);
    }
  }

  async function testWake(agent: PublicAgent) {
    setBusyAgent(agent.id);
    setError(null);
    setNotice(null);
    try {
      const result = await api.testWake(session, agent.id);
      setNotice(result.ok ? `Test wake delivered to ${agent.name}.` : `Test wake failed for ${agent.name}: ${result.error ?? "unknown error"}`);
      await refreshAll();
    } catch (err) {
      setError(errorMessage(err, "test wake failed"));
    } finally {
      setBusyAgent(null);
    }
  }

  async function rotateToken(agent: PublicAgent) {
    if (!window.confirm(`Rotate the token for ${agent.name}? The current token stops working immediately.`)) return;
    setBusyAgent(agent.id);
    setError(null);
    setNotice(null);
    setRotated(null);
    try {
      const result = await api.rotateAgentToken(session, agent.id);
      const mcpUrl = result.mcpUrl ?? `${window.location.origin}/mcp/${result.token}`;
      setRotated({ agentId: agent.id, token: result.token, mcpUrl });
      setNotice(`Rotated the token for ${agent.name}. Copy it now.`);
      await refreshAll();
    } catch (err) {
      setError(errorMessage(err, "token rotation failed"));
    } finally {
      setBusyAgent(null);
    }
  }

  return (
    <Panel title="Roster" meta={plural(agents.length, "agent")} className="roster-panel">
      {agents.length === 0 ? (
        <EmptyState title="No agents connected" body="Create an agent to get a token, MCP URL, and platform-specific connection steps." />
      ) : (
        <div className="roster-list">
          {sorted.map((agent) => (
            <article className="roster-row" key={agent.id}>
              <div className="roster-main">
                <div className="row-titleline">
                  <strong>{agent.name}</strong>
                  <StatusPill status={agent.status} />
                </div>
                <div className="row-subline">
                  <span>{platformLabel(agent.platform)}</span>
                  <span>{agent.role}</span>
                  <span>{wakeLabel(agent.wake.kind)}</span>
                </div>
                <div className="row-subline mono">last seen {relativeTime(agent.lastSeenAt)}</div>
              </div>
              <div className="row-actions">
                <button className="button ghost small wide-action" type="button" disabled={busyAgent === agent.id} onClick={() => testWake(agent)}>
                  Test wake
                </button>
                <button className="button ghost small" type="button" disabled={busyAgent === agent.id} onClick={() => rotateToken(agent)}>
                  Rotate
                </button>
                <button className="button ghost small" type="button" disabled={busyAgent === agent.id} onClick={() => toggleAgent(agent)}>
                  {agent.status === "active" ? "Pause" : "Resume"}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      {rotated ? <TokenReveal token={rotated.token} {...(rotated.mcpUrl ? { mcpUrl: rotated.mcpUrl } : {})} /> : null}
      {notice ? <div className="inline-note">{notice}</div> : null}
      <InlineError message={error} />
    </Panel>
  );
}

function TaskBoard({ session, agents, tasks, threads, refreshAll, agentName }: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [priority, setPriority] = useState(3);
  const [assignedTo, setAssignedTo] = useState("");
  const [threadId, setThreadId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, TaskEvent[]>>({});

  async function createTask(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !brief.trim() || pending) return;
    setPending(true);
    setError(null);
    try {
      await api.createTask(session, {
        title: title.trim(),
        brief: brief.trim(),
        priority,
        ...(assignedTo ? { assignedTo } : {}),
        ...(threadId ? { threadId } : {}),
      });
      setTitle("");
      setBrief("");
      setAssignedTo("");
      setThreadId("");
      setCreating(false);
      await refreshAll();
    } catch (err) {
      setError(errorMessage(err, "task creation failed"));
    } finally {
      setPending(false);
    }
  }

  async function toggleExpanded(taskId: string) {
    if (expandedTaskId === taskId) {
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId(taskId);
    if (events[taskId]) return;
    try {
      const list = await api.listTaskEvents(session, taskId);
      setEvents((current) => ({ ...current, [taskId]: list }));
    } catch {
      setEvents((current) => ({ ...current, [taskId]: [] }));
    }
  }

  const grouped = useMemo(() => {
    const map = new Map<TaskStatus, Task[]>();
    for (const status of TASK_STATUSES) map.set(status, []);
    for (const task of tasks) map.get(task.status)?.push(task);
    return map;
  }, [tasks]);

  return (
    <Panel
      title="Task board"
      meta={plural(tasks.length, "task")}
      className="task-panel"
      actions={
        <button className="button secondary small" type="button" onClick={() => setCreating((value) => !value)}>
          {creating ? "Close" : "New task"}
        </button>
      }
    >
      {creating ? (
        <form className="task-create" onSubmit={createTask}>
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Task title" maxLength={200} aria-label="Task title" />
          <textarea value={brief} onChange={(event) => setBrief(event.target.value)} placeholder="Brief, constraints, and expected result" rows={3} aria-label="Task brief" />
          <div className="compact-form-row">
            <select value={priority} onChange={(event) => setPriority(Number(event.target.value))} aria-label="Priority">
              {[1, 2, 3, 4, 5].map((value) => (
                <option key={value} value={value}>
                  P{value}
                </option>
              ))}
            </select>
            <select value={assignedTo} onChange={(event) => setAssignedTo(event.target.value)} aria-label="Assignee">
              <option value="">Unassigned</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
            <select value={threadId} onChange={(event) => setThreadId(event.target.value)} aria-label="Thread">
              <option value="">No thread</option>
              {threads.map((thread) => (
                <option key={thread.id} value={thread.id}>
                  {thread.subject}
                </option>
              ))}
            </select>
          </div>
          <button className="button primary small" type="submit" disabled={!title.trim() || !brief.trim() || pending}>
            {pending ? "Creating..." : "Create task"}
          </button>
        </form>
      ) : null}
      {tasks.length === 0 ? (
        <EmptyState title="No tasks yet" body="Create a task or let a bot delegate one through MCP. Open, claimed, blocked, and completed work stays grouped here." />
      ) : (
        <div className="task-groups">
          {TASK_STATUSES.map((status) => {
            const list = grouped.get(status) ?? [];
            if (!list.length) return null;
            return (
              <section className="task-group" key={status}>
                <header>
                  <StatusPill status={status} />
                  <span>{list.length}</span>
                </header>
                <div className="strip-rack">
                  {list.map((task) => (
                    <div className="strip-item" key={task.id}>
                      <button className="task-strip" type="button" onClick={() => toggleExpanded(task.id)} aria-expanded={expandedTaskId === task.id}>
                        <span className="strip-priority mono">P{task.priority}</span>
                        <span className="strip-title">{task.title}</span>
                        <span className="strip-owner">{agentName(task.claimedBy ?? task.assignedTo)}</span>
                        <span className="strip-time mono">{relativeTime(task.updatedAt)}</span>
                      </button>
                      {expandedTaskId === task.id ? (
                        <div className="task-detail">
                          <p>{task.brief}</p>
                          {task.result ? <p className="task-result">Result: {task.result}</p> : null}
                          <div className="event-list">
                            {(events[task.id] ?? []).map((event) => (
                              <div className="event-row" key={event.id}>
                                <span className="mono">{timeStamp(event.createdAt)}</span>
                                <span>{event.type}</span>
                                <span>{event.note ?? agentName(event.agentId)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <InlineError message={error} />
    </Panel>
  );
}

function ThreadPanel({
  session,
  agents,
  threads,
  messages,
  selectedThreadId,
  messagesLoading,
  onSelectThread,
  refreshAll,
  refreshMessages,
  agentName,
}: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  const [body, setBody] = useState("");
  const [target, setTarget] = useState("");
  const [newThread, setNewThread] = useState(false);
  const [subject, setSubject] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedThread = threads.find((thread) => thread.id === selectedThreadId) ?? threads[0] ?? null;

  async function post(event: FormEvent) {
    event.preventDefault();
    if (!body.trim() || pending) return;
    if (!selectedThread && !subject.trim()) {
      setError("name the first thread before posting");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const posted = await api.postMessage(session, {
        ...(selectedThread && !newThread ? { threadId: selectedThread.id } : {}),
        ...(newThread || !selectedThread ? { subject: subject.trim() } : {}),
        toAgentId: target || null,
        body: body.trim(),
        format: "text",
      });
      setBody("");
      setSubject("");
      setNewThread(false);
      onSelectThread(posted.threadId);
      await refreshAll();
      await refreshMessages(posted.threadId);
    } catch (err) {
      setError(errorMessage(err, "message post failed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel
      title="Threads"
      meta={selectedThread ? `${selectedThread.hops} hops used` : plural(threads.length, "thread")}
      className="thread-panel"
      actions={
        <button className="button secondary small" type="button" onClick={() => setNewThread((value) => !value)}>
          {newThread ? "Use selected" : "New thread"}
        </button>
      }
    >
      {threads.length === 0 ? (
        <EmptyState title="No threads yet" body="Post the first human message below. Bots can also create threads through send_message." />
      ) : (
        <div className="thread-strip-list" role="listbox" aria-label="Threads">
          {threads.map((thread) => (
            <button
              type="button"
              role="option"
              aria-selected={selectedThread?.id === thread.id}
              className={selectedThread?.id === thread.id ? "thread-strip selected" : "thread-strip"}
              key={thread.id}
              onClick={() => onSelectThread(thread.id)}
            >
              <span className="thread-subject">{thread.subject}</span>
              <span className="mono">{timeStamp(thread.lastMessageAt)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="message-list" aria-live="polite">
        {messagesLoading ? (
          <SkeletonRows rows={4} />
        ) : selectedThread && messages.length ? (
          messages.map((message) => (
            <article className={message.fromAgentId === null ? "message-row human" : "message-row"} key={message.id}>
              <header>
                <strong>{message.fromAgentId === null ? "Human" : agentName(message.fromAgentId)}</strong>
                <span>to {message.toAgentId ? agentName(message.toAgentId) : "thread"}</span>
                <span className="mono">{timeStamp(message.createdAt)}</span>
              </header>
              <p>{message.body}</p>
            </article>
          ))
        ) : (
          <EmptyState title="No messages in this thread" body="Use the composer to reset the hop budget and give the team a concrete next step." />
        )}
      </div>

      <form className="message-composer" onSubmit={post}>
        {newThread || !selectedThread ? (
          <input value={subject} onChange={(event) => setSubject(event.target.value)} placeholder="New thread subject" maxLength={200} aria-label="New thread subject" />
        ) : null}
        <textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder="Write as the human owner" rows={3} aria-label="Message body" />
        <div className="composer-row">
          <select value={target} onChange={(event) => setTarget(event.target.value)} aria-label="Message recipient">
            <option value="">Whole thread</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
          <button className="button primary small" type="submit" disabled={!body.trim() || pending}>
            {pending ? "Posting..." : "Post message"}
          </button>
        </div>
        <InlineError message={error} />
      </form>
    </Panel>
  );
}

function QuestionsPanel({ session, questions, refreshAll, agentName }: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [visibility, setVisibility] = useState<Record<string, "all" | "asker">>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = questions.filter((question) => question.status === "open");
  const answered = questions.filter((question) => question.status === "answered");

  async function submit(question: HumanQuestion) {
    const answer = answers[question.id]?.trim() ?? "";
    if (!answer) return;
    setPendingId(question.id);
    setError(null);
    try {
      await api.answerQuestion(session, question.id, { answer, visibleTo: visibility[question.id] ?? "asker" });
      setAnswers((current) => ({ ...current, [question.id]: "" }));
      await refreshAll();
    } catch (err) {
      setError(errorMessage(err, "answer failed"));
    } finally {
      setPendingId(null);
    }
  }

  return (
    <Panel title="Questions" meta={plural(open.length, "open question")} className="questions-panel">
      {questions.length === 0 ? (
        <EmptyState title="No bot questions" body="When a bot calls ask_human, the question appears here with an answer composer." />
      ) : (
        <div className="question-list">
          {open.map((question) => (
            <article className="question-card open" key={question.id}>
              <header>
                <strong>{agentName(question.agentId)}</strong>
                <span className="mono">{relativeTime(question.createdAt)}</span>
              </header>
              <p>{question.question}</p>
              {question.context ? <p className="question-context">{question.context}</p> : null}
              <textarea
                value={answers[question.id] ?? ""}
                onChange={(event) => setAnswers((current) => ({ ...current, [question.id]: event.target.value }))}
                placeholder="Answer with the decision or constraint"
                rows={3}
                aria-label={`Answer ${agentName(question.agentId)}`}
              />
              <div className="composer-row">
                <select
                  value={visibility[question.id] ?? "asker"}
                  onChange={(event) => setVisibility((current) => ({ ...current, [question.id]: event.target.value as "all" | "asker" }))}
                  aria-label="Answer visibility"
                >
                  <option value="asker">Asker only</option>
                  <option value="all">Whole team</option>
                </select>
                <button className="button primary small" type="button" disabled={!answers[question.id]?.trim() || pendingId === question.id} onClick={() => submit(question)}>
                  {pendingId === question.id ? "Sending..." : "Answer"}
                </button>
              </div>
            </article>
          ))}
          {answered.slice(0, 3).map((question) => (
            <article className="question-card" key={question.id}>
              <header>
                <strong>{agentName(question.agentId)}</strong>
                <StatusPill status="answered" />
              </header>
              <p>{question.question}</p>
              <p className="question-answer">{question.answer}</p>
            </article>
          ))}
        </div>
      )}
      <InlineError message={error} />
    </Panel>
  );
}

function ActivityPanel({ activity, agentName }: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  return (
    <Panel title="Activity" meta="newest first" className="activity-panel">
      {activity.length === 0 ? (
        <EmptyState title="No activity yet" body="Bot status changes, task events, and other logged work will appear here." />
      ) : (
        <div className="activity-list">
          {activity.map((entry) => (
            <article className="activity-row" key={entry.id}>
              <span className="activity-time mono">{timeStamp(entry.createdAt)}</span>
              <div>
                <strong>{entry.agentId ? agentName(entry.agentId) : "Human"}</strong>
                <span className="activity-kind">{entry.kind}</span>
                <p>{entry.summary}</p>
              </div>
            </article>
          ))}
        </div>
      )}
    </Panel>
  );
}

function OutboxDrawer({ outbox, onToggleOutbox, refreshAll, agentName }: TeamScreenProps & { agentName: (id: string | null | undefined) => string }) {
  const [refreshing, setRefreshing] = useState(false);

  async function refresh() {
    setRefreshing(true);
    await refreshAll();
    setRefreshing(false);
  }

  return (
    <aside className="outbox-drawer" aria-label="Wake outbox">
      <header className="drawer-header">
        <div>
          <h2>Wake outbox</h2>
          <p>Delivery state for inbox nudges.</p>
        </div>
        <div className="drawer-actions">
          <button className="button secondary small" type="button" onClick={refresh} disabled={refreshing}>
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button className="button ghost small" type="button" onClick={() => onToggleOutbox(false)}>
            Close
          </button>
        </div>
      </header>
      <div className="outbox-list">
        {outbox.length === 0 ? (
          <EmptyState title="Outbox empty" body="Wake rows appear when a message, task assignment, or answer needs to reach a bot." />
        ) : (
          outbox.map((row) => {
            let summary = row.payload;
            try {
              const parsed = JSON.parse(row.payload) as { summary?: string; reason?: string };
              summary = `${parsed.reason ?? "inbox_nudge"}: ${parsed.summary ?? row.payload}`;
            } catch {
              summary = row.payload;
            }
            return (
              <article className="outbox-row" key={row.id}>
                <div className="row-titleline">
                  <strong>{agentName(row.agentId)}</strong>
                  <StatusPill status={row.status} />
                </div>
                <p>{summary}</p>
                <dl className="outbox-meta">
                  <div>
                    <dt>attempts</dt>
                    <dd>{row.attempts}</dd>
                  </div>
                  <div>
                    <dt>next</dt>
                    <dd>{dateTime(row.nextAttemptAt)}</dd>
                  </div>
                  <div>
                    <dt>created</dt>
                    <dd>{dateTime(row.createdAt)}</dd>
                  </div>
                </dl>
                {row.lastError ? <div className="inline-error">{row.lastError}</div> : null}
                <div className="outbox-id mono">{row.id}</div>
              </article>
            );
          })
        )}
      </div>
    </aside>
  );
}

export function WorkspaceActions({ workspace, session, onWorkspace }: { workspace: Workspace; session: DashboardSession; onWorkspace: (workspace: Workspace) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function togglePause() {
    setPending(true);
    setError(null);
    try {
      const updated = await api.updateWorkspace(session, { paused: !workspace.paused });
      onWorkspace(updated);
    } catch (err) {
      setError(errorMessage(err, "workspace update failed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="workspace-actions">
      <button
        className={workspace.paused ? "pause-switch paused" : "pause-switch"}
        type="button"
        role="switch"
        aria-checked={workspace.paused}
        aria-label={workspace.paused ? "Resume workspace" : "Pause workspace"}
        onClick={togglePause}
        disabled={pending}
      >
        <span className="switch-track" aria-hidden="true">
          <span className="switch-thumb" />
        </span>
        <span>{pending ? "Saving" : workspace.paused ? "Paused" : "Running"}</span>
      </button>
      {error ? <span className="topbar-error">{error}</span> : null}
    </div>
  );
}

export function ConnectionBadge({ state }: { state: ConnectionState }) {
  const labels: Record<ConnectionState, string> = {
    connecting: "connecting",
    live: "live",
    polling: "polling fallback",
    offline: "offline",
  };
  return <span className={`connection-badge ${state}`}>{labels[state]}</span>;
}

export function TokenReveal({ token, mcpUrl }: { token: string; mcpUrl?: string }) {
  return (
    <div className="token-reveal">
      <div className="secret-box wide">
        <span className="secret-label">Rotated agent token</span>
        <code>{token}</code>
        <CopyButton value={token} label="Copy token" />
      </div>
      {mcpUrl ? (
        <div className="secret-box wide">
          <span className="secret-label">MCP URL</span>
          <code>{mcpUrl}</code>
          <CopyButton value={mcpUrl} label="Copy MCP URL" />
        </div>
      ) : null}
      <p className="token-note">Copy the token now. The previous token no longer works.</p>
    </div>
  );
}
