import { useEffect, useState } from "react";
import { legacy, v2 } from "./api.js";
import { platformIcon, type WorkspaceData } from "./Shell.js";
import { timeAgo } from "./Overview.js";
import { buildConnectorInstruction } from "@agentglue/protocol";

// Agents lists every connected assistant with its honest reachability state.
// Evidence labels come from the connections ledger: what the hub has actually
// observed, never a claim about what a provider supports.

export function Agents({
  workspaceId,
  data,
  legacyKey,
  cloud,
  onConnect,
  onChanged,
}: {
  workspaceId: string;
  data: WorkspaceData;
  legacyKey: string | null;
  cloud: boolean;
  onConnect: (platform?: string) => void;
  onChanged: () => void;
}) {
  return (
    <div className="v2-paper" style={{ marginTop: 24 }}>
      <h2>Your agents</h2>
      <p>Select an agent to see when it can receive work.</p>
      {data.agents.length === 0 ? <p>No agents yet.</p> : null}
      {data.agents.map((agent) => (
        <AgentRow key={agent.id} workspaceId={workspaceId} agent={agent} data={data} legacyKey={legacyKey} cloud={cloud} />
      ))}
      <div style={{ marginTop: 16 }}>
        <button className="v2-primary" onClick={() => onConnect()}>
          Connect agent
        </button>
      </div>
      {cloud ? <DeviceList workspaceId={workspaceId} onChanged={onChanged} /> : null}
      <RecentActivity data={data} />
    </div>
  );
}

