import { useEffect, useState } from "react";
import { legacy, v2, type DeliveryMode, type LifecycleResult } from "./api.js";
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
      {(() => {
        // removed agents leave the roster: removal and deletion both promise
        // the agent departs the workspace, and keeping a tombstone row here
        // made deletion look like it did nothing. attribution lives on the
        // historical work itself, not in the management list.
        const visible = data.agents.filter((a) => (a.detail?.lifecycle ?? (a.status === "active" ? "active" : "paused")) !== "removed");
        const hidden = data.agents.length - visible.length;
        return (
          <>
            {visible.length === 0 ? <p>No agents yet.</p> : null}
            {visible.map((agent) => (
              <AgentRow key={agent.id} workspaceId={workspaceId} agent={agent} data={data} legacyKey={legacyKey} cloud={cloud} onChanged={onChanged} />
            ))}
            {hidden > 0 ? (
              <small style={{ display: "block", marginTop: 8, opacity: 0.6 }}>
                {hidden} former agent{hidden === 1 ? "" : "s"} hidden; completed work keeps its attribution.
              </small>
            ) : null}
          </>
        );
      })()}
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

const MODE_PRESENTATION: Record<DeliveryMode, { label: string; className: string; meaning: string }> = {
  live: { label: "Live", className: "green", meaning: "Immediate activation verified: a pushed challenge was echoed back through a live socket." },
  push: { label: "Push", className: "green", meaning: "Provider-triggered activation verified by a challenge echoed through the delivery route." },
  scheduled: { label: "Scheduled", className: "blue", meaning: "Periodic background execution verified." },
  on_request: { label: "On request", className: "grey", meaning: "This agent picks up work when it checks in. Work waits safely in its inbox until then." },
  offline: { label: "Offline", className: "grey", meaning: "Credentials are revoked. Nothing can reach this agent until it is reconnected." },
  needs_attention: { label: "Needs attention", className: "amber", meaning: "No verified round trip yet. Work waits safely in the inbox, but automatic delivery is unproven." },
};

