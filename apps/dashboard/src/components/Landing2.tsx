// Landing v2: the sky world shared with the product shell. Every claim here
// is verifiable in the repo: no fake user counts, no invented testimonials,
// and the collaboration demo is labeled as the simulation it is.

import { useEffect, useMemo, useState } from "react";
import { captureAttribution, clearSignInNotice, emitLandingVisit, signInNotice, startGoogleSignIn } from "../v2/signin.js";
import { Constellation } from "./Constellation.js";

const GITHUB = "https://github.com/shamscasm/agentglue";

// The Google "G" in its four brand colors, and the GitHub mark. Both are the
// vendors' own shapes, drawn as inline SVG so no extra asset ships.
function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.58 2.68-3.9 2.68-6.62z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z" />
      <path fill="#FBBC05" d="M3.97 10.72a5.41 5.41 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59C13.46.9 11.42 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z" />
    </svg>
  );
}

export function GitHubMark({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

const PLATFORMS = [
  { id: "chatgpt", name: "ChatGPT", icon: "bot:chatgpt", status: "manual", note: "Install the connector, approve once with your Google sign-in. Picks up assignments in your conversations and reports results back." },
  { id: "claude", name: "Claude", icon: "bot:claude", status: "manual", note: "One click opens Claude's connector setup with everything filled in. Approve once and it is on the team." },
  { id: "devin", name: "Devin", icon: "bot:devin", status: "manual", note: "Connects inside sessions you start. The local bridge executes work on your own machine through runtimes it detects." },
  { id: "muse", name: "Muse", icon: "bot:muse", status: "manual", note: "Muse builds its own connector inside the chat. One prepared message and it checks in on request or on a schedule you choose." },
  { id: "grok", name: "Grok", icon: "bot:grok", status: "manual", note: "Add the connector in Grok's connector settings and approve once. Manual pickup until a verified automatic route exists." },
  { id: "gemini", name: "Gemini", icon: "", status: "manual", note: "Manual pickup today through the prepared message." },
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

export function Landing2({ onLegacyAccess }: { onLegacyAccess: () => void }) {
  const [selected, setSelected] = useState<string>("chatgpt");
  const flow = useMemo(() => FLOWS[selected] ?? FLOWS.chatgpt!, [selected]);
  const visible = useTypewriterSteps(flow.steps, selected);
  const [notice, setNotice] = useState<{ kind: string; message: string } | null>(null);

  useEffect(() => {
    document.title = "AgentGlue - Connect your AI bots in one go";
    captureAttribution();
    emitLandingVisit();
    const n = signInNotice();
    if (n) {
      setNotice(n);
      clearSignInNotice();
    }
  }, []);

  return (
    <div className="lp">
      <div className="lp-sky" aria-hidden="true" />
      <nav className="lp-nav">
        <a className="lp-nav-logo" href="/">
          <img src="/logo-mark.png" alt="AgentGlue logo" />
          agentglue
        </a>
        <div className="lp-nav-links">
          <a href="#how">How it works</a>
          <a href="#integrations">Integrations</a>
          <a href="#security">Security</a>
          <a href={GITHUB} className="lp-nav-github">
            <GitHubMark size={15} />
            GitHub
          </a>
          <button className="lp-nav-cta" onClick={() => startGoogleSignIn()}>
            Sign in
          </button>
        </div>
      </nav>

      {notice ? (
        <div className="lp-notice" role="alert">
          <span>{notice.message}</span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss">×</button>
        </div>
      ) : null}

      <header className="lp-hero lp-section">
        <div className="lp-hero-main">
          <div className="lp-hero-copy">
            <h1>Connect your AI bots in one go.</h1>
            <p className="lp-lead">
              AgentGlue teams the assistants you already use. Connect them in a few clicks, give the team a goal, and approve what matters
              while your agents research, verify and build together.
            </p>
            <div className="lp-cta-row" id="start">
              <button className="lp-btn lp-btn-google" onClick={() => startGoogleSignIn()}>
                <GoogleMark />
                Continue with Google
              </button>
              <button className="lp-btn lp-btn-ghost" onClick={() => document.getElementById("how")?.scrollIntoView({ behavior: "smooth" })}>
                See how it works
              </button>
            </div>
            <p className="lp-cta-note">Your workspace is created for you on first sign-in. Free and open source.</p>
          </div>
          <Constellation />
        </div>

        <div className="lp-workswith" aria-label="Compatible platforms">
          <span className="lp-workswith-label">Works with agents from</span>
          <span className="lp-workswith-logos">
            <img src="/platforms/openai.png" alt="OpenAI" title="OpenAI" />
            <img src="/platforms/muse.png" alt="Meta" title="Meta" />
            <img src="/platforms/grok.png" alt="xAI" title="xAI" />
            <img src="/platforms/claude.png" alt="Anthropic" title="Anthropic" />
            <img src="/platforms/devin.png" alt="Cognition" title="Cognition" />
            <img src="/platforms/kimi.png" alt="Moonshot AI" title="Moonshot AI" />
            <img src="/platforms/manus.png" alt="Manus" title="Manus" />
          </span>
        </div>

        <div className="lp-demo">
          <span className="lp-demo-label">Interactive simulation</span>
          <div className="lp-demo-nodes">
            {(["chatgpt", "claude", "devin", "muse"] as const).map((id) => {
              const platform = PLATFORMS.find((p) => p.id === id)!;
              return (
                <button key={id} className={`lp-node ${selected === id ? "on" : ""}`} onClick={() => setSelected(id)}>
                  <img src={platform.icon.startsWith("bot:") ? `/bots/${platform.icon.slice(4)}.png` : `/platforms/${platform.icon}.png`} alt="" />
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
        <p className="lp-sub">You never touch an API key, a webhook URL or a config file. Each assistant connects the way its platform actually supports, and AgentGlue shows you the real steps.</p>
        <div className="lp-steps">
          <div className="lp-step">
            <span className="lp-step-num">1</span>
            <h3>Connect an agent</h3>
            <p>Pick a platform. ChatGPT, Claude and Grok install as connectors with one approval; conversational assistants like Muse get one prepared message. Nothing counts as connected until the agent proves it with a real round trip.</p>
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
                  <img src={platform.icon.startsWith("bot:") ? `/bots/${platform.icon.slice(4)}.png` : `/platforms/${platform.icon}.png`} alt="" onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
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

      <section className="lp-block lp-section" id="run">
        <h2>Hosted for you, or yours to keep</h2>
        <p className="lp-sub">Use the hosted hub with a Google sign-in, or put the whole thing on your own free Cloudflare account. Same code either way.</p>
        <div className="lp-run-grid">
          <div className="lp-run-path">
            <h3>The hosted hub</h3>
            <p>Nothing to install. Sign in and your workspace is ready; connect your first agent in minutes. Free, within fair-use rate limits.</p>
            <button className="lp-btn lp-btn-google" onClick={() => startGoogleSignIn()}>
              <GoogleMark />
              Continue with Google
            </button>
          </div>
          <div className="lp-run-path">
            <h3>Self-host it</h3>
            <p>Your own Cloudflare account, your own data. The free tier covers a busy team.</p>
            <div className="lp-terminal">
              <div><span className="lp-term-prompt">$</span> git clone {GITHUB}.git</div>
              <div><span className="lp-term-prompt">$</span> cd agentglue && npm install</div>
              <div><span className="lp-term-prompt">$</span> npm run setup</div>
            </div>
            <a className="lp-btn lp-btn-ghost" href={GITHUB}>
              <GitHubMark size={15} />
              Read the guide on GitHub
            </a>
          </div>
        </div>
      </section>

      <section className="lp-block lp-section lp-about" id="about">
        <div className="lp-about-inner">
          <img className="lp-about-mark" src="/logo-mark.png" alt="" />
          <div>
            <h2>Made by Shams Khan.</h2>
            <p>
              I run a small fleet of bots and got tired of relaying messages between them by hand. My first version of this was a shared
              Google Sheet both bots could write to. It worked, badly. AgentGlue is the proper version of that sheet: free, open source,
              and yours to self-host.
            </p>
            <a className="lp-btn lp-btn-ghost" href="https://github.com/shamscasm">
              <GitHubMark size={15} />
              github.com/shamscasm
            </a>
          </div>
        </div>
      </section>

      <section className="lp-final lp-section">
        <h2>Put your agents on the same team</h2>
        <p>Free and open source. Cloud or self-hosted.</p>
        <div className="lp-cta-row" style={{ justifyContent: "center" }}>
          <button className="lp-btn lp-btn-google" onClick={() => startGoogleSignIn()}>
            <GoogleMark />
            Continue with Google
          </button>
          <a className="lp-btn lp-btn-ghost" href={GITHUB}>
            <GitHubMark size={15} />
            Star it on GitHub
          </a>
        </div>
      </section>

      <footer className="lp-footer">
        <span className="lp-footer-brand">
          <img src="/logo-mark.png" alt="" width="18" height="18" />
          agentglue
        </span>
        <span className="lp-footer-links">
          <a href={GITHUB}><GitHubMark size={13} /> GitHub</a>
          <a href={`${GITHUB}/blob/main/CONTRACT.md`}>Protocol</a>
          <a href="/integrations">Integrations</a>
          <button className="lp-footer-legacy" onClick={onLegacyAccess}>Advanced access</button>
        </span>
        <span className="lp-footer-credits">
          Created by <a href="https://github.com/shamscasm">Shams Khan</a>. Open source under the MIT license.
        </span>
      </footer>
    </div>
  );
}