function DeviceList({ workspaceId, onChanged }: { workspaceId: string; onChanged: () => void }) {
  const [devices, setDevices] = useState<{ id: string; hostname: string; pairedAt: string; revokedAt: string | null }[]>([]);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try {
      const res = await v2.devices(workspaceId);
      setDevices(res.devices);
    } catch {
      setDevices([]);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);
  if (devices.length === 0) return null;
  return (
    <div style={{ marginTop: 20 }}>
      <h3>Paired devices</h3>
      <p style={{ marginTop: -6 }}>Machines running the local bridge. Revoking cuts the device off immediately and cannot be undone; pair again to reconnect.</p>
      {devices.map((device) => (
        <div key={device.id} className="v2-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 14 }}>
            <b style={{ fontWeight: 560 }}>{device.hostname}</b>{" "}
            <small>{device.revokedAt ? `revoked ${timeAgo(device.revokedAt)}` : `paired ${timeAgo(device.pairedAt)}`}</small>
          </span>
          {device.revokedAt ? (
            <small style={{ opacity: 0.6 }}>Revoked</small>
          ) : (
            <button
              className="v2-act"
              style={{ padding: "4px 10px", fontSize: "0.82rem" }}
              disabled={busy}
              onClick={() => {
                setBusy(true);
                v2
                  .revokeDevice(workspaceId, device.id)
                  .then(() => load())
                  .then(onChanged)
                  .finally(() => setBusy(false));
              }}
            >
              Revoke
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function AgentRow({
  workspaceId,
  agent,
  data,
  legacyKey,
  cloud,
}: {
  workspaceId: string;
  agent: { id: string; name: string; platform: string; status: string };
  data: WorkspaceData;
  legacyKey: string | null;
  cloud: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [recoveryPrompt, setRecoveryPrompt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const conn = data.connections.find((c) => c.agentId === agent.id);
  const icon = platformIcon(agent.platform);
  const stateLabel = conn?.evidence?.label ?? "Waiting for first contact";

  const testWake = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/agents/${agent.id}/test-wake`, {
        method: "POST",
        credentials: "include",
        headers: legacyKey ? { authorization: `Bearer ${legacyKey}` } : {},
      });
      const body = (await res.json()) as { ok?: boolean; detail?: string; error?: { message: string } };
      setTestResult(res.ok && body.ok ? `Reachable: ${body.detail ?? "wake accepted"}` : body.error?.message ?? body.detail ?? "Not reachable right now");
    } catch {
      setTestResult("Test failed to run");
    } finally {
      setTesting(false);
    }
  };

  // Rotating gives the agent fresh credentials and the owner a fresh paste
  // to retry with. The old credential dies immediately, so a stalled or
  // leaked install can never be reused by whoever or whatever interrupted it.
  const rotateForRecovery = async () => {
    setRotating(true);
    setRecoveryPrompt(null);
    try {
      const rotated = await legacy.rotateAgentToken(workspaceId, agent.id, legacyKey);
      setRecoveryPrompt(buildConnectorInstruction({ mcpUrl: `${window.location.origin}/mcp/${rotated.token}` }));
    } catch {
      setTestResult("Rotation failed. Try again in a moment.");
    } finally {
      setRotating(false);
    }
  };

  const conversational = ["muse", "devin", "manus", "other", "kimi"].includes(agent.platform);
  const unverified = agent.status === "active" && conn?.evidence?.verification !== "verified";

  return (
    <div className="v2-card">
      <button className="v2-row-flex v2-spread" style={{ width: "100%", background: "none", border: 0, padding: 0, cursor: "pointer", font: "inherit", color: "inherit", textAlign: "left" }} onClick={() => setOpen(!open)}>
        <span className="v2-row-flex" style={{ gap: 12 }}>
          <span className="v2-ico">{icon ? <img src={icon} alt="" /> : agent.name[0]}</span>
          <span>
            <h3 style={{ margin: 0 }}>{agent.name}</h3>
            <small>
              {agent.platform} · {stateLabel}
            </small>
          </span>
        </span>
        {agent.status !== "active" ? (
          <span className="v2-badge grey">{agent.status}</span>
        ) : conn?.evidence?.verification === "verified" ? (
          <span className="v2-badge green">Verified</span>
        ) : (
          <span className="v2-badge amber">Unverified</span>
        )}
      </button>
      {open ? (
        <div style={{ marginTop: 14 }}>
          {conn?.evidence ? (
            <div className="v2-row">
              <b style={{ fontWeight: 560 }}>Reachability</b>
              <small>
                {conn.evidence.detail}
                {conn.evidence.freshness ? ` · observed ${timeAgo(conn.evidence.freshness)}` : ""}
              </small>
            </div>
          ) : null}
          <div className="v2-row">
            <b style={{ fontWeight: 560 }}>Delivery</b>
            <small>
              {conn?.evidence?.reachability === "automatic"
                ? "The hub can reach this agent without waiting for it to ask."
                : conn?.evidence?.reachability === "manual"
                  ? "This agent picks up work when it checks in. Work waits safely in its inbox until then."
                  : "No delivery evidence yet. Work waits safely in the inbox either way."}
            </small>
          </div>
          {unverified ? (
            <div className="v2-note" style={{ marginTop: 12 }}>
              <b style={{ fontWeight: 560 }}>Not verified yet</b>
              <small style={{ display: "block", marginTop: 4 }}>
                Credentials exist but this agent has never used them.{" "}
                {conversational
                  ? "If the paste never landed or the chat was closed, rotate the credentials and paste again in a fresh conversation."
                  : "If the connector install stalled, remove it in that app and add it again: the approval page reopens and the existing agent can be reconnected instead of duplicated."}
              </small>
              {conversational ? (
                <div style={{ marginTop: 8 }}>
                  <button className="v2-act" onClick={() => void rotateForRecovery()} disabled={rotating}>
                    {rotating ? "Rotating..." : recoveryPrompt ? "Rotate again" : "Rotate credentials for a fresh paste"}
                  </button>
                  {recoveryPrompt ? (
                    <div style={{ marginTop: 8 }}>
                      <div className="v2-promptbox">
                        <pre>{recoveryPrompt}</pre>
                      </div>
                      <button
                        className="v2-act"
                        onClick={() => {
                          void navigator.clipboard.writeText(recoveryPrompt);
                          setCopied(true);
                        }}
                      >
                        {copied ? "Copied" : "Copy the fresh paste"}
                      </button>
                      <small style={{ display: "block", marginTop: 6 }}>The previous credential stopped working the moment this one was created.</small>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="v2-row-flex" style={{ marginTop: 12 }}>
            <button className="v2-act" onClick={() => void testWake()} disabled={testing}>
              {testing ? "Testing..." : "Test reachability"}
            </button>
          </div>
          {testResult ? <small style={{ display: "block", marginTop: 8 }}>{testResult}</small> : null}
        </div>
      ) : null}
    </div>
  );
}

function RecentActivity({ data }: { data: WorkspaceData }) {
  const recent = data.activity.slice(0, 8);
  if (!recent.length) return null;
  return (
    <div style={{ marginTop: 24 }}>
      <h3>Recent activity</h3>
      {recent.map((entry) => (
        <div key={entry.id} className="v2-row">
          <b style={{ fontWeight: 560 }}>{entry.summary}</b>
          <small>{timeAgo(entry.createdAt)}</small>
        </div>
      ))}
    </div>
  );
}
