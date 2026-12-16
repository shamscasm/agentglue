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
      "Copy your team's connector URL below.",
      "In ChatGPT on the web, open Settings, then Connectors, and add a custom MCP server.",
      "Name it AgentGlue, paste the URL, and choose OAuth as the authentication.",
      "ChatGPT opens an AgentGlue approval page: sign in, pick this team and name your agent.",
    ],
    caution:
      "ChatGPT shows every tool in developer mode (Pro plans) or when a workspace admin publishes the connector (Business and Enterprise). On other plans the connector installs but ChatGPT may only expose retrieval tools. That is a ChatGPT limitation, not a connection failure.",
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
    kind: "conversation",
    id: "muse",
    name: "Muse",
    note: "Muse builds its own connector in the chat",
    intro:
      "Muse has no connector settings page. Instead it builds a connector inside the conversation when you give it the server details, and stores the credentials in its own secure store. Paste one message and Muse does the rest.",
    agentLabel: "Muse",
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
  | { kind: "runner"; credential: string }
  | { kind: "choose" }
  | { kind: "connector"; platform: ConnectorPlatform; mcpUrl: string; knownAgentIds: Set<string> }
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

  const [creating, setCreating] = useState(false);
  const addRunner = async (provider: "openai" | "anthropic") => {
    setCreating(true);
    setError(null);
    try {
      const name = provider === "openai" ? "OpenAI API" : "Claude API";
      const { token } = await legacy.createAgent(workspaceId, {
        name, platform: provider === "openai" ? "chatgpt" : "claude", wake: { kind: "poll" },
      }, legacyKey);
      setPhase({ kind: "runner", credential: `${provider.toUpperCase()}_MCP_URL=${window.location.origin}/mcp/${token}` });
      onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create API agent");
    } finally {
      setCreating(false);
    }
  };

  const begin = async (platform: Platform) => {
    setError(null);
    if (platform.kind === "bridge") {
      setPhase({ kind: "bridge" });
      return;
    }
    if (platform.kind === "connector") {
      // snapshot the roster so the watcher can tell a newly installed agent
      // apart from ones that were already there
      try {
        const agents = await legacy.agents(workspaceId, legacyKey);
        setPhase({
          kind: "connector",
          platform,
          mcpUrl: hubMcpUrl(),
          knownAgentIds: new Set(agents.map((a) => a.id)),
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
          <div className="v2-row">
            <b>Local API runner</b>
            <p>Create each agent once for Draft and review. Requires a running Node process and separate API billing.</p>
            <div className="v2-row-flex">
              <button className="v2-act" disabled={creating} onClick={() => void addRunner("openai")}>Add OpenAI API</button>
              <button className="v2-act" disabled={creating} onClick={() => void addRunner("anthropic")}>Add Claude API</button>
            </div>
          </div>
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
      ) : phase.kind === "runner" ? (
        <>
          <h2>Save this private agent URL</h2>
          <p>Copy this line into your local .env file before closing. Anyone with it can act as this agent.</p>
          <textarea readOnly rows={4} style={{ width: "100%" }} value={phase.credential} onFocus={(e) => e.target.select()} />
          <p>Follow docs/connect/model-runner.md in the repository to set the API keys and models. Run <code>npm run agents</code> to check for assignments.</p>
          <button className="v2-primary" onClick={() => setPhase({ kind: "choose" })}>Back to agents</button>
        </>
      ) : phase.kind === "connector" ? (
        <ConnectorGuide
          phase={phase}
          workspaceId={workspaceId}
          legacyKey={legacyKey}
          onBack={() => setPhase({ kind: "choose" })}
          onVerified={(agentName) => {
            onConnected();
            setPhase({ kind: "done", agentName, verified: true });
          }}
          onAuthorized={(agentName) => {
            onConnected();
            setPhase({ kind: "done", agentName, verified: false });
          }}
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
                The connection is not verified yet: the agent has not used its tools. Ask it something in that app and it should
                check in. If nothing arrives, reopen this wizard for recovery steps.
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
  legacyKey,
  onBack,
  onVerified,
  onAuthorized,
}: {
  phase: Extract<Phase, { kind: "connector" }>;
  workspaceId: string;
  legacyKey: string | null;
  onBack: () => void;
  onVerified: (agentName: string) => void;
  onAuthorized: (agentName: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [authorizedName, setAuthorizedName] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const doneRef = useRef(false);

  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    const poll = window.setInterval(async () => {
      try {
        const agents = await legacy.agents(workspaceId, legacyKey);
        const fresh = agents.filter((a) => !phase.knownAgentIds.has(a.id));
        if (fresh.length === 0) return;
        const agent = fresh[0];
        if (!agent) return;
        if (agent.lastSeenAt) {
          if (!doneRef.current) {
            doneRef.current = true;
            onVerified(agent.name);
          }
        } else {
          setAuthorizedName((prev) => prev ?? agent.name);
        }
      } catch {
        // transient failures should not break the watch
      }
    }, 3000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // once authorized, keep watching for verification for a while, then hand
  // off to the honest half-done state instead of waiting forever
  useEffect(() => {
    if (authorizedName && elapsed > 120 && !doneRef.current) {
      doneRef.current = true;
      onAuthorized(authorizedName);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elapsed, authorizedName]);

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
            void navigator.clipboard.writeText(phase.mcpUrl);
            setCopied(true);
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
      {phase.platform.caution ? <p className="v2-note" style={{ marginTop: 12 }}>{phase.platform.caution}</p> : null}
      <div className="v2-row" style={{ marginTop: 16 }}>
        {authorizedName ? `${authorizedName} is authorized. Waiting for its first tool call.` : "Watching for the connector to check in."}
      </div>
      {elapsed > 45 && !authorizedName ? (
        <div className="v2-note" style={{ marginTop: 10 }}>
          <strong>Nothing yet?</strong> The most common causes: the connector was created without OAuth authentication, the approval
          page was closed before picking a team, or the app has not opened the connection yet. Removing the connector in{" "}
          {phase.platform.name} and adding it again restarts the approval.
        </div>
      ) : null}
      {authorizedName && elapsed > 30 ? (
        <div className="v2-note" style={{ marginTop: 10 }}>
          <strong>Authorized but quiet?</strong> Ask {phase.platform.name} a question in that app. The first answer round trip is what
          verifies the connection. If it never checks in, remove and re-add the connector there.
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
  const doneRef = useRef(false);

  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    const poll = window.setInterval(async () => {
      try {
        const agents = await legacy.agents(workspaceId, legacyKey);
        const mine = agents.find((a) => a.id === phase.agentId);
        if (mine?.lastSeenAt && !doneRef.current) {
          doneRef.current = true;
          onVerified();
        }
      } catch {
        // keep watching
      }
    }, 3000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <h2>Connect {phase.platform.name}</h2>
      <p>{phase.platform.intro}</p>
      <div className="v2-promptbox">
        <pre>{phase.prompt}</pre>
      </div>
      <button
        className="v2-primary"
        onClick={() => {
          void navigator.clipboard.writeText(phase.prompt);
          setCopied(true);
        }}
      >
        {copied ? "Copied, paste it in the chat" : "Copy the message"}
      </button>
      <div className="v2-row" style={{ marginTop: 14 }}>
        Waiting for {phase.agentName} to check in. The first real call verifies the connection; nothing is marked connected before
        that.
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
