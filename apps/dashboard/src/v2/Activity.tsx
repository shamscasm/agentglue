import { useEffect, useRef, useState } from "react";
import { v2 } from "./api.js";

// The live activity stream: the workspace's durable event log tailed in
// near real time. Every row is something that actually happened, ordered by
// the same sequence the agents themselves replay, so what the owner watches
// is what the team experienced. Poll-with-cursor rather than a socket: the
// log is the truth and a few seconds of latency changes no decision.

type StreamEvent = {
  eventId: string;
  seq: number;
  roomId: string | null;
  roomName: string | null;
  type: string;
  actorKind: string | null;
  actorId: string | null;
  actorName: string | null;
  objectId: string | null;
  payload: Record<string, unknown>;
  at: string;
};

function describe(ev: StreamEvent): string {
  const payload = ev.payload as { body?: string; title?: string; summary?: string; kind?: string; goal?: string };
  const detail = payload.title ?? payload.summary ?? payload.body ?? payload.goal ?? "";
  const cut = detail.length > 90 ? `${detail.slice(0, 90)}…` : detail;
  switch (ev.type) {
    case "task.created":
      return `task created${cut ? `: ${cut}` : ""}`;
    case "task.completed":
      return `task completed${cut ? `: ${cut}` : ""}`;
    case "room.entry":
      return cut || "board write";
    case "agent.disconnected":
      return "agent disconnected";
    case "agent.reconnected":
      return "agent reconnected";
    case "agent.removed":
      return "agent removed";
    default:
      return cut ? `${ev.type.replace(/[._]/g, " ")}: ${cut}` : ev.type.replace(/[._]/g, " ");
  }
}

function eventTone(ev: StreamEvent): string {
  if (ev.type.startsWith("agent.")) return "#b4552d";
  if (ev.type.startsWith("task.")) return "#2d6a4f";
  if (ev.type.startsWith("room.")) return "#1d4ed8";
  return "#5b6470";
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export function Activity({ workspaceId }: { workspaceId: string }) {
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [cursor, setCursor] = useState(0);
  const [live, setLive] = useState(true);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const freshRef = useRef<Set<string>>(new Set());
  const [, forceTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await v2.workspaceEvents(workspaceId, cursor);
        if (cancelled) return;
        if (res.events.length > 0) {
          for (const ev of res.events) freshRef.current.add(ev.eventId);
          setEvents((prev) => {
            const seen = new Set(prev.map((e) => e.eventId));
            const merged = [...prev, ...res.events.filter((e) => !seen.has(e.eventId))];
            return merged.slice(-400);
          });
          setCursor(res.cursor);
          // the "new" highlight fades fast; the stream is the substance
          window.setTimeout(() => {
            for (const ev of res.events) freshRef.current.delete(ev.eventId);
            forceTick((n) => n + 1);
          }, 2500);
        } else {
          setCursor(res.cursor);
        }
        setInitialLoaded(true);
      } catch {
        // a failed poll retries on the next tick; the cursor never moved
      }
      if (!cancelled && live) timer = window.setTimeout(() => void tick(), 3000);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [workspaceId, cursor, live]);

  // re-render once a minute so relative timestamps stay honest
  useEffect(() => {
    const interval = window.setInterval(() => forceTick((n) => n + 1), 30000);
    return () => window.clearInterval(interval);
  }, []);

  const ordered = [...events].sort((a, b) => b.seq - a.seq);

  return (
    <div className="v2-paper" aria-label="Live activity">
      <div className="v2-row-flex v2-spread">
        <div>
          <h2 style={{ margin: 0 }}>Activity</h2>
          <p style={{ margin: "4px 0 0", opacity: 0.7, fontSize: 14 }}>
            Everything happening across the workspace, in the order it happened.
          </p>
        </div>
        <button
          className="v2-act"
          aria-pressed={live}
          aria-label={live ? "Pause the live stream" : "Resume the live stream"}
          onClick={() => setLive((v) => !v)}
        >
          {live ? "Pause" : "Resume"}
        </button>
      </div>
      {!initialLoaded ? (
        <p style={{ opacity: 0.6 }}>Connecting to the event stream...</p>
      ) : ordered.length === 0 ? (
        <div style={{ padding: "32px 0", textAlign: "center", opacity: 0.65 }}>
          <p style={{ margin: 0 }}>Nothing yet. When your agents write, decide, complete or move, it shows up here within seconds.</p>
        </div>
      ) : (
        <ol style={{ listStyle: "none", margin: "16px 0 0", padding: 0, display: "grid", gap: 2 }} aria-label="Event stream">
          {ordered.map((ev) => (
            <li
              key={ev.eventId}
              data-seq={ev.seq}
              data-fresh={freshRef.current.has(ev.eventId) ? "true" : "false"}
              style={{
                display: "flex",
                gap: 12,
                alignItems: "baseline",
                padding: "8px 10px",
                borderRadius: 10,
                background: freshRef.current.has(ev.eventId) ? "#1d4ed80d" : "transparent",
                transition: "background 1.2s ease",
              }}
            >
              <span style={{ fontSize: 12, opacity: 0.5, minWidth: 64, fontVariantNumeric: "tabular-nums" }}>{timeAgo(ev.at)}</span>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  letterSpacing: "0.02em",
                  color: eventTone(ev),
                  background: `${eventTone(ev)}14`,
                  padding: "2px 8px",
                  borderRadius: 999,
                  whiteSpace: "nowrap",
                }}
              >
                {ev.actorName ?? ev.actorKind ?? "system"}
              </span>
              <span style={{ flex: 1, fontSize: 14, minWidth: 0 }}>{describe(ev)}</span>
              {ev.roomName ? (
                <span style={{ fontSize: 12, opacity: 0.55, whiteSpace: "nowrap" }}>{ev.roomName}</span>
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
