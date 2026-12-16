import { useEffect, useRef, useState } from "react";
import { matchInstall, type Install } from "./installMatch.js";
import { legacy, v2 } from "./api.js";
import { platformIcon } from "./Shell.js";
import { buildConnectorInstruction } from "@agentglue/protocol";

// The connection wizard, rebuilt around what each platform can actually do.
// The old wizard assumed a pasted prompt could install a connector; it cannot.
// Three honest flow shapes exist:
//   connector: the platform has a real MCP connector install with OAuth. The
//     user installs it there, the OAuth consent on our side creates the agent,
//     and the first tool call verifies the round trip. No pasting, no codes.
//   conversation: provision only on request. The key stays out of the DOM.
//   bridge: software on this computer, unchanged.

type ConnectorPlatform = {
  kind: "connector";
  id: string;
  name: string;
  note: string;
  steps: string[];
  caution: string | null;
  deepLink?: (mcpUrl: string) => { label: string; href: string };
  // some platforms start the same oauth install from a chat message instead
  // of a settings page. the message carries no credentials: it points the
  // assistant at the server url and oauth does the rest.
  pasteMessage?: (mcpUrl: string) => { intro: string; message: string };
};

type ConversationPlatform = {
  kind: "conversation";
  id: string;
  name: string;
  note: string;
  intro: string;
  agentLabel: string;
};

type BridgePlatform = { kind: "bridge"; id: string; name: string; note: string };

type Platform = ConnectorPlatform | ConversationPlatform | BridgePlatform;

