import { useEffect, useMemo, useRef, useState } from "react";
import { legacy, v2 } from "./api.js";
import { platformIcon, type Page, type WorkspaceData } from "./Shell.js";

// Overview carries the hero, the objective composer and the team tiles. The
// composer autosaves a server-side draft and posts objectives as real owner
// messages. In missions view the same surface lists tasks and threads.

export function Overview({
  workspaceId,
  workspaceName,
  data,
  legacyKey,
  page,
  onConnect,
  onChanged,
  onboardingSlot,
}: {
  workspaceId: string;
  workspaceName: string;
  data: WorkspaceData;
  legacyKey: string | null;
  page: Page;
  onConnect: (platform?: string) => void;
  onChanged: () => void;
  onboardingSlot?: React.ReactNode;
}) {
  if (page === "missions") return <Missions data={data} workspaceId={workspaceId} legacyKey={legacyKey} onChanged={onChanged} />;
  return <Home workspaceId={workspaceId} workspaceName={workspaceName} data={data} legacyKey={legacyKey} onConnect={onConnect} onChanged={onChanged} onboardingSlot={onboardingSlot} />;
}

function Home({
  workspaceId,
  workspaceName,
  data,
  legacyKey,
  onConnect,
  onChanged,
  onboardingSlot,
}: {
  workspaceId: string;
  workspaceName: string;
  data: WorkspaceData;
  legacyKey: string | null;
  onConnect: (platform?: string) => void;
  onChanged: () => void;
  onboardingSlot?: React.ReactNode;
}) {
  const [objective, setObjective] = useState("");
  const [preflight, setPreflight] = useState<{ ready: boolean; blockers: { problem: string; fix: string }[] } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [posting, setPosting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const saveTimer = useRef<number | null>(null);
  const hasAgents = data.agents.length > 0;
  const cloud = !legacyKey;

  const active = data.agents.filter((a) => a.status === "active");
  const [workflow, setWorkflow] = useState(cloud ? "research-review" : "message");
  const [writer, setWriter] = useState("");
  const [reviewer, setReviewer] = useState("");
  const starter = active.length >= 2 ? workflow : "ask-return";
  const pairing = starter === "draft-review";
  const author = active.find((a) => a.id === writer) ?? active[0];
  const editor = active.find((a) => a.id === reviewer && a !== author) ?? active.find((a) => a !== author);
  const routing = useMemo(() => pairing
    ? { starter, assigneeAgentId: author?.id, reviewerAgentId: editor?.id }
    : { starter }, [starter, pairing, author?.id, editor?.id]);

  // preflight answers "can my team do this now?" while the owner types.
  // debounced, never sends work, and failure leaves no noise behind.
  useEffect(() => {
    if (!cloud || !workspaceId || objective.trim().length < 12) {
      setPreflight(null);
      return;
    }
    const timer = window.setTimeout(() => {
      v2
        .preflight(workspaceId, { goal: objective.trim(), ...routing })
        .then((result) => setPreflight(result))
        .catch(() => setPreflight(null));
    }, 900);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objective, workspaceId, cloud, routing]);

  // load the server-side objective draft once
  useEffect(() => {
    if (!cloud) return;
    v2.draft(workspaceId)
      .then(({ draft }) => {
        if (draft.body) {
          setObjective((current) => current || draft.body);
          setDraftRevision(draft.revision);
        }
      })
      .catch(() => {});
  }, [workspaceId, cloud]);

  const scheduleDraftSave = (value: string) => {
    if (!cloud) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      v2.saveDraft(workspaceId, draftRevision, value)
        .then((res) => setDraftRevision(res.revision))
        .catch(() => {});
    }, 800);
  };

  const post = async () => {
    const body = objective.trim();
    if (!body || posting) return;
    setPosting(true);
    setNotice(null);
    try {
      if (cloud || pairing) {
        // objectives become missions: the hub validates, routes and tracks them
        const created = await v2.createMission(workspaceId, { goal: body, ...routing }, legacyKey);
        try {
          await v2.startMission(workspaceId, created.mission.id, legacyKey);
        } catch {
          setNotice("Mission saved. Check Missions to confirm its status or retry starting it.");
          onChanged();
          return;
        }
      } else {
        const subject = body.length > 80 ? `${body.slice(0, 77)}...` : body;
        await legacy.postObjective(workspaceId, { subject, body }, legacyKey);
      }
      setObjective("");
      if (cloud) {
        v2.saveDraft(workspaceId, draftRevision, "").catch(() => {});
        setDraftRevision(0);
      }
      setNotice("Sent to your team.");
      onChanged();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not send");
    } finally {
      setPosting(false);
    }
  };

  const tiles = data.agents.slice(0, 6);
  const connectionByAgent = new Map(data.connections.map((c) => [c.agentId, c]));

  return (
    <>
      <div className="v2-hero">
        <span className="v2-eyebrow">{hasAgents ? "Team overview" : "Welcome"}</span>
        <h1>{hasAgents ? "What should we tackle?" : "Connect your first agent"}</h1>
        {hasAgents ? (
          <form
            className="v2-ask"
            onSubmit={(e) => {
              e.preventDefault();
              void post();
            }}
          >
            <input
              value={objective}
              onChange={(e) => {
                setObjective(e.target.value);
                scheduleDraftSave(e.target.value);
              }}
              placeholder="Describe what you want done"
              aria-label="Objective"
            />
            <button type="submit" disabled={posting || !objective.trim()}>
              {posting ? "Sending..." : "Send"}
            </button>
          </form>
        ) : null}
        {active.length >= 2 ? (
          <div className="v2-row-flex" style={{ marginTop: 12, flexWrap: "wrap" }}>
            <select className="v2-act" aria-label="Workflow" disabled={posting} value={starter} onChange={(e) => setWorkflow(e.target.value)}>
              {cloud ? <option value="research-review">Research and verify</option> : <option value="message">Message team</option>}
              <option value="draft-review">Draft and review</option>
            </select>
            {pairing ? (
              <>
                <label>Draft <select className="v2-act" disabled={posting} value={author?.id} onChange={(e) => setWriter(e.target.value)}>
                  {active.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select></label>
                <label>Review <select className="v2-act" disabled={posting} value={editor?.id} onChange={(e) => setReviewer(e.target.value)}>
                  {active.filter((a) => a !== author).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select></label>
                <small>The reviewer receives the full draft. You approve the result in Missions.</small>
              </>
            ) : null}
          </div>
        ) : null}
        {notice ? <p style={{ marginTop: 8, fontSize: 13 }}>{notice}</p> : null}
        {preflight && objective.trim().length >= 12 ? (
          <p style={{ marginTop: 8, fontSize: 13, color: preflight.ready ? "var(--color-success)" : "var(--color-accent-2)" }}>
            {preflight.ready
              ? "Agents selected. Each must check in to pick up work."
              : `${preflight.blockers[0]?.problem ?? "not ready"}${preflight.blockers[0]?.fix ? `. ${preflight.blockers[0].fix}` : ""}`}
          </p>
        ) : null}
      </div>
      {tiles.length ? (
        <div className="v2-people">
          {tiles.map((agent) => {
            const icon = platformIcon(agent.platform);
            const conn = connectionByAgent.get(agent.id);
            const stateLabel = conn?.evidence?.label ?? "Waiting for first contact";
            return (
              <div key={agent.id} className="v2-person v2-glass">
                <span className="v2-ico">{icon ? <img src={icon} alt="" /> : agent.name[0]}</span>
                <span>
                  {agent.name}
                  <small>
                    {agent.platform} · {stateLabel}
                  </small>
                </span>
              </div>
            );
          })}
        </div>
      ) : null}
      {hasAgents && workspaceId ? <MemoryCard workspaceId={workspaceId} /> : null}
      {onboardingSlot ?? (
        <div className="v2-paper">
          {hasAgents ? (
            <>
              <h2>Your team is ready</h2>
              <p>Give your team a goal above, or review what they are working on.</p>
              <TeamActivity data={data} />
            </>
          ) : (
            <>
              <h2>Which assistant do you already use?</h2>
              <p>Choose an app and we will guide you through the rest. It usually takes a minute.</p>
              <button className="v2-primary" onClick={() => onConnect()}>
                Connect agent
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}

function TeamActivity({ data }: { data: WorkspaceData }) {
  const recent = data.activity.slice(0, 5);
  if (!recent.length) return <p>Nothing here yet. Send your first objective above.</p>;
  return (
    <div>
      {recent.map((entry) => (
        <div key={entry.id} className="v2-row">
          <b style={{ fontWeight: 560 }}>{entry.summary}</b>
          <small>{timeAgo(entry.createdAt)}</small>
        </div>
      ))}
    </div>
  );
}

function Missions({ data, workspaceId, legacyKey, onChanged }: { data: WorkspaceData; workspaceId?: string; legacyKey?: string | null; onChanged?: () => void }) {
  const [filter, setFilter] = useState(0);
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [openMission, setOpenMission] = useState<string | null>(null);
  const rows = useMemo(() => {
    return data.missions.map((mission) => ({
      id: mission.id,
      goal: mission.goal,
      status: mission.status,
      bucket: mission.status === "accepted" ? 3 : mission.status === "awaiting_review" ? 1 : mission.status === "failed" || mission.status === "cancelled" ? 1 : 2,
      createdAt: mission.createdAt,
    }));
  }, [data.missions]);
  const visible = rows.filter((row) => filter === 0 || row.bucket === filter);
  const statusLabel = (status: string) =>
    status === "awaiting_review" ? "Needs review" : status === "accepted" ? "Complete" : status === "proposed" ? "Ready to start" : status === "failed" ? "Failed" : status === "running" || status === "ready" ? "In progress" : status;
  return (
    <div className="v2-paper" style={{ marginTop: 24 }}>
      <h2>All missions</h2>
      <div className="v2-tabs">
        {["All", "Needs review", "In progress", "Complete"].map((label, n) => (
          <button key={label} className={n === filter ? "on" : ""} onClick={() => setFilter(n)}>
            {label}
          </button>
        ))}
      </div>
      {visible.length === 0 ? (
        <p>Nothing here yet. Send your team a goal from the overview and it will appear here with live status.</p>
      ) : (
        visible.map((row) => (
          <div key={row.id} className="v2-card">
            <div className="v2-row-flex v2-spread">
              <div className="v2-grow">
                <h3>{row.goal}</h3>
                <small>{timeAgo(row.createdAt)}</small>
              </div>
              <span className={`v2-badge ${row.bucket === 3 ? "green" : row.bucket === 2 ? "blue" : ""}`}>{statusLabel(row.status)}</span>
              <button className="v2-act" onClick={() => setOpenMission(row.id)}>
                Open
              </button>
            </div>
          </div>
        ))
      )}
      {data.threads.length ? (
        <>
          <h3 style={{ marginTop: 22 }}>Conversations</h3>
          {data.threads.slice(0, 8).map((thread) => (
            <button key={thread.id} className="v2-tile-button" onClick={() => setOpenThread(thread.id)}>
              <span className="v2-grow">
                {thread.subject}
                <small>{timeAgo(thread.createdAt)}</small>
              </span>
            </button>
          ))}
        </>
      ) : null}
      {openThread && workspaceId ? <ThreadViewer workspaceId={workspaceId} threadId={openThread} legacyKey={legacyKey ?? null} onClose={() => setOpenThread(null)} /> : null}
      {openMission && workspaceId ? (
        <MissionDetail legacyKey={legacyKey} workspaceId={workspaceId} missionId={openMission} onClose={() => setOpenMission(null)} onChanged={onChanged} />
      ) : null}
      {workspaceId ? <RoutineList workspaceId={workspaceId} onChanged={onChanged} /> : null}
    </div>
  );
}

function RoutineList({ workspaceId, onChanged }: { workspaceId: string; onChanged?: () => void }) {
  const [routines, setRoutines] = useState<{ id: string; goal: string; nextAt: string | null; paused: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try {
      const res = await v2.routines(workspaceId);
      setRoutines(res.routines);
    } catch {
      setRoutines([]);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);
  if (routines.length === 0) return null;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await load();
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h3 style={{ marginTop: 22 }}>Routines</h3>
      {routines.map((routine) => (
        <div key={routine.id} className="v2-row">
          <div className="v2-row-flex v2-spread">
            <div className="v2-grow">
              <b style={{ fontWeight: 560 }}>{routine.goal}</b>
              <small>{routine.nextAt ? `scheduled, next ${timeAgo(routine.nextAt)}` : "manual rerun"}</small>
            </div>
            <button className="v2-act" disabled={busy || routine.paused} onClick={() => void act(() => v2.runRoutine(workspaceId, routine.id))}>
              Run now
            </button>
            <button className="v2-act" disabled={busy} onClick={() => void act(() => v2.pauseRoutine(workspaceId, routine.id, !routine.paused))}>
              {routine.paused ? "Resume" : "Pause"}
            </button>
          </div>
        </div>
      ))}
    </>
  );
}

function ArtifactPeek({ legacyKey, workspaceId, artifactId }: { legacyKey?: string | null; workspaceId: string; artifactId: string }) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<unknown>(null);
  const [failed, setFailed] = useState(false);
  const load = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    try {
      const res = await v2.artifact(workspaceId, artifactId, legacyKey);
      setContent(res.artifact.content);
      setOpen(true);
    } catch {
      setFailed(true);
    }
  };
  return (
    <div style={{ marginTop: 8 }}>
      <button className="v2-act" style={{ padding: "4px 10px", fontSize: "0.82rem" }} onClick={() => void load()}>
        {open ? "Hide output" : "View output"}
      </button>
      {failed ? <small style={{ marginLeft: 8 }}>output unavailable</small> : null}
      {open ? (
        <pre
          style={{
            marginTop: 10,
            padding: 14,
            borderRadius: 10,
            background: "oklch(15% 0.02 268 / 0.5)",
            fontSize: "0.8rem",
            lineHeight: 1.55,
            overflow: "auto",
            maxHeight: 320,
            whiteSpace: "pre-wrap",
            color: "var(--color-ink-2)",
          }}
        >
          {typeof content === "string" ? content : content && typeof content === "object" && "text" in content && typeof content.text === "string" && Object.keys(content).length === 1 ? content.text : JSON.stringify(content, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

function MissionDetail({ legacyKey, workspaceId, missionId, onClose, onChanged }: { legacyKey?: string | null; workspaceId: string; missionId: string; onClose: () => void; onChanged?: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof v2.mission>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const load = async () => {
    try {
      setDetail(await v2.mission(workspaceId, missionId, legacyKey));
    } catch {
      setDetail(null);
    }
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missionId]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "action failed");
    } finally {
      setBusy(false);
    }
  };

  const stepBadge = (status: string) =>
    status === "accepted" ? "green" : status === "assigned" || status === "claimed" || status === "running" ? "blue" : status === "awaiting_review" ? "" : "grey";

  return (
    <dialog ref={ref} className="v2-dialog" onClose={onClose}>
      <div className="v2-row-flex v2-spread">
        <span className="v2-k">Mission</span>
        <button className="v2-act" style={{ padding: "6px 12px" }} onClick={() => ref.current?.close()} aria-label="Close">
          Close
        </button>
      </div>
      {!detail ? (
        <p>Loading...</p>
      ) : (
        <>
          <h2 style={{ fontSize: 20 }}>{detail.mission.goal}</h2>
          <p>
            Status: {detail.mission.status}
            {detail.mission.status === "awaiting_review" ? " · your decision is needed" : ""}
          </p>
          {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
          {detail.mission.status === "proposed" ? (
            <button className="v2-primary" disabled={busy} onClick={() => void act(() => v2.startMission(workspaceId, missionId, legacyKey))}>
              Start mission
            </button>
          ) : null}
          {!legacyKey && detail.mission.status === "accepted" ? (
            <button
              className="v2-act"
              disabled={busy}
              title="Save this mission as a repeatable routine. Agent choices are forgotten; routing decides fresh each run."
              onClick={() =>
                void act(async () => {
                  await v2.saveRoutine(workspaceId, missionId);
                })
              }
            >
              Make this a routine
            </button>
          ) : null}
          {!legacyKey ? <TransferControl workspaceId={workspaceId} missionId={missionId} /> : null}
          {detail.steps.map((step) => (
            <div key={step.key} className="v2-row">
              <div className="v2-row-flex v2-spread">
                <div className="v2-grow">
                  <b style={{ fontWeight: 560 }}>{step.title}</b>
                  {step.reason ? <small>{step.reason}</small> : null}
                </div>
                <span className={`v2-badge ${stepBadge(step.status)}`}>{step.status.replace(/_/g, " ")}</span>
              </div>
              {step.outputId ? <ArtifactPeek legacyKey={legacyKey} workspaceId={workspaceId} artifactId={step.outputId} /> : null}
              {detail.mission.status !== "proposed" && step.policy !== "owner_review" ? (
                <button
                  className="v2-act"
                  style={{ padding: "4px 10px", fontSize: "0.82rem", marginTop: 6 }}
                  disabled={busy}
                  onClick={() => void act(() => v2.rerunMission(workspaceId, missionId, step.key, legacyKey))}
                  title="Rerun this step and everything that depends on it. Unrelated finished work is reused as-is."
                >
                  Rerun from here
                </button>
              ) : null}
              {step.status === "awaiting_review" && step.policy === "owner_review" ? (
                <div className="v2-row-flex" style={{ marginTop: 10 }}>
                  <button className="v2-act" disabled={busy} onClick={() => void act(() => v2.decide(workspaceId, missionId, { stepKey: step.key, approved: true }, legacyKey))}>
                    Approve
                  </button>
                  <button className="v2-act" disabled={busy} onClick={() => void act(() => v2.decide(workspaceId, missionId, { stepKey: step.key, approved: false, note: "rejected by owner" }, legacyKey))}>
                    Reject
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </>
      )}
    </dialog>
  );
}

function ThreadViewer({ workspaceId, threadId, legacyKey, onClose }: { workspaceId: string; threadId: string; legacyKey: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [messages, setMessages] = useState<{ id: string; body: string; fromAgentId: string | null; createdAt: string }[] | null>(null);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const load = async () => {
    const headers: Record<string, string> = {};
    if (legacyKey) headers.authorization = `Bearer ${legacyKey}`;
    const res = await fetch(`/api/workspaces/${workspaceId}/threads/${threadId}/messages`, { headers, credentials: "include" });
    if (res.ok) setMessages(await res.json() as typeof messages);
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  const send = async () => {
    const body = reply.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (legacyKey) headers.authorization = `Bearer ${legacyKey}`;
      await fetch(`/api/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ threadId, body }),
      });
      setReply("");
      await load();
    } finally {
      setSending(false);
    }
  };

  return (
    <dialog ref={ref} className="v2-dialog" onClose={onClose}>
      <div className="v2-row-flex v2-spread">
        <span className="v2-k">Conversation</span>
        <button className="v2-act" style={{ padding: "6px 12px" }} onClick={() => ref.current?.close()} aria-label="Close">
          Close
        </button>
      </div>
      {!messages ? (
        <p>Loading...</p>
      ) : messages.length === 0 ? (
        <p>No messages yet.</p>
      ) : (
        messages.map((message) => (
          <div key={message.id} className="v2-row">
            <small style={{ textTransform: "uppercase", letterSpacing: "0.6px", fontSize: 11 }}>{message.fromAgentId ? "Agent" : "You"}</small>
            <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{message.body}</div>
          </div>
        ))
      )}
      <div className="v2-row-flex" style={{ marginTop: 14 }}>
        <input
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          placeholder="Reply"
          aria-label="Reply"
          style={{ flex: 1, height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit", minWidth: 0 }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void send();
          }}
        />
        <button className="v2-act" onClick={() => void send()} disabled={sending || !reply.trim()}>
          {sending ? "Sending..." : "Send"}
        </button>
      </div>
    </dialog>
  );
}

export function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
  return new Date(iso).toLocaleDateString();
}


function MemoryCard({ workspaceId }: { workspaceId: string }) {
  const [rules, setRules] = useState<{ id: string; rule: string }[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try {
      const res = await v2.memoryRules(workspaceId);
      setRules(res.rules);
    } catch {
      setRules([]);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await load();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="v2-paper" style={{ marginBottom: 14 }}>
      <h3>Team memory</h3>
      <p style={{ marginTop: -6 }}>Decisions your agents should honor on every run. They travel with the work.</p>
      {rules.map((rule) => (
        <div key={rule.id} className="v2-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 14 }}>{rule.rule}</span>
          <button className="v2-act" style={{ padding: "3px 8px", fontSize: "0.8rem" }} disabled={busy} onClick={() => void act(() => v2.deleteMemoryRule(workspaceId, rule.id))}>
            Remove
          </button>
        </div>
      ))}
      <form
        className="v2-ask"
        style={{ marginTop: rules.length ? 10 : 0 }}
        onSubmit={(e) => {
          e.preventDefault();
          const rule = draft.trim();
          if (!rule) return;
          setDraft("");
          void act(() => v2.addMemoryRule(workspaceId, rule));
        }}
      >
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add a decision, like: always cite sources" aria-label="New memory rule" />
        <button type="submit" disabled={busy || !draft.trim()}>
          Add
        </button>
      </form>
    </div>
  );
}


function TransferControl({ workspaceId, missionId, onDone }: { workspaceId: string; missionId: string; onDone?: () => void }) {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<{ id: string; name: string; platform: string }[]>([]);
  const [preview, setPreview] = useState<{ goal: string; acceptedOutputs: { stepKey: string }[]; remaining: string[] } | null>(null);
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const openFlow = async () => {
    setOpen(true);
    try {
      const [agentData, previewData] = await Promise.all([legacy.agents(workspaceId), v2.transferPreview(workspaceId, missionId)]);
      setAgents(agentData.map((a) => ({ id: a.id, name: a.name, platform: a.platform })));
      setPreview(previewData);
    } catch {
      setPreview(null);
    }
  };

  if (done) return <p style={{ fontSize: 13, color: "var(--color-success)" }}>Transferred. The destination agent will pick it up through its ordinary work queue.</p>;
  if (!open) {
    return (
      <button className="v2-act" onClick={() => void openFlow()} title="Move the goal, accepted work and remaining steps to another agent. The original reply route stays as it is.">
        Continue in another agent
      </button>
    );
  }
  return (
    <div className="v2-row" style={{ marginTop: 10 }}>
      {preview ? (
        <>
          <p style={{ fontSize: 13, margin: "0 0 8px" }}>
            <b>{preview.goal}</b>
            <br />
            {preview.acceptedOutputs.length} accepted output{preview.acceptedOutputs.length === 1 ? "" : "s"} travel with it.
            {preview.remaining.length ? ` Remaining: ${preview.remaining.join(", ")}.` : " All planned steps are complete."}
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select value={destination} onChange={(e) => setDestination(e.target.value)} style={{ padding: "6px 8px", borderRadius: 8 }} aria-label="Destination agent">
              <option value="">Choose the agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.platform})
                </option>
              ))}
            </select>
            <button
              className="v2-primary"
              disabled={busy || !destination}
              onClick={() => {
                setBusy(true);
                v2
                  .transfer(workspaceId, missionId, destination)
                  .then(() => {
                    setDone(true);
                    onDone?.();
                  })
                  .catch(() => setDone(false))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "Transferring..." : "Transfer"}
            </button>
            <button className="v2-act" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <p style={{ fontSize: 13 }}>Loading preview...</p>
      )}
    </div>
  );
}
