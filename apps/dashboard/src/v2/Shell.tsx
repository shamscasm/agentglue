import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { v2, legacy, type CloudSession, type ConnectionStatus } from "./api.js";
import { Overview } from "./Overview.js";
import { Agents } from "./Agents.js";
import { Reviews } from "./Reviews.js";
import { ConnectFlow } from "./Connect.js";
import { WorkspaceMenu } from "./WorkspaceMenu.js";
import { Rooms } from "./Rooms.js";
import { Activity } from "./Activity.js";
import { Team } from "../team/Team.js";
import { useCrew } from "../team/useCrew.js";
import { OnboardingPanel, useOnboardingState } from "./Onboarding.js";

export type Page = "team" | "overview" | "missions" | "rooms" | "reviews" | "agents" | "activity";

export type WorkspaceData = {
  agents: import("./api.js").AgentSummary[];
  connections: ConnectionStatus[];
  questions: { id: string; question: string; status: string; answer: string | null; createdAt: string }[];
  tasks: { id: string; title: string; status: string; assignedTo: string | null; createdAt: string }[];
  threads: { id: string; subject: string; createdAt: string }[];
  activity: { id: string; kind: string; summary: string; createdAt: string }[];
  missions: { id: string; goal: string; status: string; createdAt: string }[];
};

export type ShellProps = {
  session: CloudSession | null; // cloud session, or null in legacy-key mode
  legacyKey: string | null;
  initialWorkspaceId: string | null;
  onSignOut: () => void;
};

const PLATFORM_ICONS: Record<string, string> = {
  chatgpt: "/platforms/openai.png",
  openai: "/platforms/openai.png",
  claude: "/platforms/claude.png",
  "claude code": "/platforms/claude.png",
  codex: "/platforms/openai.png",
  grok: "/platforms/grok.png",
  muse: "/platforms/muse.png",
  "muse code": "/platforms/muse.png",
  devin: "/platforms/devin.png",
  "devin local": "/platforms/devin.png",
  manus: "/platforms/manus.png",
  kimi: "/platforms/kimi.png",
  mouse: "/platforms/mouse.png",
};

export function platformIcon(platform: string): string | null {
  const key = platform.toLowerCase();
  for (const [name, src] of Object.entries(PLATFORM_ICONS)) {
    if (key.includes(name)) return src;
  }
  return null;
}

export function wakeLabel(kind: string | undefined): string {
  switch (kind) {
    case "poll":
      return "Scheduled";
    case "push":
      return "Automatically reachable";
    case "events":
      return "Automatically reachable";
    default:
      return "On request";
  }
}