const PLATFORMS: Platform[] = [
  {
    kind: "connector",
    id: "chatgpt",
    name: "ChatGPT",
    note: "Install the connector once, sign in with Google",
    steps: [
      "Copy the server URL below.",
      "Open ChatGPT Plugins on the web. Select + then Add custom MCP server.",
      "Name it AgentGlue, paste the URL, and choose OAuth as the authentication.",
      "ChatGPT opens an AgentGlue approval page: sign in, pick this team and name your agent.",
    ],
    caution:
      "After approval, enable AgentGlue in a chat and ask it to run whoami. If custom connectors are missing, check your account and workspace settings.",
    deepLink: () => ({ label: "Open ChatGPT Plugins", href: "https://chatgpt.com/plugins" }),
  },
  {
    kind: "connector",
    id: "claude",
    name: "Claude",
    note: "One click opens Claude's installer",
    steps: [
      "Open Claude's connector setup with the button below. The server URL is already filled in.",
      "Confirm the connector in Claude.",
      "Claude opens an AgentGlue approval page: sign in, pick this team and name your agent.",
    ],
    caution: null,
    deepLink: (mcpUrl) => ({
      label: "Open Claude connector setup",
      href: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=AgentGlue&connectorUrl=${encodeURIComponent(mcpUrl)}`,
    }),
  },
  {
    kind: "connector",
    id: "grok",
    name: "Grok",
    note: "Install the connector, approve once",
    steps: [
      "Copy the AgentGlue server URL below.",
      "In Grok on the web, open the composer plus menu, then Connectors, then Add connector.",
      "Paste the URL and finish the setup. Grok handles OAuth for remote servers automatically.",
      "The AgentGlue approval page opens: sign in, pick this team and name your agent.",
    ],
    caution: "On mobile, connector setup lives under Settings, then Connectors. Business accounts may need an admin to enable custom connectors first.",
  },
  {
    kind: "connector",
    id: "muse",
    name: "Muse",
    note: "One message starts the install, sign in with Google",
    steps: [
      "Copy the message below and paste it into a Muse conversation.",
      "Muse builds the connector and opens an AgentGlue approval page: sign in, pick this team and name your agent.",
      "Alternatively, open Muse Settings, then Connectors, then Add custom connector, and paste the server URL with OAuth authentication.",
    ],
    caution:
      "The message carries no credentials. Muse completes the sign-in itself and stores the connection in its own secure store.",
    pasteMessage: (mcpUrl) => ({
      intro: "Paste this into a Muse conversation. It tells Muse to build the connector with OAuth; nothing secret is in it.",
      message: `Create a Custom Connector for a new remote MCP server, then connect to it:\nName: AgentGlue\nTransport: remote streamable HTTP\nURL: ${mcpUrl}\nAuth: OAuth\nAfter approval, use AgentGlue whoami to show the connected team and agent. If you already have AgentGlue, check the team before reusing it.`,
    }),
  },
  {
    kind: "conversation",
    id: "devin",
    name: "Devin",
    note: "Paste into a Devin session",
    intro:
      "Start a Devin session and paste the message below. Devin will reach the hub, check in, and pick up work whenever the session is active.",
    agentLabel: "Devin",
  },
  {
    kind: "conversation",
    id: "manus",
    name: "Manus",
    note: "Paste into a Manus chat",
    intro: "Paste the message below into a Manus chat. Manus will connect, check in, and act as a teammate while that chat is active.",
    agentLabel: "Manus",
  },
  {
    kind: "conversation",
    id: "other",
    name: "Other assistant",
    note: "Any assistant that can reach the web",
    intro: "Paste the message below into the assistant. It explains the connection step by step and works for any assistant that can make web requests.",
    agentLabel: "Assistant",
  },
  { kind: "bridge", id: "bridge", name: "This computer", note: "Run agents on this machine" },
];

type Phase =
  | { kind: "choose" }
  | { kind: "connector"; platform: ConnectorPlatform; mcpUrl: string; initial: Install[] }
  | { kind: "prepare"; platform: ConversationPlatform }
  | { kind: "conversation"; platform: ConversationPlatform; agentId: string; agentName: string; prompt: string }
  | { kind: "done"; agentName: string; verified: boolean }
  | { kind: "bridge" };

function hubMcpUrl(): string {
  return `${window.location.origin}/mcp`;
}

export function ConnectFlow({
  workspaceId,
  workspaceName,
  onRosterChanged,
  legacyKey,
  cloud,
  presetPlatform,
  onClose,
  onConnected,
}: {
  workspaceId: string;
  workspaceName?: string;
  onRosterChanged?: () => void;
  legacyKey: string | null;
  cloud: boolean;
  presetPlatform?: string | null;
  onClose: () => void;
  onConnected: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "choose" });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const presetRef = useRef<string | null>(null);
  useEffect(() => {
    if (presetPlatform && presetRef.current !== presetPlatform) {
      presetRef.current = presetPlatform;
      const platform = PLATFORMS.find((p) => p.id === presetPlatform);
      if (platform) void begin(platform);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetPlatform]);

  const begin = async (platform: Platform) => {
    setError(null);
    if (platform.kind === "bridge") {
      setPhase({ kind: "bridge" });
      return;
    }
    if (platform.kind === "connector") {
      setBusy(true);
      // Snapshot exchanges, not identities. Reconnecting rotates an existing agent.
      try {
        if (!cloud) throw new Error("Sign in with Google first. Connector approval requires a hosted account.");
        const { installs } = await v2.installs(workspaceId);
        // record the setup intent so the approval page can preselect this
        // team. best-effort: the picker always works without it.
        void fetch(`/api/v2/workspaces/${workspaceId}/setup-intents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ provider: platform.id }),
        }).catch(() => undefined);
        setPhase({
          kind: "connector",
          platform,
          mcpUrl: hubMcpUrl(),
          initial: installs,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load the team roster");
      } finally {
        setBusy(false);
      }
      return;
    }
    setPhase({ kind: "prepare", platform });
  };

  const provision = async (platform: ConversationPlatform) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await legacy.createAgent(
        workspaceId,
        { name: platform.agentLabel, platform: platform.id, wake: { kind: "poll" } },
        legacyKey,
      );
      const token = created.token;
      const agentId = created.agent.id;
      const prompt = buildConnectorInstruction({ mcpUrl: `${window.location.origin}/mcp/${token}` });
      setPhase({ kind: "conversation", platform, agentId, agentName: platform.agentLabel, prompt });
      onRosterChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not prepare the agent");
    } finally {
      setBusy(false);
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
      {phase.kind === "choose" ? (
        <>
          <h2>Connect an agent</h2>
          <p>Choose the app you already work in. Each one connects the way that app actually supports.</p>
          {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
          {PLATFORMS.map((platform) => (
            <button key={platform.id} className="v2-tile-button" disabled={busy} onClick={() => void begin(platform)}>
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
      ) : phase.kind === "prepare" ? (
        <>
          <h2>Connect {phase.platform.name}</h2>
          <p>{phase.platform.intro}</p>
          <p className="v2-note">Create a private setup message for {workspaceName || "this team"} · {workspaceId.slice(-8)}. Only paste it in a trusted session. Opening this screen creates nothing.</p>
          {error && <p role="alert">{error}</p>}
          <button className="v2-primary" disabled={busy} onClick={() => void provision(phase.platform)}>{busy ? "Preparing…" : "Create private message"}</button>
          <button className="v2-act" disabled={busy} onClick={() => { setError(null); setPhase({ kind: "choose" }); }}>Back</button>
        </>
      ) : phase.kind === "connector" ? (
        <ConnectorGuide
          team={workspaceName || "This team"}
          phase={phase}
          workspaceId={workspaceId}
          onBack={() => setPhase({ kind: "choose" })}
          onVerified={(agentName) => {
            onConnected();
            setPhase({ kind: "done", agentName, verified: true });
          }}
          onAuthorized={(agentName) => {
            onRosterChanged?.();
            setPhase({ kind: "done", agentName, verified: false });
          }}
          onRosterChanged={onRosterChanged ?? onConnected}
        />
      ) : phase.kind === "conversation" ? (
        <ConversationGuide
          phase={phase}
          workspaceId={workspaceId}
          legacyKey={legacyKey}
          onBack={() => setPhase({ kind: "choose" })}
          onVerified={() => {
            onConnected();
            setPhase({ kind: "done", agentName: phase.agentName, verified: true });
          }}
        />
      ) : phase.kind === "done" ? (
        <>
          <h2>{phase.verified ? "Tool access verified" : "Approved"}</h2>
          {phase.verified ? (
            <>
              <div className="v2-row">{phase.agentName} connected to {workspaceName || "this team"} and proved tool access.</div>
              <p>
                Replies are on-request for this app: the agent answers while you have a chat with it open. Automatic replies need
                the app to support waking assistants, which this one does not yet. You can test a handoff from the Agents page.
              </p>
            </>
          ) : (
            <>
              <div className="v2-row">{phase.agentName} is approved. Waiting for its first tool call.</div>
              <p>
                The connection is not verified yet: the agent has not used its tools. Ask it to run AgentGlue whoami. If nothing arrives, reopen this wizard for recovery steps.
              </p>
            </>
          )}
          <button className="v2-primary" onClick={() => ref.current?.close()}>
            Done
          </button>
        </>
      ) : (
        <BridgeGuide workspaceId={workspaceId} legacyKey={legacyKey} cloud={cloud} onBack={() => setPhase({ kind: "choose" })} />
      )}
    </dialog>
  );
}

// --- connector platforms -----------------------------------------------------

// Watches the roster for the agent the OAuth consent creates. Two milestones,
// honestly labeled: authorized (the agent row exists, meaning the owner
// completed the approval and the client exchanged its code) and verified (the
// agent has made a real authenticated tool call). Neither is ever displayed
// as more than it is.
function ConnectorGuide({
  team,
  phase,
  workspaceId,
  onBack,
  onVerified,
  onAuthorized,
  onRosterChanged,
}: {
  team: string;
  phase: Extract<Phase, { kind: "connector" }>;
  workspaceId: string;
  onBack: () => void;
  onVerified: (agentName: string) => void;
  onAuthorized: (agentName: string) => void;
  onRosterChanged: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [pasteCopied, setPasteCopied] = useState(false);
  const [authorizedName, setAuthorizedName] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const doneRef = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [issue, setIssue] = useState("");
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState("");
  const [existing, setExisting] = useState(false);
  const [checkCopied, setCheckCopied] = useState(false);
  const [choices, setChoices] = useState<Install[]>([]);
  const [copyError, setCopyError] = useState("");
  const copy = async (value: string, done: (v: boolean) => void) => {
    setCopyError("");
    try { await navigator.clipboard.writeText(value); done(true); }
    catch { done(false); setCopyError("Copy blocked. Allow clipboard access or select the text manually."); }
  };
  const check = "Use AgentGlue to call whoami now. Show the team name, workspace ID and agent name. If you cannot call the tool, show the error.";

  useEffect(() => {
    let stopped = false;
    let pending = false;
    let notified = false;
    const started = Date.now();
    setElapsed(0);
    setPaused(false);
    setIssue("");
    setAuthorizedName(null);
    setChoices([]);
    setExisting(false);
    const timer = window.setInterval(() => {
      const age = Math.floor((Date.now() - started) / 1000);
      setElapsed(age);
      if (age >= 180) {
        stopped = true;
        window.clearInterval(timer);
        window.clearInterval(poll);
        setPaused(true);
      }
    }, 1000);
    const inspect = async () => {
      if (pending || stopped || doneRef.current) return;
      pending = true;
      try {
        const { installs } = await v2.installs(workspaceId);
        if (stopped) return;
        const result = matchInstall(phase.initial, installs, phase.platform.id, selected);
        const { agent } = result;
        setChoices(result.choices);
        setExisting(result.existing);
        setIssue(selected && !agent ? "That connection changed. Select the current one or go back." : "");
        setAuthorizedName(agent?.name ?? null);
        if (!agent) return;
        if (result.verified) {
          doneRef.current = true;
          onVerified(agent.name);
        } else if (!notified) {
          notified = true;
          onRosterChanged();
        }
      } catch {
        if (!stopped) setIssue("Could not check this team. Check your connection and sign-in. Retrying…");
      } finally {
        pending = false;
      }
    };
    const poll = window.setInterval(() => void inspect(), 3000);
    void inspect();
    // the approval round trip completes in another window or tab: when the
    // owner comes back, check once immediately rather than waiting out the
    // interval.
    const onFocus = () => void inspect();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, selected, workspaceId]);

  const link = phase.platform.deepLink?.(phase.mcpUrl);
  // the status ladder, labeled exactly for what has happened. "Needs you to
  // open the app" means nothing has arrived; "Approved" means consent is
  // complete but no tool call has verified the round trip; "Tool access
  // verified" is the terminal state of this guide.
  const status = paused
    ? "Check paused. Resume without reinstalling."
    : issue ||
      (authorizedName
        ? existing
          ? `Checking ${authorizedName}. Run the check below in ${phase.platform.name}.`
          : `Approved. ${authorizedName} has not used its tools yet.`
        : `Needs you to open ${phase.platform.name}.`);
  return (
    <>
      <h2>Connect {phase.platform.name} to {team}</h2>
      <div className="v2-row" role="status" aria-live="polite" style={{ fontWeight: 600 }}>
        {status}
      </div>
      {copyError && <p role="alert">{copyError}</p>}
      {choices.length > 0 && <div className="v2-note">
        <b>Already installed?</b> Select the agent to check it here.
        {choices.map(a => <div key={a.id}><button className="v2-act" onClick={() => setSelected(a.id)}>Check {a.name} · {a.agentId.slice(-8)}</button></div>)}
      </div>}
      {phase.platform.pasteMessage ? (
        <button
          className="v2-primary"
          style={{ display: "block", width: "100%", marginTop: 14, textAlign: "center" }}
          onClick={() => {
            void copy(phase.platform.pasteMessage!(phase.mcpUrl).message, setPasteCopied);
          }}
        >
          {pasteCopied ? `Copied. Paste it in ${phase.platform.name}` : `Copy the ${phase.platform.name} setup message`}
        </button>
      ) : link ? (
        <a className="v2-primary" style={{ display: "block", marginTop: 14, textDecoration: "none", textAlign: "center" }} href={link.href} target="_blank" rel="noreferrer">
          {link.label}
        </a>
      ) : null}
      <p style={{ marginTop: 12 }}>Then ask AgentGlue in {phase.platform.name} to run <b>whoami</b>. One check confirms the whole round trip.</p>
      <div className="v2-row-flex" style={{ gap: 8 }}>
        <button className="v2-act" onClick={() => void copy(check, setCheckCopied)}>{checkCopied ? "Copied check" : "Copy the check"}</button>
        {paused && <button className="v2-act" onClick={() => setAttempt(n => n + 1)}>Resume check</button>}
        {authorizedName && !existing && <button className="v2-act" onClick={() => { doneRef.current = true; onAuthorized(authorizedName); }}>Finish later</button>}
      </div>
      <details style={{ marginTop: 14 }}>
      <summary style={{ cursor: "pointer" }}>Something not working?</summary>
      <div className="v2-note" style={{ marginTop: 8 }}>
        The most common causes: the connector was created without OAuth authentication, the approval page closed before picking
        this team, or the app has not opened the connection yet. Removing the connector in {phase.platform.name} and adding it
        again restarts the approval. If the workspace ID ends differently than {workspaceId.slice(-8)}, authorize again and choose this team.
      </div>
      {selected && <button className="v2-act" onClick={() => setSelected("")}>Change connection</button>}
      </details>
      <details>
      <summary style={{ cursor: "pointer", marginTop: 10 }}>Manual setup</summary>
      <ol className="v2-steps">
        {phase.platform.steps.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
      <div className="v2-row-flex" style={{ gap: 8, marginTop: 12 }}>
        <code className="v2-grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {phase.mcpUrl}
        </code>
        <button
          className="v2-act"
          onClick={() => {
            void copy(phase.mcpUrl, setCopied);
          }}
        >
          {copied ? "Copied" : "Copy URL"}
        </button>
      </div>
      {link ? (
        <a className="v2-primary" style={{ display: "inline-block", marginTop: 12, textDecoration: "none", textAlign: "center" }} href={link.href} target="_blank" rel="noreferrer">
          {link.label}
        </a>
      ) : null}
      {phase.platform.pasteMessage ? (
        <div style={{ marginTop: 12 }}>
          <p className="v2-note">{phase.platform.pasteMessage(phase.mcpUrl).intro}</p>
          <div className="v2-promptbox">
            <pre>{phase.platform.pasteMessage(phase.mcpUrl).message}</pre>
          </div>
          <button
            className="v2-act"
            onClick={() => {
              void copy(phase.platform.pasteMessage!(phase.mcpUrl).message, setPasteCopied);
            }}
          >
            {pasteCopied ? "Copied, paste it in the chat" : "Copy the message"}
          </button>
        </div>
      ) : null}
      {phase.platform.caution ? <p className="v2-note" style={{ marginTop: 12 }}>{phase.platform.caution}</p> : null}
      </details>
      <button className="v2-act" style={{ marginTop: 14 }} onClick={onBack}>
        Back
      </button>
    </>
  );
}

// --- conversation platforms --------------------------------------------------

function ConversationGuide({
  phase,
  workspaceId,
  legacyKey,
  onBack,
  onVerified,
}: {
  phase: Extract<Phase, { kind: "conversation" }>;
  workspaceId: string;
  legacyKey: string | null;
  onBack: () => void;
  onVerified: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [retry, setRetry] = useState(0);
  const [problem, setProblem] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    const started = Date.now();
    let stopped = false;
    let busy = false;
    setProblem(false);
    setElapsed(0);
    const timer = window.setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      setElapsed(seconds);
      if (seconds >= 180) stop();
    }, 1000);
    const poll = window.setInterval(async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        const { connections } = await v2.connections(workspaceId, legacyKey);
        if (stopped) return;
        setProblem(false);
        if (connections.some(a => a.agentId === phase.agentId && a.state === "active" && a.evidence?.verification === "verified")) {
          stop();
          onVerified();
        }
      } catch {
        if (!stopped) setProblem(true);
      } finally {
        busy = false;
      }
    }, 3000);
    function stop() {
      stopped = true;
      window.clearInterval(timer);
      window.clearInterval(poll);
    }
    return stop;
  }, [workspaceId, legacyKey, phase.agentId, retry]);

  return (
    <>
      <h2>Connect {phase.platform.name}</h2>
      <p>{phase.platform.intro}</p>
      <p className="v2-note">This message contains a private access key. Only paste it into your trusted assistant. Keep it out of screenshots and shared chats.</p>
      <p>The private message is ready. Its key stays hidden here.</p>
      <button
        className="v2-primary"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(phase.prompt);
            setCopied(true);
            setCopyFailed(false);
          } catch {
            setCopied(false);
            setCopyFailed(true);
          }
        }}
      >
        {copied ? "Copied, paste it in the chat" : "Copy the message"}
      </button>
      <div className="v2-row" style={{ marginTop: 14 }}>
        {copyFailed && <p>Copy was blocked. Allow clipboard access in this browser and try again.</p>}
        {elapsed >= 180 ? <button className="v2-act" onClick={() => setRetry(n => n + 1)}>Resume check</button>
          : problem ? "Could not check this team. Retrying…"
          : `Waiting for ${phase.agentName} to make a successful tool call.`}
      </div>
      {elapsed > 60 ? (
        <div className="v2-note" style={{ marginTop: 10 }}>
          <strong>Nothing yet?</strong> Make sure the whole message pasted, including the setup steps. If the assistant says it cannot
          reach the server, the connection may be blocked in that app: start a fresh chat there and paste again. The credentials in the
          message only ever join this one team, and you can rotate them from the Agents page at any time.
        </div>
      ) : null}
      <button className="v2-act" style={{ marginTop: 14 }} onClick={onBack}>
        Back
      </button>
    </>
  );
}

