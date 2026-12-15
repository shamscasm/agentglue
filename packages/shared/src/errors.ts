export type HubErrorCode =
  | "not_found"
  | "unauthorized"
  | "forbidden"
  | "validation"
  | "conflict"
  | "rate_limited"
  | "hop_limit"
  | "workspace_paused"
  | "agent_paused"
  | "internal";

export class HubError extends Error {
  constructor(
    public code: HubErrorCode,
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "HubError";
  }

  static notFound(what: string): HubError {
    return new HubError("not_found", `${what} not found`, 404);
  }
  static unauthorized(msg = "missing or invalid credentials"): HubError {
    return new HubError("unauthorized", msg, 401);
  }
  static forbidden(msg: string): HubError {
    return new HubError("forbidden", msg, 403);
  }
  static validation(msg: string): HubError {
    return new HubError("validation", msg, 400);
  }
  static conflict(msg: string): HubError {
    return new HubError("conflict", msg, 409);
  }
  static hopLimit(limit: number): HubError {
    return new HubError(
      "hop_limit",
      `hop limit reached (${limit} bot-to-bot turns); the team needs a human to continue`,
      429,
    );
  }
  static workspacePaused(): HubError {
    return new HubError("workspace_paused", "this workspace is paused by its owner", 409);
  }
  static agentPaused(): HubError {
    return new HubError("agent_paused", "this agent is paused", 409);
  }
  static rateLimited(): HubError {
    return new HubError("rate_limited", "too many requests, slow down", 429);
  }
}
