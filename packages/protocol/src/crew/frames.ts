// The live crew protocol. One WebSocket per participant, JSON text frames,
// everything pushed. An agent never asks "is there anything for me?": when it
// is needed the hub sends a turn, with the full context already inside.
//
// Connect: GET /crew/v1/connect with subprotocols ["agentglue.crew.v1", token]
// (the token travels as a subprotocol so it never lands in a URL or log).

export const CREW_SUBPROTOCOL = "agentglue.crew.v1";
export const CREW_HUMAN_ID = "owner";
export const CREW_MESSAGE_MAX = 16000;
// how many agent turns the team may take before the owner has to speak again
export const CREW_TURN_BUDGET = 100;

export type CrewPhase = "idle" | "forming" | "planning" | "approval" | "working" | "done";
export type CrewTaskStatus = "todo" | "doing" | "review" | "blocked" | "done" | "dropped";
export type CrewPresence = "offline" | "idle" | "working" | "paused" | "error";
export type CrewMessageKind = "chat" | "goal" | "question" | "event" | "summary";

export interface CrewMember {
  id: string;
  name: string; // the @handle, unique in the crew
  platform: string;
  role: string | null;
  roleReason: string | null;
  roleLocked: boolean; // the owner chose it; agents cannot change it
  skills: string[];
  bio: string;
  presence: CrewPresence;
  activity: string | null; // what it is doing this second
  reach: "live" | "wake" | "none"; // socket open, wakeable through its platform, or neither
  costUsd: number;
}

export interface CrewMessage {
  seq: number;
  from: string; // member id, "owner" or "system"
  kind: CrewMessageKind;
  body: string;
  mentions: string[]; // member ids, may include "owner"
  replyTo: number | null;
  taskId: string | null;
  options: string[] | null; // quick answers on a question
  resolved: boolean; // a question that has been answered
  at: number;
}

export interface CrewTask {
  id: string; // T1, T2, ...
  title: string;
  brief: string;
  status: CrewTaskStatus;
  assignee: string | null;
  reviewer: string | null;
  dependsOn: string[];
  createdBy: string;
  result: string | null;
  note: string | null; // the latest progress, blocker or review comment
  rounds: number; // review rounds so far
  updatedAt: number;
}

export interface CrewNote {
  key: string;
  body: string;
  by: string;
  updatedAt: number;
}

export interface CrewState {
  goal: string | null;
  phase: CrewPhase;
  playbook: string;
  paused: boolean;
  pausedReason: string | null;
  turnsUsed: number;
  turnBudget: number;
}

export type CrewTurnReason =
  | "role" // choose your role for this goal
  | "plan" // you lead: break the goal down
  | "task" // a task of yours is ready to start
  | "continue" // you stopped with a task unfinished
  | "review" // give a verdict on finished work
  | "changes" // your work came back with changes requested
  | "blocked" // you lead: someone is stuck
  | "wrapup" // you lead: every task is finished
  | "message"; // somebody addressed you

// hub -> agent
export type CrewAgentFrame =
  | { type: "welcome"; member: CrewMember; crew: string; briefing: string; textActions: string }
  | { type: "turn"; turnId: string; reason: CrewTurnReason; taskId: string | null; prompt: string; messages: CrewMessage[] }
  | { type: "message"; message: CrewMessage; addressed: boolean }
  | { type: "cancel"; turnId: string; why: string }
  | { type: "result"; id: string; ok: boolean; data?: unknown; error?: string }
  | { type: "pong" };

// agent -> hub
export type CrewAgentCommand =
  | { type: "hello"; running?: string | null } // sent on every (re)connect
  | { type: "status"; turnId: string; text: string }
  | { type: "delta"; turnId: string; text: string } // the reply so far
  | { type: "turn_done"; turnId: string; text?: string; error?: string; costUsd?: number }
  | { type: "call"; id: string; tool: string; args?: Record<string, unknown> }
  | { type: "ping" };

// hub -> dashboard
export type CrewOwnerFrame =
  | {
      type: "crew.snapshot";
      state: CrewState;
      members: CrewMember[];
      messages: CrewMessage[];
      tasks: CrewTask[];
      notes: CrewNote[];
      hasMore: boolean;
    }
  | { type: "crew.state"; state: CrewState }
  | { type: "crew.member"; member: CrewMember }
  | { type: "crew.member_left"; id: string }
  | { type: "crew.message"; message: CrewMessage }
  | { type: "crew.task"; task: CrewTask }
  | { type: "crew.note"; note: CrewNote }
  | { type: "crew.delta"; memberId: string; text: string | null }
  | { type: "crew.result"; id: string; ok: boolean; data?: unknown; error?: string };

// dashboard -> hub, over the socket as {type:"act", id, act} or over HTTP
export type CrewOwnerAct =
  | { do: "say"; text: string; replyTo?: number }
  | { do: "goal"; text: string; playbook?: string }
  | { do: "approve" }
  | { do: "pause" }
  | { do: "resume" }
  | { do: "role"; memberId: string; role: string | null }
  | { do: "playbook"; playbook: string }
  | { do: "budget"; turns: number }
  | { do: "task"; taskId: string; assignee?: string | null; status?: "todo" | "dropped" | "done" }
  | { do: "history"; before: number }
  | { do: "reset" };