function Icon({ d }: { d: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

const ICONS = {
  team: "M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-3.8-.8L3 21l1.9-5A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z",
  overview: "M3 12l9-8 9 8M5 10v10h5v-6h4v6h5V10",
  missions: "M4 6h16M4 12h16M4 18h10",
  rooms: "M4 4h16v12H4z M9 20h6",
  reviews: "M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9",
  agents: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  activity: "M3 12h4l2-7 4 14 2-7h6",
};

export function Shell({ session, legacyKey, initialWorkspaceId, onSignOut }: ShellProps) {
  const [workspaceId, setWorkspaceId] = useState<string | null>(initialWorkspaceId);
  const [page, setPage] = useState<Page>("team");
  const [data, setData] = useState<WorkspaceData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectPreset, setConnectPreset] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [workspaceName, setWorkspaceName] = useState<string>("");

  // resolve the active workspace for cloud sessions
  useEffect(() => {
    if (!session) return;
    if (workspaceId && session.workspaces.some((w) => w.id === workspaceId)) {
      setWorkspaceName(session.workspaces.find((w) => w.id === workspaceId)?.name ?? "");
      return;
    }
    const resume = session.resumeTo?.match(/^\/w\/([^/]+)/)?.[1] ?? null;
    const first = session.workspaces[0]?.id ?? null;
    const chosen = resume && session.workspaces.some((w) => w.id === resume) ? resume : first;
    setWorkspaceId(chosen);
    setWorkspaceName(session.workspaces.find((w) => w.id === chosen)?.name ?? "");
  }, [session, workspaceId]);

  const refreshId = useRef(0);
  const refresh = useCallback(async () => {
    if (!workspaceId) return;
    const requestId = ++refreshId.current;
    try {
      const key = legacyKey;
      const [agents, questions, tasks, threads, activity, missionList] = await Promise.all([
        legacy.agents(workspaceId, key),
        legacy.questions(workspaceId, key),
        legacy.tasks(workspaceId, key),
        legacy.threads(workspaceId, key),
        legacy.activity(workspaceId, key),
        v2.missions(workspaceId).then((r) => r.missions).catch(() => []),
      ]);
      let connections: ConnectionStatus[] = [];
      if (session) {
        try {
          connections = (await v2.connections(workspaceId)).connections;
        } catch {
          connections = [];
        }
      }
      try {
        const ws = await legacy.workspace(workspaceId, key);
        if (requestId === refreshId.current) setWorkspaceName(ws.name);
      } catch {
        // keep current name
      }
      if (requestId !== refreshId.current) return;
      setData({ agents, questions, tasks, threads, activity, connections, missions: missionList });
      setError(null);
    } catch (err) {
      if (requestId === refreshId.current) setError(err instanceof Error ? err.message : "failed to load");
    }
  }, [workspaceId, legacyKey, session]);

  useEffect(() => {
    setData(null); // switching workspaces never shows the previous tenant's data
    void refresh();
    return () => {
      refreshId.current++;
    };
  }, [refresh]);

  // The hub pushes every change; a burst of them costs one reload.
  const refreshTimer = useRef(0);
  const refreshSoon = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => void refresh(), 300);
  }, [refresh]);
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);
  const crew = useCrew(workspaceId, legacyKey, refreshSoon);

  const openCount = useMemo(() => (data ? data.questions.filter((q) => q.status === "open").length : 0), [data]);

  // things only the owner can move along
  const waiting = useMemo(
    () => (crew.data ? crew.data.messages.filter((m) => m.kind === "question" && !m.resolved).length + (crew.data.state.phase === "approval" ? 1 : 0) : 0),
    [crew.data],
  );
  useEffect(() => {
    document.title = `${waiting ? `(${waiting}) ` : ""}${workspaceName || "agentglue"}`;
  }, [waiting, workspaceName]);

  const cloud = !!session;
  const onboarding = useOnboardingState(workspaceId, cloud);

  const ownerInitials = useMemo(() => {
    const name = "Workspace owner";
    return name
      .split(/\s+/)
      .map((part) => part[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase();
  }, [session]);

  const chooseWorkspace = useCallback(
    (id: string) => {
      setWorkspaceId(id);
      setMenuOpen(false);
      setPage("team");
      if (session) void v2.lastOpened(id).catch(() => {});
    },
    [session],
  );

  const nav: { id: Page; label: string; icon: string; count?: number }[] = [
    { id: "team", label: "Team", icon: ICONS.team, count: waiting },
    { id: "agents", label: "Agents", icon: ICONS.agents },
  ];
  // the older, asynchronous way of working: inboxes, missions and rooms
  const more: typeof nav = [
    { id: "overview", label: "Overview", icon: ICONS.overview },
    { id: "missions", label: "Missions", icon: ICONS.missions },
    { id: "rooms", label: "Rooms", icon: ICONS.rooms },
    { id: "reviews", label: "Reviews", icon: ICONS.reviews, count: openCount },
    { id: "activity", label: "Activity", icon: ICONS.activity },
  ];
  const navButton = (item: (typeof nav)[number]) => (
    <button key={item.id} className={`v2-nav-button${page === item.id ? " on" : ""}`} aria-current={page === item.id ? "page" : undefined} onClick={() => setPage(item.id)}>
      <Icon d={item.icon} />
      {item.label}
      {item.count ? <span className="v2-nav-count">{item.count}</span> : null}
    </button>
  );

  return (
    <div className="v2-shell">
      <img className="v2-sky" alt="" src="/photos/agentglue-sky.png" />
      <div className="v2-scrim" />
      <main className="v2-main">
        <aside className="v2-rail v2-glass">
          <div className="v2-brand">
            <img src="/logo-mark.png" alt="" />
            agentglue
          </div>
          <span className="v2-rail-label">Workspace</span>
          {nav.map(navButton)}
          <span className="v2-rail-label">More</span>
          {more.map(navButton)}
          <div className="v2-rail-bottom">
            <button
              className="v2-nav-button"
              style={{ width: "auto", padding: "6px 8px", minHeight: 0 }}
              onClick={() => setMenuOpen(true)}
              aria-label="Your workspaces"
            >
              <span className="v2-avatar">{ownerInitials}</span>
              <span className="v2-who">
                {workspaceName || "Your workspaces"}
                <small>Switch workspace</small>
              </span>
            </button>
          </div>
        </aside>
        <section className="v2-content">
          {page === "team" && workspaceId ? (
            <Team
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              legacyKey={legacyKey}
              crew={crew}
              onHosted={() => { setConnectPreset(null); setConnectOpen(true); }}
            />
          ) : error ? (
            <div className="v2-paper">
              <h2>Something went wrong</h2>
              <p>{error}</p>
              <button className="v2-act" onClick={() => void refresh()}>
                Try again
              </button>
            </div>
          ) : !workspaceId ? (
            <div className="v2-paper">
              <h2>No workspace yet</h2>
              <p>Create your first team to get started.</p>
            </div>
          ) : !data ? (
            <div className="v2-paper">
              <h2>{workspaceName}</h2>
              <p>Loading your workspace...</p>
            </div>
          ) : page === "rooms" ? (
            <Rooms workspaceId={workspaceId} legacyKey={legacyKey} />
          ) : page === "agents" ? (
            <Agents workspaceId={workspaceId} data={data} legacyKey={legacyKey} cloud={!!session} onConnect={(platform) => { setConnectPreset(platform ?? null); setConnectOpen(true); }} onChanged={() => void refresh()} />
          ) : page === "reviews" ? (
            <Reviews workspaceId={workspaceId} data={data} legacyKey={legacyKey} onChanged={() => void refresh()} />
          ) : page === "activity" ? (
            <Activity workspaceId={workspaceId} />
          ) : (
            <Overview
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              data={data}
              legacyKey={legacyKey}
              page={page}
              onConnect={(platform) => { setConnectPreset(platform ?? null); setConnectOpen(true); }}
              onChanged={() => void refresh()}
              onboardingSlot={
                cloud && onboarding.loaded && !onboarding.state?.completed_at && !onboarding.state?.dismissed_at && page === "overview" ? (
                  <OnboardingPanel
                    agentCount={data.agents.length}
                    onConnect={(platform) => {
                      setConnectPreset(platform ?? null);
                      setConnectOpen(true);
                    }}
                    onSkip={() => void onboarding.dismiss()}
                    onTest={data.agents.length >= 2 ? () => setPage("agents") : null}
                  />
                ) : null
              }
            />
          )}
        </section>
      </main>
      {connectOpen && workspaceId ? (
        <ConnectFlow
          key={workspaceId}
          workspaceName={workspaceName}
          onRosterChanged={() => void refresh()}
          workspaceId={workspaceId}
          legacyKey={legacyKey}
          cloud={!!session}
          presetPlatform={connectPreset}
          onClose={() => setConnectOpen(false)}
          onConnected={() => {
            void refresh();
            if (data && data.agents.length >= 1) void onboarding.complete();
          }}
        />
      ) : null}
      {menuOpen ? (
        <WorkspaceMenu
          session={session}
          activeId={workspaceId}
          onChoose={chooseWorkspace}
          onClose={() => setMenuOpen(false)}
          onSignOut={onSignOut}
        />
      ) : null}
    </div>
  );
}