function AgentRow({
  workspaceId,
  agent,
  data,
  legacyKey,
  cloud,
  onChanged,
}: {
  workspaceId: string;
  agent: import("./api.js").AgentSummary;
  data: WorkspaceData;
  legacyKey: string | null;
  cloud: boolean;
  onChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [recoveryPrompt, setRecoveryPrompt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [managing, setManaging] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(agent.name);
  const [editDescription, setEditDescription] = useState(agent.description ?? "");
  const [editRole, setEditRole] = useState(agent.role ?? "member");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deletePreview, setDeletePreview] = useState<LifecycleResult["affectedData"] | null>(null);
  const [deliveryTest, setDeliveryTest] = useState<import("./api.js").DeliveryTestResult | null>(null);
  const [deliveryTesting, setDeliveryTesting] = useState(false);
  const conn = data.connections.find((c) => c.agentId === agent.id);
  const icon = platformIcon(agent.platform);
  const detail = agent.detail;
  const lifecycle = detail?.lifecycle ?? (agent.status === "active" ? "active" : "paused");
  const inactive = lifecycle === "disconnected" || lifecycle === "removed";

  const deliveryMode: DeliveryMode = detail?.delivery.mode ?? (conn?.evidence?.verification === "verified" ? "on_request" : "needs_attention");
  const presentation = MODE_PRESENTATION[deliveryMode];

  const runLifecycle = async (action: "pause" | "resume" | "disconnect" | "remove") => {
    setManaging(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await legacy.agentLifecycle(workspaceId, agent.id, action, legacyKey);
      if (result.ok) {
        setRecoveryPrompt(null);
        setCopied(false);
        setActionNotice(result.effects.join(". ") || `${action} complete`);
        onChanged?.();
      } else {
        setActionError(result.error ?? `${action} failed`);
      }
    } catch {
      setActionError(`${action} failed. Try again in a moment.`);
    } finally {
      setManaging(false);
    }
  };

  const saveEdits = async () => {
    setManaging(true);
    setActionError(null);
    try {
      await legacy.updateAgent(workspaceId, agent.id, { name: editName.trim() || agent.name, description: editDescription, role: editRole }, legacyKey);
      setEditing(false);
      setActionNotice("Saved.");
      onChanged?.();
    } catch {
      setActionError("Saving failed. Try again in a moment.");
    } finally {
      setManaging(false);
    }
  };

  const startDelete = () => {
    // the first click only reveals what deletion would affect; nothing is
    // sent to the server until the explicit confirm. the list mirrors the
    // server's own 409 preview exactly.
    setConfirmingDelete(true);
    setDeletePreview({
      destroyed: ["the agent's name, description and skills", "its credentials, connections and delivery routes", "its place in the workspace roster"],
      preserved: ["historical messages and completed work, attributed to a former agent", "workspace activity history"],
    });
  };

  const confirmDelete = async () => {
    setManaging(true);
    setActionError(null);
    try {
      const result = await legacy.deleteAgent(workspaceId, agent.id, legacyKey);
      if (result.ok) {
        setActionNotice(result.effects.join(". "));
        setConfirmingDelete(false);
        onChanged?.();
      } else {
        setActionError(result.error ?? "deletion failed");
      }
    } catch (err) {
      setActionError("Could not delete this agent. " + (err instanceof Error ? err.message : "Check your connection and retry."));
    } finally {
      setManaging(false);
    }
  };

  const runDeliveryTest = async () => {
    setDeliveryTesting(true);
    setDeliveryTest(null);
    setActionError(null);
    try {
      const started = await legacy.testDelivery(workspaceId, agent.id, legacyKey);
      setDeliveryTest(started);
      if (started.state === "pushed") {
        // poll until the challenge resolves or expires. the echo only
        // arrives if the transport genuinely delivered it unattended.
        const deadline = Date.now() + 190_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          const status = await legacy.deliveryTestStatus(workspaceId, agent.id, started.id, legacyKey);
          setDeliveryTest(status);
          if (status.state !== "pushed" && status.state !== "created") break;
        }
      }
    } catch {
      setActionError("the delivery test failed to start");
    } finally {
      setDeliveryTesting(false);
    }
  };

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
  const reconnect = async () => {
    setManaging(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await legacy.reconnectAgent(workspaceId, agent.id, legacyKey);
      if (result.ok && result.token) {
        setCopied(false);
        if (conversational) setRecoveryPrompt(buildConnectorInstruction({ mcpUrl: `${window.location.origin}/mcp/${result.token}` }));
        setActionNotice(conversational ? "Copy the new private message and paste it into the assistant." : "Ready for approval. In the provider, authorize AgentGlue again and choose this existing agent on this team.");
        onChanged?.();
      } else {
        setActionError(result.error ?? "reconnect failed");
      }
    } catch {
      setActionError("reconnect failed before the hub responded");
    } finally {
      setManaging(false);
    }
  };

  const rotateForRecovery = async () => {
    setRotating(true);
    setCopied(false);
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

  const conversational = ["devin", "manus", "other", "kimi"].includes(agent.platform);
  const unverified = lifecycle === "active" && conn?.evidence?.verification !== "verified";

  return (
    <div className="v2-card" data-agent-id={agent.id}>
      <button className="v2-row-flex v2-spread" style={{ width: "100%", background: "none", border: 0, padding: 0, cursor: "pointer", font: "inherit", color: "inherit", textAlign: "left" }} onClick={() => setOpen(!open)}>
        <span className="v2-row-flex" style={{ gap: 12 }}>
          <span className="v2-ico">{icon ? <img src={icon} alt="" /> : agent.name[0]}</span>
          <span>
            <h3 style={{ margin: 0 }}>{agent.name}</h3>
            <small>
              {agent.platform}
              {detail?.workspace.name ? ` · ${detail.workspace.name}` : ""}
              {detail?.connection.method ? ` · ${detail.connection.method === "oauth" ? "connector" : detail.connection.method}` : ""}
            </small>
          </span>
        </span>
        <span className={`v2-badge ${presentation.className}`}>{inactive ? lifecycle : presentation.label}</span>
      </button>
      {open ? (
        <div style={{ marginTop: 14 }}>
          <div className="v2-row">
            <b style={{ fontWeight: 560 }}>Delivery: {inactive ? "none" : presentation.label}</b>
            <small>{inactive ? "This agent is inactive. Reconnect it to restore delivery." : presentation.meaning}</small>
            {detail?.delivery.evidence?.map((line) => (
              <small key={line} style={{ display: "block", opacity: 0.75 }}>
                {line}
              </small>
            ))}
            {detail?.connection.verifiedAt ? <small style={{ display: "block" }}>last verified {timeAgo(detail.connection.verifiedAt)}</small> : null}
            {detail?.connection.lastToolAt ? <small style={{ display: "block" }}>last contact {timeAgo(detail.connection.lastToolAt)}</small> : null}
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
                      <p>Private access key hidden. Only paste this message into your trusted assistant.</p>
                      <button
                        className="v2-act"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(recoveryPrompt);
                            setCopied(true);
                            setActionError(null);
                          } catch {
                            setCopied(false);
                            setActionError("Allow clipboard access in this browser and try copying again.");
                          }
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

          {deliveryTest ? (
            <div className="v2-row" style={{ marginTop: 12 }}>
              <b style={{ fontWeight: 560 }}>Automatic delivery test</b>
              {deliveryTest.state === "acknowledged" ? (
                <small>
                  Passed: the agent echoed the challenge unattended
                  {deliveryTest.stages.totalMs != null ? ` in ${(deliveryTest.stages.totalMs / 1000).toFixed(1)}s` : ""}. Automatic delivery is now verified for this connection.
                </small>
              ) : deliveryTest.state === "pushed" || deliveryTest.state === "created" ? (
                <small>Challenge pushed. Waiting for the agent to echo it, which only happens if the delivery genuinely arrives unattended...</small>
              ) : deliveryTest.state === "no_route" ? (
                <small>No automatic route is live for this agent right now. {deliveryTest.upgrade ?? ""}</small>
              ) : (
                <small>Test {deliveryTest.state}: no unattended echo arrived. This agent currently picks up work when it checks in.</small>
              )}
            </div>
          ) : null}

          <div className="v2-row" style={{ marginTop: 12 }}>
            <b style={{ fontWeight: 560 }}>Manage</b>
            {editing ? (
              <div style={{ marginTop: 8 }}>
                <label style={{ display: "block", fontSize: "0.85rem" }}>
                  Name
                  <input value={editName} onChange={(event) => setEditName(event.target.value)} style={{ display: "block", width: "100%", marginTop: 4 }} />
                </label>
                <label style={{ display: "block", fontSize: "0.85rem", marginTop: 8 }}>
                  Description
                  <input value={editDescription} onChange={(event) => setEditDescription(event.target.value)} style={{ display: "block", width: "100%", marginTop: 4 }} placeholder="what this assistant is good at" />
                </label>
                <label style={{ display: "block", fontSize: "0.85rem", marginTop: 8 }}>
                  Role
                  <select value={editRole} onChange={(event) => setEditRole(event.target.value)} style={{ display: "block", marginTop: 4 }}>
                    <option value="member">member</option>
                    <option value="lead">lead</option>
                  </select>
                </label>
                <div className="v2-row-flex" style={{ marginTop: 8 }}>
                  <button className="v2-act" onClick={() => void saveEdits()} disabled={managing}>
                    Save
                  </button>
                  <button className="v2-act" onClick={() => setEditing(false)} disabled={managing}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
            <div className="v2-row-flex" style={{ marginTop: 8, flexWrap: "wrap", gap: 8 }}>
              {!editing && !inactive ? (
                <button className="v2-act" onClick={() => setEditing(true)} disabled={managing}>
                  Edit identity
                </button>
              ) : null}
              {!inactive ? (
                <button className="v2-act" onClick={() => void testWake()} disabled={testing || managing}>
                  {testing ? "Testing..." : "Test reachability"}
                </button>
              ) : null}
              {!inactive ? (
                <button className="v2-act" onClick={() => void runDeliveryTest()} disabled={deliveryTesting || managing}>
                  {deliveryTesting ? "Testing delivery..." : "Test automatic delivery"}
                </button>
              ) : null}
              {!inactive ? (
                <button className="v2-act" onClick={() => void runLifecycle(lifecycle === "paused" ? "resume" : "pause")} disabled={managing}>
                  {lifecycle === "paused" ? "Resume" : "Pause"}
                </button>
              ) : null}
              {!inactive ? (
                <button className="v2-act" onClick={() => { if (window.confirm(`Disconnect ${agent.name}? Every credential, subscription and delivery route dies immediately. The identity stays for reconnection.`)) void runLifecycle("disconnect"); }} disabled={managing}>
                  Disconnect
                </button>
              ) : null}
              {lifecycle === "disconnected" ? (
                <button className="v2-act" onClick={() => void reconnect()} disabled={managing}>
                  Reconnect with fresh credentials
                </button>
              ) : null}
              {!inactive ? (
                <button className="v2-act" onClick={() => { if (window.confirm(`Remove ${agent.name} from this workspace? Unfinished tasks return to the open pool. Historical work keeps its attribution.`)) void runLifecycle("remove"); }} disabled={managing}>
                  Remove
                </button>
              ) : null}
              {!confirmingDelete ? (
                <button className="v2-act" onClick={() => void startDelete()} disabled={managing}>
                  Delete permanently
                </button>
              ) : null}
            </div>
            {confirmingDelete ? (
              <div className="v2-note" style={{ marginTop: 10 }}>
                <b style={{ fontWeight: 560 }}>Permanent deletion</b>
                {deletePreview ? (
                  <>
                    <small style={{ display: "block", marginTop: 4 }}>Destroyed: {deletePreview.destroyed.join("; ")}.</small>
                    <small style={{ display: "block", marginTop: 2 }}>Preserved: {deletePreview.preserved.join("; ")}.</small>
                  </>
                ) : null}
                <div className="v2-row-flex" style={{ marginTop: 8 }}>
                  <button className="v2-act" onClick={() => void confirmDelete()} disabled={managing}>
                    {managing ? "Deleting..." : "Confirm permanent deletion"}
                  </button>
                  <button className="v2-act" onClick={() => setConfirmingDelete(false)} disabled={managing}>
                    Keep the agent
                  </button>
                </div>
              </div>
            ) : null}
            {actionNotice ? <small style={{ display: "block", marginTop: 8 }}>{actionNotice}</small> : null}
            {actionError ? <small style={{ display: "block", marginTop: 8, color: "var(--bad, #b34747)" }}>{actionError}</small> : null}
            {testResult ? <small style={{ display: "block", marginTop: 8 }}>{testResult}</small> : null}
          </div>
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
