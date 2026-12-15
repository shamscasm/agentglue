import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityEntry, FeedEvent, HumanQuestion, Message, OutboxRow, PublicAgent, Task, Thread, Workspace } from "@agentglue/shared";
import { api, ApiError, type DashboardSession } from "./api.js";
import { CreateWorkspace } from "./components/CreateWorkspace.js";
import { ConnectScreen } from "./components/ConnectScreen.js";
import { Landing } from "./components/Landing.js";
import { SignIn } from "./components/SignIn.js";
import { ConnectionBadge, TeamScreen, WorkspaceActions, type ConnectionState } from "./components/TeamScreen.js";
import { DeleteWorkspaceButton } from "./components/DeleteWorkspace.js";
import { Onboarding, useOnboarding } from "./components/Onboarding.js";
import { shortId } from "./format.js";

const STORAGE_KEY = "agentglue.session";

type View = "team" | "connect";
type Entry = "landing" | "create" | "signin";

function readHashSession(): DashboardSession | null {
  const match = window.location.hash.match(/^#\/ws\/([^/]+)\/key\/([^/]+)$/);
  if (!match) return null;
  return { workspaceId: decodeURIComponent(match[1] ?? ""), ownerKey: decodeURIComponent(match[2] ?? "") };
}

function readSession(): DashboardSession | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DashboardSession>;
    if (!parsed.workspaceId || !parsed.ownerKey) return null;
    return { workspaceId: parsed.workspaceId, ownerKey: parsed.ownerKey };
  } catch {
    return null;
  }
}

