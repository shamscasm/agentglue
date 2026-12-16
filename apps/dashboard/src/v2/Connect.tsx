import { useEffect, useRef, useState } from "react";
import { legacy, v2 } from "./api.js";
import { platformIcon } from "./Shell.js";

// The connection wizard. For nontechnical users the whole flow is: pick the
// app, copy one instruction, paste it into that assistant. The assistant uses
// the pairing code to register itself. Nothing technical is shown up front;
// the manual token path stays under Advanced.

const PLATFORMS = [
  { id: "chatgpt", name: "ChatGPT", note: "Use a chat, work session or dot" },
  { id: "claude", name: "Claude", note: "Claude or Claude Code" },
  { id: "muse", name: "Muse", note: "Meta Muse or Muse Code" },
  { id: "grok", name: "Grok", note: "Grok or Grok Bots" },
  { id: "devin", name: "Devin", note: "A Devin cloud session" },
  { id: "manus", name: "Manus", note: "Manus agent" },
  { id: "kimi", name: "Kimi", note: "Kimi assistant" },
  { id: "bridge", name: "This computer", note: "Run agents on this Mac, Linux or Windows machine" },
  { id: "other", name: "Other agent", note: "Any assistant that can use tools" },
] as const;

type Phase =
  | { kind: "choose" }
  | { kind: "instruct"; platform: string; intentId: string; code: string; prompt: string }
  | { kind: "done"; agentName: string }
  | { kind: "advanced"; platform: string };

export function ConnectFlow({
  workspaceId,
  legacyKey,
  cloud,
  presetPlatform,
  onClose,
  onConnected,
}: {
  workspaceId: string;
  legacyKey: string | null;
  cloud: boolean;
  presetPlatform?: string | null;
  onClose: () => void;
  onConnected: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "choose" });
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    ref.current?.showModal();
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, []);

  const presetRef = useRef<string | null>(null);
  useEffect(() => {
    if (presetPlatform && presetRef.current !== presetPlatform) {
      presetRef.current = presetPlatform;
      void startPairing(presetPlatform);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetPlatform]);

  const stopPolling = () => {
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const startPairing = async (platformId: string) => {
    setError(null);
    if (cloud) {
      try {
        const created = await v2.createPairIntent(workspaceId, platformId);
        const prompt = buildPrompt(created.code, platformId);
        setPhase({ kind: "instruct", platform: platformId, intentId: created.intentId, code: created.code, prompt });
        stopPolling();
        pollRef.current = window.setInterval(async () => {
          try {
            const { intent: current } = await v2.pairIntent(workspaceId, created.intentId);
            if (current.state === "verified") {
              stopPolling();
              onConnected();
              setPhase({ kind: "done", agentName: current.agentName ?? "Your agent" });
            } else if (current.state === "expired" || current.state === "cancelled") {
              stopPolling();
              setError("That pairing code expired. Start again to get a fresh one.");
              setPhase({ kind: "choose" });
            }
          } catch {
            // keep polling; transient failures should not break pairing
          }
        }, 3000);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not start pairing");
      }
    } else {
      setPhase({ kind: "advanced", platform: platformId });
    }
  };

  return (
    <dialog ref={ref} className="v2-dialog" onClose={onClose}>
      <div className="v2-row-flex v2-spread">
        <span className="v2-k">AgentGlue</span>
        <button
          className="v2-act"
          style={{ padding: "6px 12px" }}
          onClick={() => {
            stopPolling();
            ref.current?.close();
          }}
          aria-label="Close"
        >
          Close
        </button>
      </div>
      {phase.kind === "choose" ? (
        <>
          <h2>Connect an agent</h2>
          <p>Choose the app you already work in.</p>
          {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
          {PLATFORMS.map((platform) => (
            <button key={platform.id} className="v2-tile-button" onClick={() => void startPairing(platform.id)}>
              <span className="v2-ico">
                {platformIcon(platform.name) ? <img src={platformIcon(platform.name)!} alt="" /> : platform.name[0]}
              </span>
              <span className="v2-grow">
                {platform.name}
                <small>{platform.note}</small>
              </span>
              <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          ))}
        </>
      ) : phase.kind === "instruct" ? (
        <Instruct phase={phase} onBack={() => { stopPolling(); setPhase({ kind: "choose" }); }} />
      ) : phase.kind === "done" ? (
        <>
          <h2>Connected</h2>
          <div className="v2-row">Identity confirmed · Pairing verified</div>
          <p>Your agent can now pick up work from this workspace. You can test a handoff from the Agents page.</p>
          <button className="v2-primary" onClick={() => ref.current?.close()}>
            Done
          </button>
        </>
      ) : (
        <AdvancedManual workspaceId={workspaceId} legacyKey={legacyKey} platform={phase.kind === "advanced" ? phase.platform : "other"} onBack={() => setPhase({ kind: "choose" })} onCreated={() => { onConnected(); setPhase({ kind: "done", agentName: "Your agent" }); }} />
      )}
    </dialog>
  );
}

function buildPrompt(code: string, platform: string): string {
  return [
    `Please connect this conversation to my AgentGlue team.`,
    ``,
    `1. Confirm pairing with code ${code}.`,
    `2. Run a connection check when you are done.`,
    `3. Stop after the check and wait for work.`,
    ``,
    `If you do not know how, ask me for the setup link.`,
  ].join("\n");
}

function bridgeInstructions(code: string): string {
  // the hub is always the host serving this page, so local development pairs
  // against the local worker and production pairs against production
  const hub = window.location.origin;
  return [
    "# in a terminal on the computer you want to connect:",
    "git clone https://github.com/shamscasm/agentglue",
    "cd agentglue && npm install",
    `node apps/bridge/src/cli.mjs pair ${hub} ${code}`,
    "node apps/bridge/src/cli.mjs run",
  ].join("\n");
}

function Instruct({ phase, onBack }: { phase: { platform: string; intentId: string; code: string; prompt: string }; onBack: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phase.prompt);
      setCopied(true);
    } catch {
      // clipboard can be unavailable; the text is selectable in the box
    }
  };
  if (phase.platform === "bridge") {
    const instructions = bridgeInstructions(phase.code);
    return (
      <>
        <h2>Connect this computer</h2>
        <p>
          Run these commands in a terminal on the computer you want to connect. The bridge pairs with the code, stays connected, and runs
          assigned work through the runtimes it actually finds on that machine.
        </p>
        <div className="v2-box">{instructions}</div>
        <button
          className="v2-primary"
          onClick={() => {
            void navigator.clipboard.writeText(instructions).then(
              () => setCopied(true),
              () => undefined,
            );
          }}
        >
          {copied ? "Copied · Waiting for the bridge" : "Copy commands"}
        </button>
        <div style={{ marginTop: 8 }}>
          <button className="v2-act" onClick={onBack}>
            Choose a different app
          </button>
        </div>
      </>
    );
  }
  return (
    <>
      <h2>Connect {platformName(phase.platform)}</h2>
      <p>
        Copy this and paste it into {platformName(phase.platform)}. Use the conversation where you want replies to arrive.
      </p>
      <div className="v2-box">{phase.prompt}</div>
      <button className="v2-primary" onClick={() => void copy()}>
        {copied ? "Copied · Waiting for reply" : "Copy instruction"}
      </button>
      <p style={{ marginTop: 14 }}>
        <small>Waiting for your assistant to confirm pairing. This window updates on its own.</small>
      </p>
      <button className="v2-act" onClick={onBack}>
        Choose a different app
      </button>
    </>
  );
}

