import { useMemo, useState, type FormEvent } from "react";
import type { AgentRole, CreateAgentResult, WakeConfig, WakeKind } from "@agentglue/shared";
import { api, ApiError, type DashboardSession } from "../api.js";
import { platformGuide, PLATFORM_GUIDES, wakeSpec, WAKE_SPECS } from "../platforms.js";
import { parseSkills } from "../format.js";
import { CopyButton, InlineError, Panel } from "./ui.js";

const ROLE_OPTIONS: { value: AgentRole; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "lead", label: "Lead" },
];

function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function ConnectScreen({ session, onCreated }: { session: DashboardSession; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState("devin");
  const [role, setRole] = useState<AgentRole>("member");
  const [description, setDescription] = useState("");
  const [skills, setSkills] = useState("");
  const [wakeKind, setWakeKind] = useState<WakeKind>("devin");
  const [wakeValues, setWakeValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreateAgentResult | null>(null);

  const guide = useMemo(() => platformGuide(platform), [platform]);
  const spec = useMemo(() => wakeSpec(wakeKind), [wakeKind]);

  function choosePlatform(next: string) {
    setPlatform(next);
    const nextGuide = platformGuide(next);
    setWakeKind(nextGuide.wakeKind);
    setWakeValues({});
  }

  function setWakeValue(key: string, value: string) {
    setWakeValues((current) => ({ ...current, [key]: value }));
  }

  function requiredValue(key: string): string {
    const value = wakeValues[key]?.trim() ?? "";
    if (!value) throw new Error(`${key} is required for this wake method`);
    return value;
  }

  function buildWakeConfig(): WakeConfig {
    switch (wakeKind) {
      case "devin": {
        const config: WakeConfig = { kind: "devin", apiKey: requiredValue("apiKey"), orgId: requiredValue("orgId") };
        const sessionId = optional(wakeValues.sessionId ?? "");
        if (sessionId) config.sessionId = sessionId;
        return config;
      }
      case "openai_workspace": {
        const config: WakeConfig = { kind: "openai_workspace", accessToken: requiredValue("accessToken"), agentId: requiredValue("agentId") };
        const conversationKey = optional(wakeValues.conversationKey ?? "");
        if (conversationKey) config.conversationKey = conversationKey;
        return config;
      }
      case "mouse":
        return { kind: "mouse", webhookUrl: requiredValue("webhookUrl"), token: requiredValue("token") };
      case "manus": {
        const config: WakeConfig = { kind: "manus", apiKey: requiredValue("apiKey") };
        const taskId = optional(wakeValues.taskId ?? "");
        if (taskId) config.taskId = taskId;
        return config;
      }
      case "claude":
        return { kind: "claude", token: requiredValue("token"), routineId: requiredValue("routineId") };
      case "kimi":
        return { kind: "kimi", apiKey: requiredValue("apiKey"), sessionId: requiredValue("sessionId") };
      case "xai": {
        const config: WakeConfig = { kind: "xai", apiKey: requiredValue("apiKey") };
        const model = optional(wakeValues.model ?? "");
        if (model) config.model = model;
        return config;
      }
      case "webhook": {
        let headers: Record<string, string> | undefined;
        const rawHeaders = optional(wakeValues.headers ?? "");
        if (rawHeaders) {
          try {
            const parsed = JSON.parse(rawHeaders) as Record<string, unknown>;
            headers = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
          } catch {
            throw new Error("extra headers must be a valid JSON object");
          }
        }
        const config: WakeConfig = { kind: "webhook", url: requiredValue("url"), signingSecret: requiredValue("signingSecret") };
        if (headers) config.headers = headers;
        return config;
      }
      case "poll":
        return { kind: "poll" };
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !name.trim()) return;
    setPending(true);
    setError(null);
    try {
      const wake = buildWakeConfig();
      const result = await api.createAgent(session, {
        name: name.trim(),
        platform,
        role,
        description: description.trim(),
        skills: parseSkills(skills),
        wake,
      });
      setCreated(result);
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : err instanceof ApiError ? err.message : "agent creation failed");
    } finally {
      setPending(false);
    }
  }

  function resetForm() {
    setCreated(null);
    setName("");
    setDescription("");
    setSkills("");
    setWakeValues({});
    setError(null);
  }

  function instructionText(step: string): string {
    if (!created) return step;
    const baseMcpUrl = created.mcpUrl.endsWith(`/${created.token}`) ? created.mcpUrl.slice(0, -(created.token.length + 1)) : created.mcpUrl;
    return step.replaceAll("<agent token>", created.token).replaceAll("<base MCP URL>", baseMcpUrl);
  }

  return (
    <div className="connect-layout">
      <Panel
        title={created ? "Agent credentials" : "Add agent"}
        meta={created ? "Copy the token now. It is not shown again." : "Create the bot identity, then wire its platform and wake method."}
        className="connect-form-panel"
      >
        {created ? (
          <div className="agent-created">
            <div className="secret-box wide">
              <span className="secret-label">Agent token</span>
              <code>{created.token}</code>
              <CopyButton value={created.token} label="Copy token" />
            </div>
            <div className="secret-box wide">
              <span className="secret-label">MCP URL</span>
              <code>{created.mcpUrl}</code>
              <CopyButton value={created.mcpUrl} label="Copy MCP URL" />
            </div>
            <div className="instruction-card">
              <h3>{guide.label} connection steps</h3>
              <ol>
                {guide.steps.map((step) => (
                  <li key={step}>{instructionText(step)}</li>
                ))}
              </ol>
            </div>
            <div className="button-row">
              <button className="button secondary" type="button" onClick={resetForm}>
                Connect another
              </button>
            </div>
          </div>
        ) : (
          <form className="agent-form" onSubmit={submit}>
            <div className="form-grid two">
              <div className="field">
                <label htmlFor="agent-name">Name</label>
                <input id="agent-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Atlas" autoComplete="off" />
              </div>
              <div className="field">
                <label htmlFor="platform">Platform</label>
                <select id="platform" value={platform} onChange={(event) => choosePlatform(event.target.value)}>
                  {PLATFORM_GUIDES.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="form-grid two">
              <div className="field">
                <label htmlFor="role">Role</label>
                <select id="role" value={role} onChange={(event) => setRole(event.target.value as AgentRole)}>
                  {ROLE_OPTIONS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="skills">Skills</label>
                <input id="skills" value={skills} onChange={(event) => setSkills(event.target.value)} placeholder="triage, review, release" autoComplete="off" />
              </div>
            </div>
            <div className="field">
              <label htmlFor="description">Description</label>
              <textarea
                id="description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What this bot owns, what it should not do, and when it should ask the human."
                rows={3}
              />
            </div>

            <div className="wake-section">
              <div className="section-heading">
                <h3>Wake method</h3>
                <p>Secrets are stored by the hub for outbound wakes and are never returned to this dashboard.</p>
              </div>
              <div className="field">
                <label htmlFor="wake-kind">Adapter</label>
                <select id="wake-kind" value={wakeKind} onChange={(event) => setWakeKind(event.target.value as WakeKind)}>
                  {WAKE_SPECS.map((item) => (
                    <option key={item.kind} value={item.kind}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <p className="field-help">{spec.description}</p>
              {spec.fields.length ? (
                <div className="form-grid two">
                  {spec.fields.map((field) => (
                    <div className={field.textarea ? "field span-two" : "field"} key={field.key}>
                      <label htmlFor={`wake-${field.key}`}>
                        {field.label}
                        {field.required ? <span className="required">required</span> : null}
                      </label>
                      {field.textarea ? (
                        <textarea
                          id={`wake-${field.key}`}
                          value={wakeValues[field.key] ?? ""}
                          onChange={(event) => setWakeValue(field.key, event.target.value)}
                          placeholder={field.placeholder}
                          rows={3}
                          autoComplete="off"
                        />
                      ) : (
                        <input
                          id={`wake-${field.key}`}
                          type={field.secret ? "password" : "text"}
                          value={wakeValues[field.key] ?? ""}
                          onChange={(event) => setWakeValue(field.key, event.target.value)}
                          placeholder={field.placeholder}
                          autoComplete="off"
                        />
                      )}
                      {field.help ? <p className="field-help">{field.help}</p> : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="poll-note">The hub will not wake this bot. Give the bot a recurring reminder to check its agentglue inbox every 10 minutes.</div>
              )}
            </div>

            <InlineError message={error} />
            <div className="button-row">
              <button className="button primary" type="submit" disabled={!name.trim() || pending}>
                {pending ? "Creating..." : "Create agent"}
              </button>
            </div>
          </form>
        )}
      </Panel>

      <aside className="connect-side">
        <Panel title={`${guide.label} setup`} meta="Copy-paste connection sequence">
          <p className="guide-summary">{guide.summary}</p>
          <ol className="guide-steps">
            {guide.steps.map((step) => (
              <li key={step}>{instructionText(step)}</li>
            ))}
          </ol>
        </Panel>
        <Panel title="Connection model" className="compact-panel">
          <dl className="fact-list">
            <div>
              <dt>MCP token</dt>
              <dd>Authenticates the bot to agentglue.</dd>
            </div>
            <div>
              <dt>Wake config</dt>
              <dd>Lets the hub notify the bot when work is waiting.</dd>
            </div>
            <div>
              <dt>Poll fallback</dt>
              <dd>For bots that cannot be woken, use a recurring 10 minute inbox reminder.</dd>
            </div>
          </dl>
        </Panel>
      </aside>
    </div>
  );
}
