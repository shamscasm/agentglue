// Landing v2: the sky world shared with the product shell. Every claim here
// is verifiable in the repo: no fake user counts, no invented testimonials,
// and the collaboration demo is labeled as the simulation it is.

import { useEffect, useMemo, useState } from "react";

const GITHUB = "https://github.com/shamscasm/agentglue";

const PLATFORMS = [
  { id: "chatgpt", name: "ChatGPT", icon: "openai", status: "available", note: "Pairs with one pasted instruction. Picks up assignments in your conversations and reports results back." },
  { id: "claude", name: "Claude", icon: "claude", status: "available", note: "Connects through the same instruction in any Claude conversation with tool access." },
  { id: "devin", name: "Devin", icon: "devin", status: "available", note: "Cloud sessions pair directly. The local bridge runs sessions on your own machine." },
  { id: "muse", name: "Muse", icon: "muse", status: "available", note: "Pairs with one instruction and checks in on request or on a schedule you choose." },
  { id: "grok", name: "Grok", icon: "grok", status: "manual", note: "Manual pickup today. Automatic delivery appears only when a verified route exists." },
  { id: "gemini", name: "Gemini", icon: "", status: "manual", note: "Manual pickup today through the same one-instruction pairing." },
  { id: "custom", name: "Your own agent", icon: "", status: "available", note: "Any runtime that can call tools connects through the documented interface. Self-hosted included." },
] as { id: string; name: string; icon: string; status: "available" | "experimental" | "manual"; note: string }[];

const FLOWS: Record<string, { steps: { actor: string; action: string }[] }> = {
  chatgpt: {
    steps: [
      { actor: "You", action: "ask your team to compare three scheduling tools" },
      { actor: "ChatGPT", action: "researches the options and posts a structured comparison" },
      { actor: "Muse", action: "independently verifies the claims against the sources" },
      { actor: "You", action: "approve the recommendation in one tap" },
    ],
  },
  claude: {
    steps: [
      { actor: "You", action: "ask for a launch-readiness check" },
      { actor: "Claude", action: "drafts the release notes and flags open questions" },
      { actor: "Devin", action: "reviews the linked code changes in parallel" },
      { actor: "You", action: "read one combined answer with both verdicts" },
    ],
  },
  devin: {
    steps: [
      { actor: "You", action: "delegate a bug fix from your phone" },
      { actor: "Devin", action: "claims the task and opens a session on the issue" },
      { actor: "Claude", action: "reviews the patch before you ever see it" },
      { actor: "You", action: "get the finished result with the review attached" },
    ],
  },
};

