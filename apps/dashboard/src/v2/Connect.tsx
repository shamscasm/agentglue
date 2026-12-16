import { useEffect, useRef, useState } from "react";
import { legacy, v2 } from "./api.js";
import { platformIcon } from "./Shell.js";
import { buildConnectorInstruction } from "@agentglue/protocol";

// The connection wizard, rebuilt around what each platform can actually do.
// The old wizard assumed a pasted prompt could install a connector; it cannot.
// Three honest flow shapes exist:
//   connector: the platform has a real MCP connector install with OAuth. The
//     user installs it there, the OAuth consent on our side creates the agent,
//     and the first tool call verifies the round trip. No pasting, no codes.
//   conversation: the platform (Muse, most consumer assistants) builds its own
//     bridge when told the server URL. The paste carries the full token-bearing
//     URL because nothing else can. The agent row is provisioned up front and
//     the first real call verifies it.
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
      "After approval, open your personal plugins and install AgentGlue, then enable it in a chat with @ and ask it to run whoami. On a Pro plan ChatGPT exposes read-only tools only; full read and write access needs a Business or Enterprise workspace. If tools ever look missing or outdated, remove the plugin and add it again: ChatGPT reads the tool list once at creation.",
    deepLink: () => ({ label: "Open ChatGPT Plugins", href: "https://chatgpt.com/plugins" }),
  },
  {
    kind: "connector",
    id: "claude",
    name: "Claude",
    note: "One click opens Claude's installer",
    steps: [
      "Open Claude's connector setup with the button below. Your team URL is already filled in.",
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
      "Copy your team's connector URL below.",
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
      message: `Create a Custom Connector for a new remote MCP server, then connect to it:\nName: AgentGlue\nTransport: remote streamable HTTP\nURL: ${mcpUrl}\nAuth: OAuth`,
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
  | { kind: "connector"; platform: ConnectorPlatform; mcpUrl: string; knownInstallIds: Set<string> }
  | { kind: "conversation"; platform: ConversationPlatform; agentId: string; agentName: string; prompt: string }
  | { kind: "done"; agentName: string; verified: boolean }
  | { kind: "bridge" };

function hubMcpUrl(): string {
  return `${window.location.origin}/mcp`;
}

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
      // Snapshot exchanges, not identities. Reconnecting rotates an existing agent.
      try {
        if (!cloud) throw new Error("Sign in with Google first. Connector approval requires a hosted account.");
        const { installs } = await v2.installs(workspaceId);
        setPhase({
          kind: "connector",
          platform,
          mcpUrl: hubMcpUrl(),
          knownInstallIds: new Set(installs.map((a) => a.id)),
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load the team roster");
      }
      return;
    }
    // conversation platforms: provision the agent now so the paste can carry
    // its credentials. The agent honestly reads as waiting for first contact
    // until the first real call arrives.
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
      // the roster changed the moment the agent was provisioned; waiting for
      // verification or the next poll would briefly show a roster the owner
      // knows is wrong
      onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not prepare the agent");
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
            <button key={platform.id} className="v2-tile-button" onClick={() => void begin(platform)}>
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
      ) : phase.kind === "connector" ? (
        <ConnectorGuide
          phase={phase}
          workspaceId={workspaceId}
          onBack={() => setPhase({ kind: "choose" })}
          onVerified={(agentName) => {
            onConnected();
            setPhase({ kind: "done", agentName, verified: true });
          }}
          onAuthorized={(agentName) => {
            onConnected();
            setPhase({ kind: "done", agentName, verified: false });
          }}
          onRosterChanged={onConnected}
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
          <h2>{phase.verified ? "Connected and verified" : "Connector installed"}</h2>
          {phase.verified ? (
            <>
              <div className="v2-row">Verified: {phase.agentName} has called its tools.</div>
              <p>The agent can now pick up work from this team. You can test a handoff from the Agents page.</p>
            </>
          ) : (
            <>
              <div className="v2-row">{phase.agentName} is authorized. Waiting for its first tool call.</div>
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
  phase,
  workspaceId,
  onBack,
  onVerified,
  onAuthorized,
  onRosterChanged,
}: {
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
  const [choices, setChoices] = useState<{ id: string; name: string }[]>([]);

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
    const poll = window.setInterval(async () => {
      if (pending || stopped || doneRef.current) return;
      pending = true;
      try {
        const { installs } = await v2.installs(workspaceId);
        if (stopped) return;
        const fresh = installs.filter(a => !phase.knownInstallIds.has(a.id) &&
          (a.surface === phase.platform.id || a.surface === "custom"));
        const agent = selected ? fresh.find(a => a.id === selected)
          : fresh.length === 1 && fresh[0]?.surface === phase.platform.id ? fresh[0] : undefined;
        setChoices(agent ? [] : fresh);
        setIssue(selected && !agent ? "That connection changed. Select the current one or go back." : "");
        setAuthorizedName(agent?.name ?? null);
        if (!agent) return;
        if (agent.verified === 1) {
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
    }, 3000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, selected, workspaceId]);

  const link = phase.platform.deepLink?.(phase.mcpUrl);
  return (
    <>
      <h2>Connect {phase.platform.name}</h2>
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
            void navigator.clipboard?.writeText(phase.mcpUrl).then(() => setCopied(true), () => setCopied(false));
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
              void navigator.clipboard?.writeText(phase.platform.pasteMessage!(phase.mcpUrl).message).then(() => setPasteCopied(true), () => setPasteCopied(false));
            }}
          >
            {pasteCopied ? "Copied, paste it in the chat" : "Copy the message"}
          </button>
        </div>
      ) : null}
      {phase.platform.caution ? <p className="v2-note" style={{ marginTop: 12 }}>{phase.platform.caution}</p> : null}
      <div className="v2-row" style={{ marginTop: 16 }}>
        {paused ? "Check paused. You can resume without reinstalling." : issue || (authorizedName ? `${authorizedName} is authorized. Waiting for its first tool call.` : "Watching for the connector to check in.")}
      </div>
      {choices.length > 0 && <div>
        <p>Which connection did you approve?</p>
        {choices.map(a => <button className="v2-act" key={a.id} onClick={() => setSelected(a.id)}>{a.name} · {a.id.slice(0, 6)}</button>)}
      </div>}
      {paused && <button className="v2-act" onClick={() => { setSelected(""); setAttempt(n => n + 1); }}>Resume check</button>}
      {authorizedName && <button className="v2-act" onClick={() => { doneRef.current = true; onAuthorized(authorizedName); }}>Finish later</button>}
      {elapsed > 45 && !authorizedName ? (
        <div className="v2-note" style={{ marginTop: 10 }}>
          <strong>Nothing yet?</strong> The most common causes: the connector was created without OAuth authentication, the approval
          page was closed before picking a team, or the app has not opened the connection yet. Removing the connector in{" "}
          {phase.platform.name} and adding it again restarts the approval.
        </div>
      ) : null}
      {authorizedName && elapsed > 30 ? (
        <div className="v2-note" style={{ marginTop: 10 }}>
          <strong>Check the connection</strong> In {phase.platform.name}, ask “Use AgentGlue to run whoami and show my team.” This checks tool access. Automatic delivery needs a separate test.
        </div>
      ) : null}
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
      <div className="v2-promptbox">
        <pre>{phase.prompt}</pre>
      </div>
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
        {copyFailed && <p>Copy was blocked. Select the message above and copy it manually.</p>}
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