// --- this computer -----------------------------------------------------------

function BridgeGuide({
  workspaceId,
  legacyKey,
  cloud,
  onBack,
}: {
  workspaceId: string;
  legacyKey: string | null;
  cloud: boolean;
  onBack: () => void;
}) {
  const [command, setCommand] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      if (!cloud) {
        setCommand(`npx agentglue-bridge --hub ${window.location.origin} --workspace ${workspaceId}`);
        return;
      }
      try {
        const intent = await v2.createPairIntent(workspaceId, "bridge");
        setCommand(`npx agentglue-bridge --hub ${window.location.origin} --pair ${intent.code}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not prepare the bridge pairing");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  void legacyKey;
  return (
    <>
      <h2>This computer</h2>
      <p>
        The bridge runs agents on this machine and connects them to the team with full access to local tools. Run this command in a
        terminal:
      </p>
      {error ? <p style={{ color: "#a33" }}>{error}</p> : null}
      {command ? (
        <div className="v2-row-flex" style={{ gap: 8 }}>
          <code className="v2-grow" style={{ overflowX: "auto", whiteSpace: "nowrap" }}>
            {command}
          </code>
          <button className="v2-act" onClick={() => void navigator.clipboard.writeText(command)}>
            Copy
          </button>
        </div>
      ) : (
        <p>Preparing a one-time pairing code.</p>
      )}
      <p className="v2-note">The pairing code expires after one use. The bridge keeps its own credentials after the first run.</p>
      <button className="v2-act" style={{ marginTop: 14 }} onClick={onBack}>
        Back
      </button>
    </>
  );
}
