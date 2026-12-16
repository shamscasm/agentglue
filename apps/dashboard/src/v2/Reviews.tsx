import { useState } from "react";
import { legacy, v2 } from "./api.js";
import { timeAgo } from "./Overview.js";
import type { WorkspaceData } from "./Shell.js";

// Reviews is where agents' questions to the human land. Answering here posts
// the answer into the question's thread so the asking agent receives it.

export function Reviews({
  workspaceId,
  data,
  legacyKey,
  onChanged,
}: {
  workspaceId: string;
  data: WorkspaceData;
  legacyKey: string | null;
  onChanged: () => void;
}) {
  const open = data.questions.filter((q) => q.status === "open");
  const answered = data.questions.filter((q) => q.status === "answered");
  return (
    <div className="v2-paper" style={{ marginTop: 24 }}>
      <h2>Your reviews</h2>
      {data.missions.filter((m) => m.status === "awaiting_review").map((mission) => (
        <MissionGate key={mission.id} workspaceId={workspaceId} mission={mission} onChanged={onChanged} />
      ))}
      {open.length === 0 && !data.missions.some((m) => m.status === "awaiting_review") ? (
        <p>All caught up. When an agent needs your input, it will appear here.</p>
      ) : null}
      {open.map((question) => (
        <QuestionCard key={question.id} workspaceId={workspaceId} question={question} legacyKey={legacyKey} onChanged={onChanged} />
      ))}
      {answered.length ? (
        <>
          <h3 style={{ marginTop: 20 }}>Answered</h3>
          {answered.slice(0, 5).map((question) => (
            <div key={question.id} className="v2-row">
              <b style={{ fontWeight: 560 }}>{question.question}</b>
              <small>{question.answer}</small>
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}

function QuestionCard({
  workspaceId,
  question,
  legacyKey,
  onChanged,
}: {
  workspaceId: string;
  question: { id: string; question: string; createdAt: string };
  legacyKey: string | null;
  onChanged: () => void;
}) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!answer.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await legacy.answerQuestion(workspaceId, question.id, answer.trim(), legacyKey);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not answer");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="v2-card">
      <h3>{question.question}</h3>
      <small>{timeAgo(question.createdAt)}</small>
      <div className="v2-row-flex" style={{ marginTop: 12 }}>
        <input
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          placeholder="Your answer"
          aria-label="Answer"
          style={{
            flex: 1,
            height: 40,
            borderRadius: 12,
            border: "1px solid #1c284422",
            padding: "0 12px",
            font: "inherit",
            minWidth: 0,
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
        />
        <button className="v2-act" onClick={() => void submit()} disabled={busy || !answer.trim()}>
          {busy ? "Sending..." : "Answer"}
        </button>
      </div>
      {error ? <small style={{ color: "#a33" }}>{error}</small> : null}
    </div>
  );
}

function MissionGate({ workspaceId, mission, onChanged }: { workspaceId: string; mission: { id: string; goal: string }; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (approved: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await v2.mission(workspaceId, mission.id);
      const gate = detail.steps.find((step) => step.status === "awaiting_review");
      if (!gate) throw new Error("no open review gate");
      await v2.decide(workspaceId, mission.id, { stepKey: gate.key, approved, note: approved ? undefined : "rejected from reviews" });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "decision failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="v2-card">
      <div className="v2-row-flex v2-spread">
        <div className="v2-grow">
          <h3>{mission.goal}</h3>
          <small>mission review</small>
        </div>
        <button className="v2-act" disabled={busy} onClick={() => void decide(true)}>
          Approve
        </button>
        <button className="v2-act" disabled={busy} onClick={() => void decide(false)}>
          Reject
        </button>
      </div>
      {error ? <small style={{ color: "#e88" }}>{error}</small> : null}
    </div>
  );
}
