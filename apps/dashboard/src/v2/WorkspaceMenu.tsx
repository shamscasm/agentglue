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

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  // platform administration is a server-side fact. the probe endpoint answers
  // 200 only for allowlisted admins and 404 otherwise, so rendering the link
  // from this response can never expose the surface to anyone else.
  useEffect(() => {
    if (!session) return;
    fetch("/api/admin/session", { credentials: "include" })
      .then((r) => setIsAdmin(r.ok))
      .catch(() => {});
  }, [session]);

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
      {session?.workspaces.map((ws) => (
        <button key={ws.id} className="v2-tile-button" onClick={() => onChoose(ws.id)}>
          <span className="v2-avatar">{ws.name.slice(0, 2).toUpperCase()}</span>
          <span className="v2-grow">
            {ws.name}
            <small>{ws.id === activeId ? "Current workspace" : "Switch to this workspace"}</small>
          </span>
        </button>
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