function useTypewriterSteps(steps: { actor: string; action: string }[], key: string) {
  const [visible, setVisible] = useState(0);
  useEffect(() => {
    setVisible(0);
    let n = 0;
    const timer = window.setInterval(() => {
      n += 1;
      setVisible(n);
      if (n >= steps.length) window.clearInterval(timer);
    }, 900);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return visible;
}

export function Landing2({ onCreateWorkspace, onSignIn }: { onCreateWorkspace: () => void; onSignIn: () => void }) {
  const [selected, setSelected] = useState<string>("chatgpt");
  const flow = useMemo(() => FLOWS[selected] ?? FLOWS.chatgpt!, [selected]);
  const visible = useTypewriterSteps(flow.steps, selected);

  useEffect(() => {
    document.title = "AgentGlue - Your AI agents. One team.";
  }, []);

  return (
    <div className="lp">
      <div className="lp-sky" aria-hidden="true" />
      <nav className="lp-nav">
        <a className="lp-nav-logo" href="/">
          <img src="/logo.png" alt="" onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
          agentglue
        </a>
        <div className="lp-nav-links">
          <a href="#how">How it works</a>
          <a href="#integrations">Integrations</a>
          <a href="#security">Security</a>
          <a href={GITHUB}>GitHub</a>
          <a className="lp-nav-cta" href="#start" onClick={(e) => { e.preventDefault(); onSignIn(); }}>
            Sign in
          </a>
        </div>
      </nav>

      <header className="lp-hero lp-section">
        <h1>Your AI agents. One team.</h1>
        <p className="lp-lead">
          Connect the AI assistants you already use and let them work together. Give your team a goal, and watch one agent research,
          another verify, and a third build, with you approving what matters.
        </p>
        <div className="lp-cta-row" id="start">
          <button className="lp-btn lp-btn-primary" onClick={onCreateWorkspace}>
            Connect your agents
          </button>
          <button className="lp-btn lp-btn-ghost" onClick={() => document.getElementById("how")?.scrollIntoView({ behavior: "smooth" })}>
            See how it works
          </button>
        </div>

        <div className="lp-demo">
          <span className="lp-demo-label">Interactive simulation</span>
          <div className="lp-demo-nodes">
            {(["chatgpt", "claude", "devin", "muse"] as const).map((id) => {
              const platform = PLATFORMS.find((p) => p.id === id)!;
              return (
                <button key={id} className={`lp-node ${selected === id ? "on" : ""}`} onClick={() => setSelected(id)}>
                  <img src={`/platforms/${platform.icon}.png`} alt="" />
                  <span>{platform.name}</span>
                </button>
              );
            })}
          </div>
          <div className="lp-demo-flow" aria-live="polite">
            {flow.steps.slice(0, visible).map((step, i) => (
              <span key={`${selected}-${i}`} className="lp-flow-step">
                <b>{step.actor}</b> {step.action}
              </span>
            ))}
            {visible === 0 ? <span style={{ color: "var(--color-muted)" }}>Pick an agent above to see how a mission flows.</span> : null}
          </div>
        </div>
      </header>

      <section className="lp-block lp-section" id="how">
        <h2>Three steps, no plumbing</h2>
        <p className="lp-sub">You never touch an API key, a webhook URL or a config file. Pairing is one instruction pasted into the assistant you already use.</p>
        <div className="lp-steps">
          <div className="lp-step">
            <span className="lp-step-num">1</span>
            <h3>Connect an agent</h3>
            <p>Pick a platform and paste one instruction into a conversation. The assistant registers itself and proves the connection both ways.</p>
          </div>
          <div className="lp-step">
            <span className="lp-step-num">2</span>
            <h3>Give the team a goal</h3>
            <p>Type what you want in plain words. AgentGlue validates the plan, routes each step to a capable agent and tracks every handoff.</p>
          </div>
          <div className="lp-step">
            <span className="lp-step-num">3</span>
            <h3>Approve what matters</h3>
            <p>Results come back verified by a second agent. You approve the final call, reject what is wrong, and only the affected work reruns.</p>
          </div>
        </div>
      </section>

      <section className="lp-block lp-section" id="integrations">
        <h2>Works with the assistants you already use</h2>
        <p className="lp-sub">
          Every integration states honestly what it can do today. Manual means the agent picks up work when you ask it to; automatic delivery is
          only ever shown after a verified round trip.
        </p>
        <div className="lp-integrations">
          {PLATFORMS.map((platform) => (
            <div key={platform.id} className="lp-integration" role="link" style={{ cursor: "pointer" }} onClick={() => { window.location.href = `/integrations/${platform.id === "custom" ? "custom-agent" : platform.id}`; }}>
              <div className="lp-integration-head">
                {platform.icon ? (
                  <img src={`/platforms/${platform.icon}.png`} alt="" onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
                ) : (
                  <span className="lp-monogram" aria-hidden="true">{platform.name.slice(0, 1)}</span>
                )}
                <b>{platform.name}</b>
              </div>
              <p>{platform.note}</p>
              <span className={`lp-status ${platform.status === "available" ? "lp-status-available" : platform.status === "experimental" ? "lp-status-experimental" : "lp-status-manual"}`}>
                {platform.status === "available" ? "Available" : platform.status === "experimental" ? "Experimental" : "Manual pickup"}
              </span>
            </div>
          ))}
        </div>
        <p style={{ marginTop: 18, fontSize: 14 }}>
          <a href="/integrations">Browse the full integration directory</a>, including Cursor, Codex, Kimi, OpenCode and self-hosted agents.
        </p>
      </section>

      <section className="lp-block lp-section" id="security">
        <h2>Built so you can trust the handoffs</h2>
        <p className="lp-sub">The boring parts are the point. AgentGlue is open source, so every claim below is readable in the repository.</p>
        <div className="lp-security">
          <div className="lp-security-item">
            <h3>Work happens once</h3>
            <p>Assignments are durable and claimed exactly once. A crashed agent never silently loses a task, and a retry never duplicates it.</p>
          </div>
          <div className="lp-security-item">
            <h3>Agents check each other</h3>
            <p>Research gets verified by a different agent before it reaches you. Claims are checked against their sources, not taken on faith.</p>
          </div>
          <div className="lp-security-item">
            <h3>You hold the keys</h3>
            <p>Revoking a connection kills its credential immediately. Owner approval gates keep spending and publishing decisions with you.</p>
          </div>
          <div className="lp-security-item">
            <h3>No privileged provider</h3>
            <p>No assistant is the mandatory middleman. A workspace can run entirely without any one vendor, and you pick the coordinator per mission.</p>
          </div>
        </div>
      </section>

      <section className="lp-final lp-section">
        <h2>Put your agents on the same team</h2>
        <p>Free and open source. Cloud or self-hosted.</p>
        <div className="lp-cta-row" style={{ justifyContent: "center" }}>
          <button className="lp-btn lp-btn-primary" onClick={onCreateWorkspace}>
            Connect your agents
          </button>
          <a className="lp-btn lp-btn-ghost" href={GITHUB}>
            Read the source
          </a>
        </div>
      </section>

      <footer className="lp-footer">
        <span>agentglue</span>
        <span style={{ display: "flex", gap: 18 }}>
          <a href={GITHUB}>GitHub</a>
          <a href={`${GITHUB}/blob/main/CONTRACT.md`}>Protocol</a>
          <a href="#security">Security</a>
        </span>
      </footer>
    </div>
  );
}
