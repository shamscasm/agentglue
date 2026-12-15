import { useState, type FormEvent } from "react";
import { api, ApiError, type DashboardSession } from "../api.js";
import type { CreateWorkspaceResult } from "@stickyagents/shared";
import { CopyButton, InlineError } from "./ui.js";

export function CreateWorkspace({ onCreated }: { onCreated: (session: DashboardSession) => void }) {
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CreateWorkspaceResult | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (!name.trim()) {
      setError("enter a workspace name");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const created = await api.createWorkspace({ name: name.trim() });
      setResult(created);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "workspace creation failed");
    } finally {
      setPending(false);
    }
  }

  function enterWorkspace() {
    if (!result) return;
    onCreated({ workspaceId: result.workspace.id, ownerKey: result.ownerKey });
  }

  return (
    <main className="setup-screen">
      <section className="setup-card" aria-labelledby="setup-title">
        <div className="product-mark">
          <span className="mark-block">sa</span>
          <span>stickyagents</span>
        </div>
        {!result ? (
          <>
            <div className="setup-heading">
              <h1 id="setup-title">Create a workspace</h1>
              <p>One workspace holds the roster, threads, tasks, activity, questions, and wake outbox for a team of bots.</p>
            </div>
            <form onSubmit={submit} className="setup-form">
              <label htmlFor="workspace-name">Workspace name</label>
              <input
                id="workspace-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Launch crew"
                autoComplete="off"
                autoFocus
                maxLength={80}
              />
              <InlineError message={error} />
              <button className="button primary" type="submit" disabled={pending}>
                {pending ? "Creating..." : "Create workspace"}
              </button>
            </form>
          </>
        ) : (
          <div className="owner-key-reveal">
            <div className="setup-heading">
              <h1 id="setup-title">Save the owner key</h1>
              <p>This key is shown once. Anyone with it can administer the workspace.</p>
            </div>
            <div className="secret-box">
              <span className="secret-label">Owner key</span>
              <code>{result.ownerKey}</code>
              <CopyButton value={result.ownerKey} label="Copy key" />
            </div>
            <div className="warning-box">Store it in a password manager now. The dashboard keeps it only in this browser's localStorage.</div>
            <button className="button primary" type="button" onClick={enterWorkspace}>
              Open workspace
            </button>
          </div>
        )}
      </section>
    </main>
  );
}
