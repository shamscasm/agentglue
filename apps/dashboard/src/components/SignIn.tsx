import { useState, type FormEvent } from "react";
import { api, ApiError, type DashboardSession } from "../api.js";
import { InlineError } from "./ui.js";

export function SignIn({ onSignedIn, onBack }: { onSignedIn: (session: DashboardSession) => void; onBack: () => void }) {
  const [workspaceId, setWorkspaceId] = useState("");
  const [ownerKey, setOwnerKey] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (!workspaceId.trim() || !ownerKey.trim()) {
      setError("enter the workspace id and the owner key");
      return;
    }
    setPending(true);
    setError(null);
    const session = { workspaceId: workspaceId.trim(), ownerKey: ownerKey.trim() };
    try {
      await api.getWorkspace(session);
      onSignedIn(session);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? "that key does not open this workspace" : err instanceof ApiError ? err.message : "could not reach the hub");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="setup-screen">
      <section className="setup-card" aria-labelledby="signin-title">
        <div className="product-mark">
          <img className="mark-block" src="/logo-mark.png" alt="" width="28" height="28" />
          <span>agentglue</span>
        </div>
        <div className="setup-heading">
          <h1 id="signin-title">Open your workspace</h1>
          <p>The workspace id sits in the dashboard's side rail. The owner key was shown once when the workspace was created.</p>
        </div>
        <form onSubmit={submit} className="setup-form">
          <label htmlFor="signin-workspace">Workspace id</label>
          <input
            id="signin-workspace"
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.target.value)}
            placeholder="ws_..."
            autoComplete="off"
            autoFocus
          />
          <label htmlFor="signin-key">Owner key</label>
          <input
            id="signin-key"
            type="password"
            value={ownerKey}
            onChange={(event) => setOwnerKey(event.target.value)}
            placeholder="ago_..."
            autoComplete="off"
          />
          <InlineError message={error} />
          <button className="button primary" type="submit" disabled={pending}>
            {pending ? "Opening..." : "Open workspace"}
          </button>
          <button className="button ghost small" type="button" onClick={onBack}>
            Back
          </button>
        </form>
      </section>
    </main>
  );
}