function writeSession(session: DashboardSession | null) {
  if (!session) {
    window.localStorage.removeItem(STORAGE_KEY);
    return;
  }
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export default function App() {
  const [session, setSession] = useState<DashboardSession | null>(() => {
    const fromHash = readHashSession();
    if (fromHash) {
      writeSession(fromHash);
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      return fromHash;
    }
    return readSession();
  });
  const [entry, setEntry] = useState<Entry>("landing");
  const [view, setView] = useState<View>("team");
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [agents, setAgents] = useState<PublicAgent[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [questions, setQuestions] = useState<HumanQuestion[]>([]);
  const [outbox, setOutbox] = useState<OutboxRow[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("offline");
  const [outboxOpen, setOutboxOpen] = useState(false);
  const onboarding = useOnboarding();

  const selectedThreadRef = useRef<string | null>(null);
  const refreshTimer = useRef<number | null>(null);

  const refreshMessages = useCallback(
    async (threadId?: string) => {
      const id = threadId ?? selectedThreadRef.current;
      if (!session || !id) {
        setMessages([]);
        return;
      }
      setMessagesLoading(true);
      try {
        const list = await api.listMessages(session, id);
        if (selectedThreadRef.current === id) setMessages(list);
      } finally {
        if (selectedThreadRef.current === id) setMessagesLoading(false);
      }
    },
    [session],
  );

  const refreshAll = useCallback(async () => {
    if (!session) return;
    const [nextWorkspace, nextAgents, nextThreads, nextTasks, nextActivity, nextQuestions, nextOutbox] = await Promise.all([
      api.getWorkspace(session),
      api.listAgents(session),
      api.listThreads(session),
      api.listTasks(session),
      api.listActivity(session),
      api.listQuestions(session),
      api.listOutbox(session),
    ]);
    setWorkspace(nextWorkspace);
    setAgents(nextAgents);
    setThreads(nextThreads);
    setTasks(nextTasks);
    setActivity(nextActivity);
    setQuestions(nextQuestions);
    setOutbox(nextOutbox);

    const current = selectedThreadRef.current;
    const nextSelected = current && nextThreads.some((thread) => thread.id === current) ? current : (nextThreads[0]?.id ?? null);
    selectedThreadRef.current = nextSelected;
    setSelectedThreadId(nextSelected);
    if (nextSelected) await refreshMessages(nextSelected);
    else setMessages([]);
  }, [session, refreshMessages]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void refreshAll().catch(() => undefined);
    }, 180);
  }, [refreshAll]);

  useEffect(() => {
    if (!session) return;
    setLoading(true);
    setFatalError(null);
    refreshAll()
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          setFatalError("the saved owner key was rejected by the hub");
        } else {
          setFatalError(err instanceof ApiError ? err.message : "workspace data could not be loaded");
        }
      })
      .finally(() => setLoading(false));
  }, [session, refreshAll]);

  useEffect(() => {
    if (!session) return;
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pollTimer: number | null = null;
    let attempts = 0;

    const stopPolling = () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      pollTimer = null;
    };

    const startPolling = () => {
      if (pollTimer !== null) return;
      pollTimer = window.setInterval(() => {
        void refreshAll().catch(() => undefined);
      }, 5000);
    };

    const connect = () => {
      if (stopped) return;
      setConnection(attempts >= 3 ? "polling" : "connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/api/workspaces/${session.workspaceId}/ws?key=${encodeURIComponent(session.ownerKey)}`;
      socket = new WebSocket(url);

      socket.onopen = () => {
        attempts = 0;
        setConnection("live");
        stopPolling();
      };

      socket.onmessage = (frame) => {
        try {
          const event = JSON.parse(String(frame.data)) as FeedEvent | { type: "hello" };
          if (event.type === "hello") return;
          if ("workspaceId" in event && event.workspaceId === session.workspaceId) scheduleRefresh();
        } catch {
          // Ignore malformed frames from a non-contract server.
        }
      };

      socket.onerror = () => {
        socket?.close();
      };

      socket.onclose = () => {
        if (stopped) return;
        attempts += 1;
        if (attempts >= 3) {
          setConnection("polling");
          startPolling();
        } else {
          setConnection("connecting");
        }
        const delay = Math.min(1000 * 2 ** Math.max(0, attempts - 1), 10_000);
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      stopped = true;
      stopPolling();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [session, refreshAll, scheduleRefresh]);

  function createSession(next: DashboardSession) {
    writeSession(next);
    selectedThreadRef.current = null;
    setSelectedThreadId(null);
    setSession(next);
    setView("team");
  }

  function selectThread(threadId: string) {
    selectedThreadRef.current = threadId;
    setSelectedThreadId(threadId);
    void refreshMessages(threadId);
  }

  function clearLocalKey() {
    writeSession(null);
    setSession(null);
    setWorkspace(null);
    setAgents([]);
    setThreads([]);
    setTasks([]);
    setActivity([]);
    setQuestions([]);
    setOutbox([]);
    setMessages([]);
    selectedThreadRef.current = null;
    setSelectedThreadId(null);
    setConnection("offline");
    setFatalError(null);
  }

  function resetLocalKey() {
    if (!window.confirm("Forget the saved owner key on this browser? The workspace itself is not deleted.")) return;
    clearLocalKey();
  }

  if (!session) {
    if (entry === "create") return <CreateWorkspace onCreated={createSession} onBack={() => setEntry("landing")} />;
    if (entry === "signin") return <SignIn onSignedIn={createSession} onBack={() => setEntry("landing")} />;
    return <Landing onCreateWorkspace={() => setEntry("create")} onSignIn={() => setEntry("signin")} />;
  }

  if (fatalError) {
    return (
      <main className="setup-screen">
        <section className="setup-card">
          <div className="product-mark">
            <img className="mark-block" src="/logo-mark.png" alt="" width="28" height="28" />
            <span>agentglue</span>
          </div>
          <div className="setup-heading">
            <h1>Workspace key rejected</h1>
            <p>{fatalError}. Remove the saved key and create or reopen a workspace with a valid owner key.</p>
          </div>
          <button className="button primary" type="button" onClick={clearLocalKey}>
            Remove saved key
          </button>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="side-rail">
        <div className="product-mark rail-mark">
          <img className="mark-block" src="/logo-mark.png" alt="" width="28" height="28" />
          <span>agentglue</span>
        </div>
        <nav className="rail-nav" aria-label="Dashboard">
          <button type="button" className={view === "team" ? "rail-item active" : "rail-item"} onClick={() => setView("team")}>
            <span>Team</span>
            <span className="rail-count">{agents.length}</span>
          </button>
          <button type="button" className={view === "connect" ? "rail-item active" : "rail-item"} onClick={() => setView("connect")}>
            <span>Connect</span>
            <span className="rail-count">+</span>
          </button>
        </nav>
        <div className="rail-section">
          <span className="rail-label">Workspace</span>
          <strong>{workspace?.name ?? "Loading"}</strong>
          <span className="mono rail-id">{workspace ? shortId(workspace.id) : shortId(session.workspaceId)}</span>
        </div>
        <div className="rail-bottom">
          <ConnectionBadge state={connection} />
          <button className="button ghost small" type="button" onClick={resetLocalKey}>
            Forget key
          </button>
        </div>
      </aside>

      <div className="main-shell">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{workspace?.name ?? "Workspace"}</h1>
            <div className="topbar-meta">
              <span>{workspace?.mode ?? "lead"} mode</span>
              <span>hop limit {workspace?.hopLimit ?? 20}</span>
              {workspace ? <span className={workspace.paused ? "workspace-state paused" : "workspace-state"}>{workspace.paused ? "paused" : "running"}</span> : null}
            </div>
          </div>
          <div className="topbar-actions">
            {workspace ? <WorkspaceActions workspace={workspace} session={session} onWorkspace={setWorkspace} /> : null}
            <button className="button secondary small" type="button" onClick={() => setOutboxOpen(true)}>
              Outbox
            </button>
            <button className="button primary small" type="button" onClick={() => setView("connect")}>
              Add agent
            </button>
            <button className="button ghost small" type="button" aria-label="How it works" title="How it works" onClick={onboarding.show}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </button>
            {workspace ? (
              <DeleteWorkspaceButton
                workspace={workspace}
                session={session}
                onDeleted={() => {
                  writeSession(null);
                  setSession(null);
                  setWorkspace(null);
                  setEntry("landing");
                }}
              />
            ) : null}
          </div>
        </header>

        <main className="content-area">
          {view === "connect" ? (
            <ConnectScreen session={session} onCreated={() => void refreshAll().catch(() => undefined)} />
          ) : workspace ? (
            <TeamScreen
              session={session}
              workspace={workspace}
              agents={agents}
              threads={threads}
              tasks={tasks}
              activity={activity}
              questions={questions}
              outbox={outbox}
              messages={messages}
              selectedThreadId={selectedThreadId}
              loading={loading}
              messagesLoading={messagesLoading}
              connection={connection}
              outboxOpen={outboxOpen}
              onSelectThread={selectThread}
              onToggleOutbox={setOutboxOpen}
              refreshAll={refreshAll}
              refreshMessages={refreshMessages}
            />
          ) : (
            <div className="loading-screen">Loading workspace...</div>
          )}
          <Onboarding open={onboarding.open} onClose={onboarding.close} />
        </main>
      </div>
    </div>
  );
}
