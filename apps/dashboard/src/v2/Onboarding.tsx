import { useEffect, useState } from "react";
import { v2 } from "./api.js";
import { platformIcon } from "./Shell.js";
import type { WorkspaceData } from "./Shell.js";

// First-run guidance, persisted server-side per owner per workspace. Three
// honest steps mirror the comp: connect the first assistant, optionally add a
// teammate, then try a handoff. Skip and completion survive devices because
// they are server state, never browser flags.

const CHOICES = [
  { id: "chatgpt", name: "ChatGPT" },
  { id: "claude", name: "Claude" },
  { id: "muse", name: "Muse" },
  { id: "devin", name: "Devin" },
  { id: "bridge", name: "This computer" },
  { id: "other", name: "Other agent" },
] as const;

export type OnboardingState = {
  flow_version: string;
  dismissed_at: string | null;
  completed_at: string | null;
} | null;

export function useOnboardingState(workspaceId: string | null, cloud: boolean) {
  const [state, setState] = useState<OnboardingState>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!workspaceId || !cloud) return;
    setLoaded(false);
    v2.onboarding(workspaceId)
      .then(({ onboarding }) => {
        setState(onboarding);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [workspaceId, cloud]);
  const dismiss = async () => {
    if (!workspaceId) return;
    setState((s) => (s ? { ...s, dismissed_at: new Date().toISOString() } : { flow_version: "v2", dismissed_at: new Date().toISOString(), completed_at: null }));
    await v2.saveOnboarding(workspaceId, { dismissed: true }).catch(() => {});
  };
  const complete = async () => {
    if (!workspaceId) return;
    setState((s) => (s ? { ...s, completed_at: new Date().toISOString() } : { flow_version: "v2", dismissed_at: null, completed_at: new Date().toISOString() }));
    await v2.saveOnboarding(workspaceId, { completed: true }).catch(() => {});
  };
  return { state, loaded, dismiss, complete };
}

export function OnboardingPanel({
  agentCount,
  onConnect,
  onSkip,
  onTest,
}: {
  agentCount: number;
  onConnect: (platform?: string) => void;
  onSkip: () => void;
  onTest: (() => void) | null;
}) {
  const first = agentCount === 0;
  const second = agentCount === 1;
  return (
    <div className="v2-paper">
      <h2>{first ? "Which assistant do you already use?" : second ? "Add a teammate" : "Try a handoff"}</h2>
      <p>
        {first
          ? "Choose an app and we will guide you through the rest. It usually takes a minute."
          : second
            ? "Your first agent is connected. Two agents can pass work between them, or continue with one."
            : "See how a request gets picked up and how the answer comes back."}
      </p>
      {first || second ? (
        <div>
          {CHOICES.map((choice) => (
            <button key={choice.id} className="v2-tile-button" onClick={() => onConnect(choice.id)}>
              <span className="v2-ico">{platformIcon(choice.name) ? <img src={platformIcon(choice.name)!} alt="" /> : choice.name[0]}</span>
              <span className="v2-grow">{choice.name}</span>
              <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          ))}
        </div>
      ) : onTest ? (
        <button className="v2-primary" onClick={onTest}>
          Test a handoff
        </button>
      ) : null}
      <div style={{ marginTop: 16 }}>
        <button className="v2-act" onClick={onSkip}>
          {first ? "Explore first" : "Go to workspace"}
        </button>
      </div>
    </div>
  );
}

// Legacy claim: owners of v1 workspaces bring them into their cloud account
// with the owner key they saved. The key is verified server-side and the
// membership is attached exactly once.

export function LegacyClaim({ onClaimed }: { onClaimed: (workspaceId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [workspaceId, setWorkspaceId] = useState("");
  const [ownerKey, setOwnerKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const claim = async () => {
    if (!workspaceId.trim() || !ownerKey.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v2/workspaces/claim", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: workspaceId.trim(), ownerKey: ownerKey.trim() }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(body?.error?.message ?? "That key did not match this workspace");
        return;
      }
      onClaimed(workspaceId.trim());
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button className="v2-tile-button" onClick={() => setOpen(true)}>
        <span className="v2-grow">
          Bring an existing workspace
          <small>If you used AgentGlue before accounts, claim it with your workspace key</small>
        </span>
      </button>
    );
  }
  return (
    <div className="v2-card">
      <h3>Claim your existing workspace</h3>
      <p>Paste the workspace id and the owner key you saved when you created it.</p>
      {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
      <input
        value={workspaceId}
        onChange={(e) => setWorkspaceId(e.target.value)}
        placeholder="Workspace id, starts with ws_"
        aria-label="Workspace id"
        style={{ width: "100%", height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit", marginBottom: 8 }}
      />
      <input
        value={ownerKey}
        onChange={(e) => setOwnerKey(e.target.value)}
        placeholder="Owner key, starts with ago_"
        aria-label="Owner key"
        style={{ width: "100%", height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit" }}
      />
      <div className="v2-row-flex" style={{ marginTop: 10 }}>
        <button className="v2-primary" style={{ marginTop: 0, width: "auto" }} onClick={() => void claim()} disabled={busy || !workspaceId.trim() || !ownerKey.trim()}>
          {busy ? "Claiming..." : "Claim workspace"}
        </button>
        <button className="v2-act" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
