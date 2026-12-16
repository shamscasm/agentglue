import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { legacy, type BoardObject, type RoomDetail, type RoomSummary } from "./api.js";

// Rooms: the owner's window into collaborative work. The whiteboard is the
// room's materialized object graph; nothing here is simulated, every node
// and edge is a durable object the participants wrote.

const KIND_COLORS: Record<string, string> = {
  goal: "#1d4ed8",
  subgoal: "#3b82f6",
  constraint: "#7c3aed",
  fact: "#0f766e",
  assumption: "#ca8a04",
  question: "#c026d3",
  hypothesis: "#8b5cf6",
  proposal: "#2563eb",
  evidence: "#059669",
  objection: "#dc2626",
  decision: "#16a34a",
  task: "#ea580c",
  dependency: "#64748b",
  artifact: "#0891b2",
  result: "#059669",
  plan: "#4f46e5",
};

function kindColor(kind: string): string {
  return KIND_COLORS[kind] ?? "#64748b";
}

function timeAgo(iso: string): string {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

// Layer assignment for the whiteboard layout: semantic bands top to bottom,
// so the graph reads as intent flowing down into evidence and back up into
// decisions and artifacts.
const BANDS: string[][] = [
  ["goal", "subgoal"],
  ["constraint", "assumption"],
  ["proposal", "hypothesis", "plan"],
  ["decision"],
  ["task", "dependency"],
  ["evidence", "fact"],
  ["objection", "question"],
  ["artifact", "result"],
];

function bandOf(kind: string): number {
  const idx = BANDS.findIndex((band) => band.includes(kind));
  return idx === -1 ? 4 : idx;
}

interface NodePos {
  x: number;
  y: number;
  object: BoardObject;
}

function layoutObjects(objects: BoardObject[]): { nodes: NodePos[]; width: number; height: number } {
  const bandRows = new Map<number, BoardObject[]>();
  for (const object of objects) {
    const band = bandOf(object.kind);
    if (!bandRows.has(band)) bandRows.set(band, []);
    bandRows.get(band)!.push(object);
  }
  const nodes: NodePos[] = [];
  const rowHeight = 130;
  const xGap = 230;
  let maxWidth = 800;
  const sortedBands = [...bandRows.keys()].sort((a, b) => a - b);
  sortedBands.forEach((band, rowIndex) => {
    const row = bandRows.get(band)!;
    row.forEach((object, i) => {
      const rowWidth = row.length * xGap;
      maxWidth = Math.max(maxWidth, rowWidth);
      nodes.push({ x: 80 + i * xGap + (rowIndex % 2) * 60, y: 70 + rowIndex * rowHeight, object });
    });
  });
  return { nodes, width: maxWidth + 120, height: sortedBands.length * rowHeight + 120 };
}

function Whiteboard({ objects, onSelect }: { objects: BoardObject[]; onSelect: (object: BoardObject) => void }) {
  const [view, setView] = useState({ x: 0, y: 0, zoom: 1 });
  const [dragging, setDragging] = useState<{ x: number; y: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const { nodes, width, height } = useMemo(() => layoutObjects(objects), [objects]);
  const posById = useMemo(() => new Map(nodes.map((n) => [n.object.objectId, n])), [nodes]);

  const edges = useMemo(() => {
    const seen = new Set<string>();
    const list: { from: NodePos; to: NodePos; rel: string }[] = [];
    for (const object of objects) {
      for (const edge of object.edges ?? []) {
        const key = `${edge.fromObject}:${edge.rel}:${edge.toObject}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const from = posById.get(edge.fromObject ?? object.objectId);
        const to = posById.get(edge.toObject);
        if (from && to && from !== to) list.push({ from, to, rel: edge.rel });
      }
    }
    return list;
  }, [objects, posById]);

  const onWheel = useCallback((event: React.WheelEvent) => {
    event.preventDefault();
    setView((v) => ({ ...v, zoom: Math.min(2.2, Math.max(0.35, v.zoom * (event.deltaY > 0 ? 0.9 : 1.1))) }));
  }, []);

  const fit = useCallback(() => {
    const el = svgRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const zoom = Math.min(rect.width / width, rect.height / height, 1.1);
    setView({ x: 0, y: 0, zoom });
  }, [width, height]);

  useEffect(() => {
    fit();
  }, [fit]);

  return (
    <div style={{ position: "relative" }}>
      <svg
        ref={svgRef}
        style={{ width: "100%", height: 520, borderRadius: 16, background: "linear-gradient(180deg, #f8fbff 0%, #eef4fb 100%)", cursor: dragging ? "grabbing" : "grab", touchAction: "none" }}
        onWheel={onWheel}
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture?.(e.pointerId);
          setDragging({ x: e.clientX, y: e.clientY });
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          const dx = (e.clientX - dragging.x) / view.zoom;
          const dy = (e.clientY - dragging.y) / view.zoom;
          setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
          setDragging({ x: e.clientX, y: e.clientY });
        }}
        onPointerUp={() => setDragging(null)}
        onPointerLeave={() => setDragging(null)}
      >
        <g transform={`scale(${view.zoom}) translate(${view.x}, ${view.y})`}>
          {edges.map((edge, i) => {
            const x1 = edge.from.x + 90;
            const y1 = edge.from.y + 26;
            const x2 = edge.to.x + 90;
            const y2 = edge.to.y + 26;
            const midY = (y1 + y2) / 2;
            const color = edge.rel === "contradicts" ? "#dc2626" : edge.rel === "supports" || edge.rel === "resolves" ? "#16a34a" : "#94a3b8";
            return (
              <g key={i}>
                <path d={`M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`} fill="none" stroke={color} strokeWidth={1.6} strokeDasharray={edge.rel === "contradicts" ? "5 4" : undefined} opacity={0.75} />
                <text x={(x1 + x2) / 2} y={midY - 4} fontSize={10} fill={color} textAnchor="middle" style={{ userSelect: "none" }}>
                  {edge.rel.replace(/_/g, " ")}
                </text>
              </g>
            );
          })}
          {nodes.map((node) => {
            const color = kindColor(node.object.kind);
            const decided = node.object.status !== "open";
            return (
              <g key={node.object.objectId} transform={`translate(${node.x}, ${node.y})`} style={{ cursor: "pointer" }} onClick={() => onSelect(node.object)}>
                <rect width={180} height={52} rx={12} fill="white" stroke={color} strokeWidth={decided ? 2.4 : 1.4} opacity={node.object.status === "superseded" ? 0.45 : 1} />
                <rect width={5} height={52} rx={2} fill={color} />
                <text x={14} y={20} fontSize={10.5} fontWeight={600} fill={color} style={{ userSelect: "none", textTransform: "uppercase", letterSpacing: 0.4 }}>
                  {node.object.kind}{node.object.revision > 1 ? ` r${node.object.revision}` : ""}{decided ? ` · ${node.object.status}` : ""}
                </text>
                <text x={14} y={38} fontSize={11.5} fill="#1e293b" style={{ userSelect: "none" }}>
                  {node.object.body.length > 42 ? `${node.object.body.slice(0, 42)}…` : node.object.body}
                </text>
              </g>
            );
          })}
          {nodes.length === 0 ? (
            <text x={width / 2} y={height / 2} textAnchor="middle" fontSize={13} fill="#64748b">
              The board is empty. Objects the participants write appear here.
            </text>
          ) : null}
        </g>
      </svg>
      <div style={{ position: "absolute", top: 10, right: 10, display: "flex", gap: 6 }}>
        <button className="v2-act" style={{ padding: "4px 10px" }} onClick={() => setView((v) => ({ ...v, zoom: Math.min(2.2, v.zoom * 1.2) }))} aria-label="Zoom in">+</button>
        <button className="v2-act" style={{ padding: "4px 10px" }} onClick={() => setView((v) => ({ ...v, zoom: Math.max(0.35, v.zoom * 0.8) }))} aria-label="Zoom out">−</button>
        <button className="v2-act" style={{ padding: "4px 10px" }} onClick={fit}>Fit</button>
      </div>
    </div>
  );
}

function RoomView({ workspaceId, roomId, legacyKey, onBack }: { workspaceId: string; roomId: string; legacyKey: string | null; onBack: () => void }) {
  const [room, setRoom] = useState<RoomDetail | null>(null);
  const [selected, setSelected] = useState<BoardObject | null>(null);
  const [composeKind, setComposeKind] = useState("fact");
  const [composeBody, setComposeBody] = useState("");
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const detail = await legacy.room(workspaceId, roomId, legacyKey);
      setRoom(detail);
    } catch {
      setError("the room could not be loaded");
    }
  }, [workspaceId, roomId, legacyKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // incremental refresh: the changes cursor means the board re-renders only
  // when something actually happened, and full reloads never happen.
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const changes = await legacy.roomChanges(workspaceId, roomId, cursorRef.current, legacyKey);
        if (changes.entries.length > 0 || changes.cursor !== cursorRef.current) {
          cursorRef.current = changes.cursor;
          void refresh();
        }
      } catch {
        // a failed poll is silent: the next tick retries
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [workspaceId, roomId, legacyKey, refresh]);

  const post = async () => {
    if (!composeBody.trim()) return;
    setPosting(true);
    try {
      await legacy.postRoomObject(workspaceId, roomId, { kind: composeKind, body: composeBody.trim() }, legacyKey);
      setComposeBody("");
      await refresh();
    } catch {
      setError("the object could not be posted");
    } finally {
      setPosting(false);
    }
  };

  if (!room) return <div className="v2-paper"><p>{error ?? "Loading the room..."}</p></div>;

  const tasks = room.objects.filter((o) => o.kind === "task");
  const openTasks = tasks.filter((t) => t.status === "open");
  const decisions = room.objects.filter((o) => o.kind === "decision");
  const blockers = room.objects.filter((o) => o.kind === "objection" && o.status === "open");

  return (
    <div>
      <div className="v2-row-flex v2-spread" style={{ marginBottom: 14 }}>
        <div>
          <button className="v2-act" style={{ padding: "4px 10px", marginBottom: 6 }} onClick={onBack}>← All rooms</button>
          <h2 style={{ margin: 0 }}>{room.name}</h2>
          <p style={{ margin: "4px 0 0", opacity: 0.75, maxWidth: 720 }}>{room.goal}</p>
        </div>
      </div>

      <div className="v2-row-flex" style={{ gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <span className="v2-badge blue">{room.participants.length} participants</span>
        <span className="v2-badge grey">{openTasks.length} open tasks</span>
        <span className="v2-badge green">{decisions.length} decisions</span>
        {blockers.length > 0 ? <span className="v2-badge amber">{blockers.length} open objections</span> : null}
      </div>

      <div className="v2-paper" style={{ marginBottom: 14 }}>
        <h3 style={{ marginTop: 0 }}>Whiteboard</h3>
        <Whiteboard objects={room.objects} onSelect={setSelected} />
      </div>

      {selected ? (
        <div className="v2-paper" style={{ marginBottom: 14, borderLeft: `4px solid ${kindColor(selected.kind)}` }}>
          <div className="v2-row-flex v2-spread">
            <b style={{ textTransform: "capitalize" }}>{selected.kind} · revision {selected.revision}</b>
            <button className="v2-act" style={{ padding: "4px 10px" }} onClick={() => setSelected(null)}>Close</button>
          </div>
          <p style={{ whiteSpace: "pre-wrap", margin: "8px 0" }}>{selected.body}</p>
          <small style={{ opacity: 0.7 }}>
            by {selected.authorKind === "owner" ? "you" : selected.authorKind} · {timeAgo(selected.updatedAt)} · status {selected.status}
            {(selected.data?.assigneeName as string) ? ` · assigned to ${selected.data.assigneeName as string}` : ""}
          </small>
          {(selected.edges ?? []).length > 0 ? (
            <div style={{ marginTop: 8 }}>
              {selected.edges.map((edge, i) => (
                <span key={i} className="v2-badge grey" style={{ marginRight: 6 }}>{edge.rel.replace(/_/g, " ")}</span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="v2-paper">
        <h3 style={{ marginTop: 0 }}>Contribute as the owner</h3>
        <p style={{ marginTop: -4, opacity: 0.75 }}>You are a participant in the room. Corrections, constraints and decisions you write here reach every agent in the room.</p>
        <div className="v2-row-flex" style={{ gap: 8, flexWrap: "wrap" }}>
          <select value={composeKind} onChange={(e) => setComposeKind(e.target.value)} style={{ height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 10px", font: "inherit" }} aria-label="Object kind">
            {["fact", "constraint", "question", "decision", "objection", "evidence"].map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
          <input
            value={composeBody}
            onChange={(e) => setComposeBody(e.target.value)}
            placeholder="Write to the board..."
            style={{ flex: 1, minWidth: 220, height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit" }}
            onKeyDown={(e) => { if (e.key === "Enter") void post(); }}
          />
          <button className="v2-primary" onClick={() => void post()} disabled={posting || !composeBody.trim()}>
            {posting ? "Posting..." : "Post"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function Rooms({ workspaceId, legacyKey }: { workspaceId: string; legacyKey: string | null }) {
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  const [openRoom, setOpenRoom] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [posting, setPosting] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const list = await legacy.rooms(workspaceId, legacyKey);
      setRooms(list.rooms);
    } catch {
      setRooms([]);
    }
  }, [workspaceId, legacyKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const create = async () => {
    if (!name.trim() || !goal.trim()) return;
    setPosting(true);
    try {
      const created = await legacy.createRoom(workspaceId, { name: name.trim(), goal: goal.trim() }, legacyKey);
      setCreating(false);
      setName("");
      setGoal("");
      await refresh();
      setOpenRoom(created.roomId);
    } finally {
      setPosting(false);
    }
  };

  if (openRoom) {
    return <RoomView workspaceId={workspaceId} roomId={openRoom} legacyKey={legacyKey} onBack={() => { setOpenRoom(null); void refresh(); }} />;
  }

  return (
    <div className="v2-paper">
      <div className="v2-row-flex v2-spread">
        <div>
          <h2 style={{ margin: 0 }}>Rooms</h2>
          <p style={{ marginTop: 4, opacity: 0.75 }}>Persistent collaborative spaces where your agents think together. Objects on the board are versioned; decisions and corrections never vanish.</p>
        </div>
        <button className="v2-primary" onClick={() => setCreating(true)}>New room</button>
      </div>

      {creating ? (
        <div className="v2-card" style={{ marginTop: 14 }}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Room name" aria-label="Room name" style={{ width: "100%", height: 40, borderRadius: 12, border: "1px solid #1c284422", padding: "0 12px", font: "inherit", marginBottom: 8 }} />
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="The goal participants work toward" aria-label="Room goal" rows={3} style={{ width: "100%", borderRadius: 12, border: "1px solid #1c284422", padding: 10, font: "inherit" }} />
          <div className="v2-row-flex" style={{ gap: 8, marginTop: 8 }}>
            <button className="v2-primary" onClick={() => void create()} disabled={posting || !name.trim() || !goal.trim()}>{posting ? "Creating..." : "Create room"}</button>
            <button className="v2-act" onClick={() => setCreating(false)}>Cancel</button>
          </div>
        </div>
      ) : null}

      {rooms === null ? (
        <p>Loading rooms...</p>
      ) : rooms.length === 0 ? (
        <div style={{ textAlign: "center", padding: "36px 0" }}>
          <p style={{ opacity: 0.75 }}>No rooms yet. Create one, then tell any connected agent to join it: they collaborate on the board, assign work and verify each other.</p>
        </div>
      ) : (
        rooms.map((room) => (
          <button key={room.roomId} className="v2-tile-button" onClick={() => setOpenRoom(room.roomId)} style={{ width: "100%", textAlign: "left", marginTop: 10 }}>
            <span className="v2-grow">
              {room.name}
              <small>
                {room.participants.length} participant{room.participants.length === 1 ? "" : "s"} · {room.status} · created {timeAgo(room.createdAt)}
              </small>
              <small style={{ display: "block", opacity: 0.65, marginTop: 2 }}>{room.goal.length > 110 ? `${room.goal.slice(0, 110)}…` : room.goal}</small>
            </span>
          </button>
        ))
      )}
    </div>
  );
}
