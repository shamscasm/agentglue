import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { CREW_SUBPROTOCOL, type CrewMember, type CrewMessage, type CrewNote, type CrewOwnerAct, type CrewOwnerFrame, type CrewState, type CrewTask } from "@agentglue/protocol";

// The dashboard's one live connection. The hub sends a full snapshot on
// connect and every change after that, so nothing here ever asks for updates.

export interface CrewData {
  state: CrewState;
  members: CrewMember[];
  messages: CrewMessage[];
  tasks: CrewTask[];
  notes: CrewNote[];
  hasMore: boolean;
  typing: Record<string, string>; // replies being written right now
}

type Action = CrewOwnerFrame | { type: "clear" } | { type: "older"; messages: CrewMessage[]; hasMore: boolean };

function upsert<T>(list: T[], item: T, same: (a: T) => boolean): T[] {
  const at = list.findIndex(same);
  return at < 0 ? [...list, item] : list.map((x, i) => (i === at ? item : x));
}

export function reduceCrew(data: CrewData | null, frame: Action): CrewData | null {
  if (frame.type === "clear") return null;
  if (frame.type === "crew.snapshot") {
    const { type: _type, ...rest } = frame;
    return { ...rest, typing: {} };
  }
  if (!data) return data;
  switch (frame.type) {
    case "older":
      return { ...data, messages: [...frame.messages, ...data.messages], hasMore: frame.hasMore };
    case "crew.state":
      return { ...data, state: frame.state };
    case "crew.member":
      return { ...data, members: upsert(data.members, frame.member, (m) => m.id === frame.member.id) };
    case "crew.member_left":
      return { ...data, members: data.members.filter((m) => m.id !== frame.id) };
    case "crew.message":
      return { ...data, messages: upsert(data.messages, frame.message, (m) => m.seq === frame.message.seq) };
    case "crew.task":
      return { ...data, tasks: upsert(data.tasks, frame.task, (t) => t.id === frame.task.id) };
    case "crew.note": {
      const others = data.notes.filter((n) => n.key !== frame.note.key);
      return { ...data, notes: frame.note.body ? [frame.note, ...others] : others };
    }
    case "crew.delta": {
      const typing = { ...data.typing };
      if (frame.text) typing[frame.memberId] = frame.text;
      else delete typing[frame.memberId];
      return { ...data, typing };
    }
    default:
      return data;
  }
}

export interface Crew {
  data: CrewData | null;
  online: boolean;
  act: (act: CrewOwnerAct) => Promise<unknown>;
  loadOlder: () => Promise<void>;
}

export function useCrew(workspaceId: string | null, legacyKey: string | null, onFeedEvent: () => void): Crew {
  const [data, dispatch] = useReducer(reduceCrew, null);
  const [online, setOnline] = useState(false);
  const socket = useRef<WebSocket | null>(null);
  const waiting = useRef(new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>());
  const feed = useRef(onFeedEvent);
  feed.current = onFeedEvent;

  useEffect(() => {
    if (!workspaceId) return;
    let stopped = false;
    let attempt = 0;
    let retry = 0;
    let heard = Date.now();
    dispatch({ type: "clear" });

    const open = () => {
      if (stopped) return;
      const url = `${window.location.origin.replace(/^http/, "ws")}/api/v2/workspaces/${workspaceId}/crew/ws`;
      const ws = new WebSocket(url, legacyKey ? [CREW_SUBPROTOCOL, legacyKey] : [CREW_SUBPROTOCOL]);
      socket.current = ws;
      ws.onopen = () => {
        attempt = 0;
        heard = Date.now();
        setOnline(true);
      };
      ws.onmessage = (event) => {
        heard = Date.now();
        const frame = JSON.parse(event.data as string) as CrewOwnerFrame | { type: string };
        if (frame.type === "pong") return;
        if (frame.type === "crew.result") {
          const result = frame as Extract<CrewOwnerFrame, { type: "crew.result" }>;
          const pending = waiting.current.get(result.id);
          waiting.current.delete(result.id);
          if (result.ok) pending?.resolve(result.data);
          else pending?.reject(new Error(result.error ?? "that did not work"));
        } else if (frame.type.startsWith("crew.")) dispatch(frame as CrewOwnerFrame);
        else feed.current(); // something changed elsewhere in the workspace
      };
      ws.onclose = () => {
        if (socket.current === ws) socket.current = null;
        setOnline(false);
        waiting.current.forEach((p) => p.reject(new Error("the connection dropped; try again")));
        waiting.current.clear();
        if (stopped) return;
        attempt += 1;
        retry = window.setTimeout(open, Math.min(15_000, 400 * 2 ** attempt) * (0.75 + Math.random() / 2));
      };
    };
    open();
    const keepalive = window.setInterval(() => {
      const ws = socket.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      if (Date.now() - heard > 70_000) ws.close();
      else ws.send('{"type":"ping"}');
    }, 25_000);
    // a tab that wakes from sleep should not sit out a backoff
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      feed.current();
      if (!socket.current && !stopped) {
        window.clearTimeout(retry);
        open();
      }
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      window.clearInterval(keepalive);
      document.removeEventListener("visibilitychange", wake);
      socket.current?.close();
      socket.current = null;
    };
  }, [workspaceId, legacyKey]);

  const act = useCallback((action: CrewOwnerAct) => {
    const ws = socket.current;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected right now; try again in a moment"));
    const id = crypto.randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      waiting.current.set(id, { resolve, reject });
      ws.send(JSON.stringify({ type: "act", id, act: action }));
    });
  }, []);

  const oldest = data?.messages[0]?.seq;
  const loadOlder = useCallback(async () => {
    if (oldest === undefined) return;
    const page = (await act({ do: "history", before: oldest })) as { messages: CrewMessage[]; hasMore: boolean };
    dispatch({ type: "older", ...page });
  }, [act, oldest]);

  return useMemo(() => ({ data, online, act, loadOlder }), [data, online, act, loadOlder]);
}
