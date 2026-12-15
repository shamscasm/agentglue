import { useState } from "react";
import type { Workspace } from "@agentglue/shared";
import { api, type DashboardSession } from "../api.js";

// Irreversible destructive action behind a typed confirmation: the user must
// type the workspace name before the button arms. Same pattern as GitHub's
// repository deletion.

export function DeleteWorkspaceButton({
  workspace,
  session,
  onDeleted,
}: {
  workspace: Workspace;
  session: DashboardSession;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const armed = typed.trim() === workspace.name;

  async function confirm() {
    if (!armed || pending) return;
    setPending(true);
    setError(null);
    try {
      await api.deleteWorkspace(session);
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "deletion failed");
      setPending(false);
    }
  }

  return (
    <>
      <button
        className="button ghost small danger"
        type="button"
        aria-label="Delete workspace"
        title="Delete workspace"
        onClick={() => {
          setOpen(true);
          setTyped("");
          setError(null);
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h18" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
      </button>

      {open ? (
        <div className="modal-backdrop" role="presentation" onClick={() => !pending && setOpen(false)}>
          <div className="modal delete-modal" role="dialog" aria-modal="true" aria-label="Delete workspace" onClick={(event) => event.stopPropagation()}>
            <h2 className="delete-title">Delete {workspace.name}?</h2>
            <p className="delete-body">
              The workspace and everything in it goes away for good: every bot seat, thread, task, the activity log, and all
              questions. Bots keep their MCP URLs but the URLs stop working. There is no undo.
            </p>
            <label className="delete-confirm-label">
              <span>Type <strong>{workspace.name}</strong> to confirm</span>
              <input
                type="text"
                value={typed}
                autoFocus
                disabled={pending}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void confirm();
                }}
                placeholder={workspace.name}
              />
            </label>
            {error ? <div className="inline-error">{error}</div> : null}
            <div className="delete-actions">
              <button className="button secondary small" type="button" disabled={pending} onClick={() => setOpen(false)}>
                Keep it
              </button>
              <button className="button danger small" type="button" disabled={!armed || pending} onClick={() => void confirm()}>
                {pending ? "Deleting" : "Delete forever"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
