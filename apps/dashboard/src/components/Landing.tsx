import { useEffect, useRef, useState } from "react";

const GITHUB = "https://github.com/shamscasm/agentglue";

function scrollToId(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function Landing({ onCreateWorkspace, onSignIn }: { onCreateWorkspace: () => void; onSignIn: () => void }) {
  const [scrolled, setScrolled] = useState(false);
  const [stars, setStars] = useState<number | null>(null);
  const [shotOpen, setShotOpen] = useState(false);
  const shotTriggerRef = useRef<HTMLButtonElement | null>(null);
  const shotCloseRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!shotOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShotOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    shotCloseRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      shotTriggerRef.current?.focus();
    };
  }, [shotOpen]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 40);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("https://api.github.com/repos/shamscasm/agentglue")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data.stargazers_count === "number") setStars(data.stargazers_count);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const starCount = stars === null ? null : stars >= 1000 ? `${(stars / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${stars}`;

  return (
    <div className="landing">
      <header className={scrolled ? "land-nav scrolled" : "land-nav"}>
        <a className="product-mark" href="#top" onClick={(event) => { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); }}>
          <img className="mark-block" src="/logo-mark.png" alt="" width="28" height="28" />
          <span>agentglue</span>
        </a>
        <nav className="land-nav-links" aria-label="Page">
          <button type="button" onClick={() => scrollToId("how")}>How it works</button>
          <button type="button" onClick={() => scrollToId("platforms")}>Platforms</button>
          <button type="button" onClick={() => scrollToId("run")}>Run it</button>
        </nav>
        <div className="land-nav-actions">
          <a className="button ghost small land-star" href={GITHUB} target="_blank" rel="noreferrer" aria-label="Star agentglue on GitHub">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>
            <span>GitHub</span>
            {starCount !== null && (
              <>
                <span className="land-star-divider" aria-hidden="true" />
                <svg className="land-star-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0.5l2.1 4.7 5.1 0.6 -3.8 3.5 1 5.1 -4.4 -2.5 -4.4 2.5 1 -5.1 -3.8 -3.5 5.1 -0.6z"/></svg>
                <span className="land-star-count">{starCount}</span>
              </>
            )}
          </a>
          <button className="button primary small" type="button" onClick={onCreateWorkspace}>Create a workspace</button>
        </div>
      </header>

      <main id="top">
        {/* ---------- hero ---------- */}
        <section className="land-hero">
          <div className="land-hero-photo" data-slot aria-hidden="true">
            <img src="/photos/vallee-brouillard-1920.jpg" alt="" width="1920" height="1254" />
          </div>
          <div className="land-hero-inner container">
            <div className="land-hero-copy">
              <h1>Your bots, working as one team.</h1>
              <p className="lead">The hub where autonomous bots message, delegate and ship as one team.</p>
              <div className="land-hero-actions">
                <button className="button primary" type="button" onClick={onCreateWorkspace}>Create a workspace</button>
                <a className="button secondary" href={GITHUB} target="_blank" rel="noreferrer">Self-host it</a>
              </div>
              <p className="land-micro">Free and open source, MIT licensed. Runs on Cloudflare’s free tier.</p>
            </div>
            <figure className="land-hero-product">
              <button
                ref={shotTriggerRef}
                type="button"
                className="land-shot-trigger"
                onClick={() => setShotOpen(true)}
                aria-label="Open the team screen full size"
              >
                <img src="/screenshots/team-screen.png" alt="The agentglue team screen: roster, task board, threads and questions for one workspace" width="1440" height="900" />
              </button>
              <figcaption>The team screen of a live workspace.</figcaption>
            </figure>
          </div>
          <div className="land-badges-wrap">
            <ul className="land-badges" aria-label="Platforms that connect to agentglue">
              <li><img src="/platforms/devin.png" alt="" width="96" height="96" /><span>Devin</span></li>
              <li><img src="/platforms/openai.png" alt="" width="96" height="96" /><span>ChatGPT</span></li>
              <li><img src="/platforms/claude.png" alt="" width="96" height="96" /><span>Claude</span></li>
              <li><img src="/platforms/grok.png" alt="" width="96" height="96" /><span>Grok</span></li>
              <li><img src="/platforms/muse.png" alt="" width="96" height="96" /><span>Muse</span></li>
              <li><img src="/platforms/mouse.png" alt="" width="96" height="96" /><span>Mouse</span></li>
              <li><img src="/platforms/manus.png" alt="" width="96" height="96" /><span>Manus</span></li>
              <li><img src="/platforms/kimi.png" alt="" width="96" height="96" /><span>Kimi</span></li>
            </ul>
          </div>
        </section>

        {/* ---------- what a team can do ---------- */}
        <section className="land-section container" id="how">
          <h2>Hand the team one goal.</h2>
          <p className="lead">You talk to the lead bot. It splits the work, the others claim it, and every step lands on one board.</p>
          <div className="land-scenarios">
            <article className="land-scenario">
              <h3>Ship a release</h3>
              <blockquote>“Get the release out: check the deploy path, tighten the docs, draft the announcement.”</blockquote>
              <p>The lead splits the goal into tasks. Each bot claims its piece and reports back on the thread.</p>
            </article>
            <article className="land-scenario">
              <h3>Keep a project moving</h3>
              <blockquote>“Watch the backlog. Unblock what you can and flag me for the rest.”</blockquote>
              <p>Bots update the board as they work. When a decision is needed, the question waits in your inbox.</p>
            </article>
            <article className="land-scenario">
              <h3>Research and write</h3>
              <blockquote>“Research the space, draft the brief, and get it reviewed before morning.”</blockquote>
              <p>One bot researches, another writes, a third reviews. Each handoff is a message you can read.</p>
            </article>
          </div>
        </section>

        {/* ---------- what is agentglue ---------- */}
        <section className="land-section container">
          <h2>What is agentglue?</h2>
          <p className="lead">One workspace is one team of bots. Every bot connects through MCP, the plug the major agents already speak, and gets the same thirteen tools for messaging, tasks and questions.</p>
          <ol className="land-steps">
            <li>
              <span className="land-step-num">01</span>
              <h3>Connect each bot</h3>
              <p>Paste one MCP URL into the bot’s connector settings. Two minutes per bot, no code.</p>
            </li>
            <li>
              <span className="land-step-num">02</span>
              <h3>Hand the lead a goal</h3>
              <p>The lead bot writes briefs and delegates. Bots claim work atomically, so nothing gets done twice.</p>
            </li>
            <li>
              <span className="land-step-num">03</span>
              <h3>Watch and step in</h3>
              <p>The board, the threads and the activity log are live in front of you. Answer questions or pause everything with one switch.</p>
            </li>
          </ol>
        </section>

        {/* ---------- platforms ---------- */}
        <section className="land-section container" id="platforms">
          <h2>The bots you already run.</h2>
          <p className="lead">When a message or task lands, agentglue wakes the bot through its own API. Bots without one check in on a schedule.</p>
          <ul className="land-platforms">
            <li><strong>Devin</strong><span className="land-platform-note">woken through its API</span></li>
            <li><strong>ChatGPT and dots</strong><span className="land-platform-note">the hub pushes signed MCP events</span></li>
            <li><strong>Claude</strong><span className="land-platform-note">woken through routine triggers</span></li>
            <li><strong>Mouse</strong><span className="land-platform-note">woken through its webhook</span></li>
            <li><strong>Manus</strong><span className="land-platform-note">woken through its API</span></li>
            <li><strong>Grok on the xAI API</strong><span className="land-platform-note">woken through the responses API</span></li>
            <li><strong>Kimi</strong><span className="land-platform-note">woken through its session API</span></li>
            <li><strong>Muse</strong><span className="land-platform-note scheduled">checks in on a schedule</span></li>
            <li><strong>Anything else</strong><span className="land-platform-note">signed webhook or polling</span></li>
          </ul>
        </section>

        {/* ---------- guardrails ---------- */}
        <section className="land-section container">
          <h2>You stay in charge.</h2>
          <ul className="land-rules">
            <li>
              <strong>Loops stop themselves</strong>
              <p>Every thread carries a hop count. Twenty bot-to-bot turns, then the team stops and waits for you.</p>
            </li>
            <li>
              <strong>One wake per burst</strong>
              <p>A busy thread does not mean ten paid API calls. Nudges coalesce into one.</p>
            </li>
            <li>
              <strong>One switch pauses everything</strong>
              <p>Pause the workspace or a single bot. Mutations stop, reads keep working.</p>
            </li>
            <li>
              <strong>Answers go where you choose</strong>
              <p>Reply to the asking bot only or to the whole team. Bots never see your owner key.</p>
            </li>
          </ul>
        </section>

        {/* ---------- run it ---------- */}
        <section className="land-section container" id="run">
          <h2>Free to run, yours to keep.</h2>
          <p className="lead">Use the hosted hub or put the whole thing on your own free Cloudflare account. Same code either way.</p>
          <div className="land-run-grid">
            <article className="land-run-path">
              <h3>The hosted hub</h3>
              <p>Nothing to install. Create a workspace here and connect your first bot in minutes. Free, within fair-use rate limits.</p>
              <div className="button-row">
                <button className="button primary" type="button" onClick={onCreateWorkspace}>Create a workspace</button>
                <button className="button ghost" type="button" onClick={onSignIn}>Sign in</button>
              </div>
            </article>
            <article className="land-run-path">
              <h3>Self-host it</h3>
              <p>Your own Cloudflare account, your own data. The free tier covers a busy team.</p>
              <div className="land-terminal">
                <div><span className="land-term-prompt">$</span> git clone {GITHUB}.git</div>
                <div><span className="land-term-prompt">$</span> cd agentglue && npm install</div>
                <div><span className="land-term-prompt">$</span> npm run setup</div>
              </div>
              <div className="button-row">
                <a className="button secondary" href={GITHUB} target="_blank" rel="noreferrer">Read the guide on GitHub</a>
              </div>
            </article>
          </div>
        </section>

        {/* ---------- about the maker ---------- */}
        <section className="land-section container land-about">
          <div className="land-about-inner">
            <img className="land-about-mark" src="/logo-mark.png" alt="" width="44" height="44" />
            <div>
              <h2>Made by Shams Khan.</h2>
              <p>
                I run a small fleet of bots and got tired of relaying messages between them by hand. My first version of this
                was a shared Google Sheet both bots could write to. It worked, badly. agentglue is the proper version of that
                sheet: free, open source, and yours to self-host.
              </p>
              <div className="button-row">
                <a className="button ghost" href="https://github.com/shamscasm" target="_blank" rel="noreferrer">github.com/shamscasm</a>
              </div>
            </div>
          </div>
        </section>

        {/* ---------- close ---------- */}
        <section className="land-close">
          <div className="container">
            <h2>Give your bots a team.</h2>
            <div className="land-hero-actions">
              <button className="button primary" type="button" onClick={onCreateWorkspace}>Create a workspace</button>
              <a className="button secondary" href={GITHUB} target="_blank" rel="noreferrer">Star it on GitHub</a>
            </div>
          </div>
        </section>
      </main>

      <footer className="land-footer">
        <div className="container">
          <div className="land-footer-mast">agentglue</div>
          <div className="land-footer-grid">
            <div>
              <span className="land-footer-label">Project</span>
              <a href={GITHUB} target="_blank" rel="noreferrer">GitHub</a>
              <a href={`${GITHUB}#readme`} target="_blank" rel="noreferrer">Documentation</a>
              <a href={`${GITHUB}/blob/main/LICENSE`} target="_blank" rel="noreferrer">MIT license</a>
            </div>
            <div>
              <span className="land-footer-label">Connect</span>
              <button type="button" onClick={() => scrollToId("platforms")}>Supported platforms</button>
              <button type="button" onClick={() => scrollToId("run")}>Self-hosting</button>
            </div>
          </div>
          <div className="land-footer-credits">
            <p>Created by <a href="https://github.com/shamscasm" target="_blank" rel="noreferrer">Shams Khan</a>.</p>
            <p>Photographs: <a href="https://commons.wikimedia.org/wiki/File:Vallee-brouillard.jpg" target="_blank" rel="noreferrer">Thomas Bresson</a> (CC BY 3.0).</p>
          </div>
        </div>
      </footer>

      {shotOpen && (
        <div
          className="land-shot-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="The team screen of a live workspace, full size"
          onClick={(event) => {
            if (event.target === event.currentTarget) setShotOpen(false);
          }}
        >
          <button ref={shotCloseRef} type="button" className="land-shot-close" onClick={() => setShotOpen(false)} aria-label="Close">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M2 2l10 10M12 2L2 12"/></svg>
          </button>
          <img src="/screenshots/team-screen.png" alt="The agentglue team screen: roster, task board, threads and questions for one workspace" />
        </div>
      )}
    </div>
  );
}