function platformName(id: string): string {
  return (PLATFORMS.find((p) => p.id === id)?.name ?? id) as string;
}

// The manual path stays available for legacy-key workspaces and for custom or
// self-hosted agents that connect with a token directly.
function AdvancedManual({
  workspaceId,
  legacyKey,
  platform,
  onBack,
  onCreated,
}: {
  workspaceId: string;
  legacyKey: string | null;
  platform: string;
  onBack: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const create = async () => {
    if (!name.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const { agent } = await legacy.createAgent(workspaceId, { name: name.trim(), platform, wake: { kind: "poll" } }, legacyKey);
      setToken(agent.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create agent");
    } finally {
      setCreating(false);
    }
  };
  if (token) {
    const mcpUrl = `${window.location.origin}/mcp`;
    return (
      <>
        <h2>Almost connected</h2>
        <p>Give this setup to your assistant. It appears once, so copy it now.</p>
        <div className="v2-box">{`Connect to the AgentGlue MCP server at ${mcpUrl} with bearer token ${token}. Then run a connection check.`}</div>
        <button
          className="v2-primary"
          onClick={() => {
            void navigator.clipboard.writeText(`Connect to the AgentGlue MCP server at ${mcpUrl} with bearer token ${token}. Then run a connection check.`).catch(() => {});
            onCreated();
          }}
        >
          Copy and finish
        </button>
      </>
    );
  }
  return (
    <>
      <h2>Connect manually</h2>
      <p>Name this agent. It will check in for work on a schedule you configure in the assistant itself.</p>
      {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Agent name, for example Researcher"
        aria-label="Agent name"
        style={{ width: "100%", height: 42, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit" }}
      />
      <button className="v2-primary" onClick={() => void create()} disabled={creating || !name.trim()}>
        {creating ? "Creating..." : "Create connection"}
      </button>
      <button className="v2-act" onClick={onBack}>
        Back
      </button>
    </>
  );
}
