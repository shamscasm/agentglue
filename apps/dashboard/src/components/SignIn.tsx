// Advanced access: the legacy workspace id and owner key flow. Cloud accounts
// sign in with Google; this screen exists for self-hosted hubs and workspaces
// created before accounts existed. It is deliberately not the default path.

import { useState, type FormEvent } from "react";
import { api, ApiError, type DashboardSession } from "../api.js";
import { InlineError } from "./ui.js";
import { startGoogleSignIn } from "../v2/signin.js";

export function SignIn({ onSignedIn, onBack, onCreate }: { onSignedIn: (session: DashboardSession) => void; onBack: () => void; onCreate: () => void }) {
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
          <h1 id="signin-title">Advanced access</h1>
          <p>
            This is the legacy workspace key flow, kept for self-hosted hubs and older workspaces. On the hosted hub, most people should{" "}
            <button type="button" className="linklike" onClick={() => startGoogleSignIn()}>sign in with Google</button> instead.
          </p>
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
          <div className="setup-secondary">
            <button className="button ghost small" type="button" onClick={onCreate}>
              Create a legacy workspace
            </button>
            <button className="button ghost small" type="button" onClick={onBack}>
              Back
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
