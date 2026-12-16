import { useEffect, useRef, useState } from "react";
import { v2, type CloudSession } from "./api.js";
import { LegacyClaim } from "./Onboarding.js";

// Workspace switching and sign-out. Cloud workspaces come from the membership
// list; the active choice is a navigation hint only, never an auth decision.

export function WorkspaceMenu({
  session,
  activeId,
  onChoose,
  onClose,
  onSignOut,
}: {
  session: CloudSession | null;
  activeId: string | null;
  onChoose: (id: string) => void;
  onClose: () => void;
  onSignOut: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [budgetEditing, setBudgetEditing] = useState<string | null>(null);
  const [budgetDraft, setBudgetDraft] = useState<{ depth: string; concurrent: string; writes: string; perDay: string; runtimeHours: string }>({ depth: "", concurrent: "", writes: "", perDay: "", runtimeHours: "" });

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  // the bootstrap session list goes stale the moment any control writes:
  // archive state decides which verb the button offers, so the menu reads
  // the server's current truth every time it opens.
  const [freshWorkspaces, setFreshWorkspaces] = useState<CloudSession["workspaces"] | null>(null);
  useEffect(() => {
    if (!session) return;
    fetch("/api/v2/workspaces", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { workspaces?: CloudSession["workspaces"] } | null) => {
        if (body?.workspaces) setFreshWorkspaces(body.workspaces);
      })
      .catch(() => {});
  }, [session]);
  const workspaces = freshWorkspaces ?? session?.workspaces ?? [];

  // platform administration is a server-side fact. the probe endpoint answers
  // 200 only for allowlisted admins and 404 otherwise, so rendering the link
  // from this response can never expose the surface to anyone else.
  useEffect(() => {
    if (!session) return;
    fetch("/api/admin/session", { credentials: "include" })
      .then((r) => setIsAdmin(r.ok))
      .catch(() => {});
  }, [session]);

  const rename = async (id: string) => {
    const name = renameValue.trim();
    if (!name) return;
    try {
      await v2.updateWorkspace(id, { name });
      setRenaming(null);
      // the session list is owned by the shell; rechoosing the workspace
      // forces a refresh, and the server is already the source of truth.
      onChoose(id);
    } catch {
      // the dialog stays open; retrying is cheap
    }
  };

  const archive = async (id: string, name: string, unarchive = false) => {
    // archival is deliberate: the confirmation names the workspace so a
    // misclick cannot bury the wrong team's work. archived workspaces stay
    // inspectable but refuse new work; deletion is a separate decision.
    if (!unarchive && !window.confirm(`Archive "${name}"? Nothing new can start there, but everything stays inspectable and you can unarchive it later.`)) return;
    try {
      await v2.updateWorkspace(id, { archived: !unarchive });
      onChoose(id);
    } catch {
      // the menu stays as it was; nothing changed server-side
    }
  };

  const saveBudgets = async (id: string) => {
    // empty fields mean unlimited for the two optional ceilings; the three
    // structural ceilings always carry a value because they are what stands
    // between a looping team and an empty wallet.
    const num = (v: string) => (v.trim() === "" ? undefined : Number(v));
    const opt = (v: string) => (v.trim() === "" ? null : Number(v));
    const depth = num(budgetDraft.depth);
    const concurrent = num(budgetDraft.concurrent);
    const writes = num(budgetDraft.writes);
    if (!depth || !concurrent || !writes || Number.isNaN(depth) || Number.isNaN(concurrent) || Number.isNaN(writes)) return;
    try {
      await v2.updateWorkspace(id, {
        maxDelegationDepth: depth,
        maxConcurrentTasks: concurrent,
        maxRoomWritesPerMinute: writes,
        maxTasksPerDay: opt(budgetDraft.perDay),
        maxTaskRuntimeHours: opt(budgetDraft.runtimeHours),
      });
      setBudgetEditing(null);
      onChoose(id);
    } catch {
      // server refused; the draft stays for correction
    }
  };

  const create = async () => {
    const name = newName.trim();
    if (!name) return;
    try {
      const { workspace } = await v2.createWorkspace(name);
      onChoose(workspace.id);
    } catch {
      // keep dialog open; the error is rare enough that the retry is the fix
    }
  };

  return (
    <dialog ref={ref} className="v2-dialog" onClose={onClose}>
      <div className="v2-row-flex v2-spread">
        <span className="v2-k">AgentGlue</span>
        <button className="v2-act" style={{ padding: "6px 12px" }} onClick={() => ref.current?.close()} aria-label="Close">
          Close
        </button>
      </div>
      <h2>Your workspaces</h2>
      {session ? <p>Signed in with your cloud account.</p> : null}
      {workspaces.map((ws) => (
        <div key={ws.id} className="v2-tile-button" style={{ cursor: "default" }}>
          <button
            style={{ all: "unset", display: "flex", gap: 10, alignItems: "center", flex: 1, cursor: "pointer", minWidth: 0 }}
            onClick={() => onChoose(ws.id)}
          >
            <span className="v2-avatar">{ws.name.slice(0, 2).toUpperCase()}</span>
            <span className="v2-grow">
              {ws.name}
              <small>
                {ws.id === activeId ? "Current workspace · " : ""}
                {ws.inventory
                  ? ws.inventory.agents === 0
                    ? "no agents yet"
                    : `${ws.inventory.agents} agent${ws.inventory.agents === 1 ? "" : "s"} · ${ws.inventory.live > 0 ? `${ws.inventory.live} live` : "none live"}${ws.inventory.lastContact ? ` · last contact ${new Date(ws.inventory.lastContact).toLocaleDateString()}` : ""}`
                  : ""}
              </small>
            </span>
          </button>
          {renaming === ws.id ? (
            <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                aria-label="Rename workspace"
                style={{ height: 32, borderRadius: 8, border: "1px solid #1c284422", padding: "0 8px", font: "inherit", width: 120 }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void rename(ws.id);
                  if (e.key === "Escape") setRenaming(null);
                }}
              />
              <button className="v2-act" style={{ padding: "4px 10px" }} onClick={() => void rename(ws.id)} disabled={!renameValue.trim()}>
                Save
              </button>
            </span>
          ) : (
            <span style={{ display: "flex", gap: 6 }}>
              <button
                className="v2-act"
                style={{ padding: "4px 10px" }}
                onClick={() => { setRenaming(ws.id); setRenameValue(ws.name); }}
                aria-label={`Rename ${ws.name}`}
              >
                Rename
              </button>
              <button
                className="v2-act"
                style={{ padding: "4px 10px" }}
                onClick={() => {
                  if (budgetEditing === ws.id) { setBudgetEditing(null); return; }
                  const current = ws as unknown as { maxDelegationDepth?: number; maxConcurrentTasks?: number; maxRoomWritesPerMinute?: number; maxTasksPerDay?: number | null; maxTaskRuntimeHours?: number | null };
                  setBudgetDraft({
                    depth: String(current.maxDelegationDepth ?? 5),
                    concurrent: String(current.maxConcurrentTasks ?? 25),
                    writes: String(current.maxRoomWritesPerMinute ?? 30),
                    perDay: current.maxTasksPerDay != null ? String(current.maxTasksPerDay) : "",
                    runtimeHours: current.maxTaskRuntimeHours != null ? String(current.maxTaskRuntimeHours) : "",
                  });
                  setBudgetEditing(ws.id);
                }}
                aria-label={`Edit budgets for ${ws.name}`}
              >
                Budgets
              </button>
              <button
                className="v2-act"
                style={{ padding: "4px 10px" }}
                onClick={() => void archive(ws.id, ws.name, Boolean((ws as unknown as { archived?: boolean }).archived))}
                aria-label={(ws as unknown as { archived?: boolean }).archived ? `Unarchive ${ws.name}` : `Archive ${ws.name}`}
              >
                {(ws as unknown as { archived?: boolean }).archived ? "Unarchive" : "Archive"}
              </button>
            </span>
          )}
          {budgetEditing === ws.id ? (
            <div style={{ padding: "10px 4px 4px", display: "grid", gap: 8 }} aria-label={`Budget controls for ${ws.name}`}>
              {([
                ["depth", "Delegation depth ceiling"],
                ["concurrent", "Concurrent task ceiling"],
                ["writes", "Room writes per minute"],
                ["perDay", "Tasks per day (blank = unlimited)"],
                ["runtimeHours", "Task runtime hours (blank = unlimited)"],
              ] as const).map(([key, label]) => (
                <label key={key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, fontSize: 13 }}>
                  <span>{label}</span>
                  <input
                    value={budgetDraft[key]}
                    onChange={(e) => setBudgetDraft((d) => ({ ...d, [key]: e.target.value }))}
                    inputMode="numeric"
                    aria-label={label}
                    style={{ width: 80, height: 30, borderRadius: 8, border: "1px solid #1c284422", padding: "0 8px", font: "inherit" }}
                  />
                </label>
              ))}
              <button className="v2-primary" style={{ marginTop: 4 }} onClick={() => void saveBudgets(ws.id)}>
                Save budgets
              </button>
            </div>
          ) : null}
        </div>
      ))}
      {session ? (
        creating ? (
          <div className="v2-card">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Workspace name"
              aria-label="Workspace name"
              style={{ width: "100%", height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit" }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
            <button className="v2-primary" style={{ marginTop: 10 }} onClick={() => void create()} disabled={!newName.trim()}>
              Create workspace
            </button>
          </div>
        ) : (
          <button className="v2-tile-button" onClick={() => setCreating(true)}>
            <span className="v2-grow">Create a new workspace</span>
          </button>
        )
      ) : null}
      {isAdmin ? (
        <button className="v2-tile-button" onClick={() => { window.location.href = "/admin"; }}>
          <span className="v2-grow">
            Admin dashboard
            <small>Platform statistics, users and audit log</small>
          </span>
        </button>
      ) : null}
      {session ? <LegacyClaim onClaimed={(id) => onChoose(id)} /> : null}
      <p style={{ marginTop: 16 }}>Signing out leaves approved schedules running. Your work stays saved in the cloud.</p>
      <button
        className="v2-act"
        onClick={() => {
          if (session) void v2.logout().catch(() => {});
          onSignOut();
        }}
      >
        Sign out
      </button>
    </dialog>
  );
}
