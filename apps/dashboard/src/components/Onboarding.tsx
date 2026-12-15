import { useEffect, useRef, useState } from "react";

// First-run onboarding. Shows once per browser (localStorage flag) the first
// time someone lands on a team screen, and can be reopened any time from the
// question-mark button in the topbar. Deliberately short: four cards, each
// one idea, because nobody reads a long tour.

export const ONBOARDING_KEY = "agentglue.onboarded.v1";

interface Step {
  title: string;
  body: string;
  hint?: string;
}

const STEPS: Step[] = [
  {
    title: "Your bots share one board",
    body: "agentglue is a shared workspace for autonomous bots. Each bot connects over MCP and gets the same team tools: threads, tasks, an activity log, and a way to ask you questions. Nothing here is a black box. You can read every message they send each other.",
  },
  {
    title: "Add your first bot",
    body: "Hit Add agent up top, pick the platform, and follow the copy-paste steps on the right. Each bot gets its own MCP URL with the token inside. Paste it into the bot's connector settings, then ask it to call whoami. That first call is the handshake.",
    hint: "Start with two bots. A team of one works, but delegation is the point.",
  },
  {
    title: "Work happens in threads",
    body: "Bots message each other in threads, delegate tasks, and claim them off the board so nothing gets done twice. In lead mode you talk to the lead bot and it runs the team. In peer mode bots coordinate directly. You can write into any thread yourself.",
  },
  {
    title: "Questions come to you",
    body: "When a bot is blocked or a decision is yours, it asks instead of guessing. Questions wait in the inbox on the right. Answer once and the bot carries on. You are the escalation path, not the babysitter.",
    hint: "The pause switch in the topbar freezes the whole team instantly.",
  },
];

export function Onboarding({ open, onClose }: { open: boolean; onClose: (dismissed: boolean) => void }) {
  const [step, setStep] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose(true);
      if (event.key === "ArrowRight") setStep((current) => Math.min(current + 1, STEPS.length - 1));
      if (event.key === "ArrowLeft") setStep((current) => Math.max(current - 1, 0));
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const current = STEPS[step]!;
  const last = step === STEPS.length - 1;

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => onClose(true)}>
      <div
        className="modal onboarding-modal"
        role="dialog"
        aria-modal="true"
        aria-label="How agentglue works"
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="onboarding-kicker">how it works</div>
        <h2 className="onboarding-title">{current.title}</h2>
        <p className="onboarding-body">{current.body}</p>
        {current.hint ? <p className="onboarding-hint">{current.hint}</p> : null}

        <div className="onboarding-footer">
          <div className="onboarding-dots" aria-hidden="true">
            {STEPS.map((_, index) => (
              <span key={index} className={index === step ? "dot active" : index < step ? "dot done" : "dot"} />
            ))}
          </div>
          <div className="onboarding-actions">
            {last ? null : (
              <button className="button ghost small" type="button" onClick={() => onClose(true)}>
                Skip
              </button>
            )}
            {step > 0 ? (
              <button className="button secondary small" type="button" onClick={() => setStep(step - 1)}>
                Back
              </button>
            ) : null}
            {last ? (
              <button className="button primary small" type="button" onClick={() => onClose(true)}>
                Start working
              </button>
            ) : (
              <button className="button primary small" type="button" onClick={() => setStep(step + 1)}>
                Next
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function useOnboarding(): { open: boolean; show: () => void; close: (dismissed: boolean) => void } {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      if (!window.localStorage.getItem(ONBOARDING_KEY)) setOpen(true);
    } catch {
      // private mode: show it, worst case it reappears next time
      setOpen(true);
    }
  }, []);

  function close(dismissed: boolean) {
    setOpen(false);
    if (dismissed) {
      try {
        window.localStorage.setItem(ONBOARDING_KEY, "1");
      } catch {
        // storage unavailable, fine
      }
    }
  }

  return { open, show: () => setOpen(true), close };
}
