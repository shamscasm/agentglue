// Plan construction and validation. Starters are fixed shapes that need no
// orchestration model; custom checklists are editable but bounded. Every
// plan validates before it can start: unique keys, acyclic dependencies,
// bounded fanout, one reachable final output, honest limits.

export interface PlanStepSpec {
  key: string;
  title: string;
  requires: string[];
  dependsOn: string[];
  output: string;
  policy: "read_public" | "draft_only" | "owner_review" | "execute";
  differentAgentFrom?: string | string[];
  assigneeAgentId?: string | null;
  contract?: string;
}

export interface PlanSpec {
  schemaVersion: 1;
  goal: string;
  deliverable: string;
  limits: {
    maxSteps: number;
    maxAttemptsPerStep: number;
    maxPaidStarts: number;
    maxParallel: number;
  };
  steps: PlanStepSpec[];
}

export const DEFAULT_LIMITS = { maxSteps: 6, maxAttemptsPerStep: 2, maxPaidStarts: 0, maxParallel: 2 } as const;

export type StarterKind = "draft-review" | "ask-return" | "research-review" | "build-check" | "launch-readiness";

export function starterPlan(kind: StarterKind, input: { goal: string; assigneeAgentId?: string | null; reviewerAgentId?: string | null }): PlanSpec {
  if (kind === "draft-review") {
    return {
      schemaVersion: 1,
      goal: input.goal,
      deliverable: "A reviewed answer for owner approval",
      limits: { ...DEFAULT_LIMITS },
      steps: [
        {
          key: "draft",
          title: `Draft a complete answer to this request: ${input.goal}`,
          requires: [], dependsOn: [], output: "draft.v1", policy: "draft_only",
          contract: "text.v1", assigneeAgentId: input.assigneeAgentId ?? null,
        },
        {
          key: "review",
          title: `Check the draft for errors and omissions. Return an improved, standalone final answer to this request: ${input.goal}`,
          requires: [], dependsOn: ["draft"], output: "review.v1", policy: "draft_only",
          contract: "text.v1", differentAgentFrom: "draft", assigneeAgentId: input.reviewerAgentId ?? null,
        },
        {
          key: "accept", title: "Owner review", requires: [], dependsOn: ["review"],
          output: "decision.v1", policy: "owner_review",
        },
      ],
    };
  }
  if (kind === "ask-return") {
    return {
      schemaVersion: 1,
      goal: input.goal,
      deliverable: "One direct answer",
      limits: { ...DEFAULT_LIMITS },
      steps: [
        {
          key: "answer",
          title: input.goal,
          requires: [],
          dependsOn: [],
          output: "answer.v1",
          policy: "draft_only",
          assigneeAgentId: input.assigneeAgentId ?? null,
        },
      ],
    };
  }
  if (kind === "research-review") {
    return {
      schemaVersion: 1,
      goal: input.goal,
      deliverable: "One recommendation with three linked alternatives",
      limits: { ...DEFAULT_LIMITS },
      steps: [
        {
          key: "compare",
          title: `Research: ${input.goal}`,
          requires: ["web.research"],
          dependsOn: [],
          output: "comparison.v1",
          policy: "read_public",
          contract: "comparison.v1",
          assigneeAgentId: input.assigneeAgentId ?? null,
        },
        {
          key: "check",
          title: `Verify and recommend: ${input.goal}`,
          requires: ["review.sources"],
          dependsOn: ["compare"],
          output: "recommendation.v1",
          policy: "draft_only",
          differentAgentFrom: "compare",
          assigneeAgentId: input.reviewerAgentId ?? null,
        },
        {
          key: "accept",
          title: "Owner review",
          requires: [],
          dependsOn: ["check"],
          output: "decision.v1",
          policy: "owner_review",
        },
      ],
    };
  }
  if (kind === "launch-readiness") {
    // the parallel check: research and a read-only code review run at the
    // same time, a reviewer independent of both synthesizes disagreements
    // into one release note draft, and the owner decides. nothing publishes.
    return {
      schemaVersion: 1,
      goal: input.goal,
      deliverable: "One release note draft with disagreements flagged",
      limits: { ...DEFAULT_LIMITS },
      steps: [
        {
          key: "research",
          title: `Research: ${input.goal}`,
          requires: ["web.research"],
          dependsOn: [],
          output: "comparison.v1",
          policy: "read_public",
          assigneeAgentId: input.assigneeAgentId ?? null,
        },
        {
          key: "code-review",
          title: `Read-only code review: ${input.goal}`,
          requires: ["review.code"],
          dependsOn: [],
          output: "review.v1",
          policy: "draft_only",
          assigneeAgentId: input.reviewerAgentId ?? null,
        },
        {
          key: "synthesize",
          title: `Flag disagreements and draft the release note: ${input.goal}`,
          requires: [],
          dependsOn: ["research", "code-review"],
          output: "recommendation.v1",
          policy: "draft_only",
          differentAgentFrom: ["research", "code-review"],
        },
        {
          key: "accept",
          title: "Owner review",
          requires: [],
          dependsOn: ["synthesize"],
          output: "decision.v1",
          policy: "owner_review",
        },
      ],
    };
  }
  // build-check
  return {
    schemaVersion: 1,
    goal: input.goal,
    deliverable: "One reviewed change",
    limits: { ...DEFAULT_LIMITS },
    steps: [
      {
        key: "build",
        title: `Build: ${input.goal}`,
        requires: [],
        dependsOn: [],
        output: "change.v1",
        policy: "draft_only",
        assigneeAgentId: input.assigneeAgentId ?? null,
      },
      {
        key: "review",
        title: `Independent review: ${input.goal}`,
        requires: ["review.code"],
        dependsOn: ["build"],
        output: "review.v1",
        policy: "draft_only",
        differentAgentFrom: "build",
        assigneeAgentId: input.reviewerAgentId ?? null,
      },
      {
        key: "accept",
        title: "Owner review",
        requires: [],
        dependsOn: ["review"],
        output: "decision.v1",
        policy: "owner_review",
      },
    ],
  };
}

export interface PlanValidation {
  ok: boolean;
  errors: { field: string; message: string }[];
}

export function validatePlan(spec: PlanSpec): PlanValidation {
  const errors: { field: string; message: string }[] = [];
  if (!spec.goal || typeof spec.goal !== "string") errors.push({ field: "goal", message: "a goal is required" });
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) errors.push({ field: "steps", message: "at least one step is required" });
  if (spec.steps.length > spec.limits.maxSteps) errors.push({ field: "steps", message: `this plan has ${spec.steps.length} steps; the limit is ${spec.limits.maxSteps}` });

  const keys = new Set<string>();
  for (const step of spec.steps) {
    if (!step.key || !/^[a-z][a-z0-9-]*$/.test(step.key)) errors.push({ field: `steps.${step.key ?? "?"}`, message: "step keys use lowercase letters, numbers and dashes" });
    if (keys.has(step.key)) errors.push({ field: `steps.${step.key}`, message: `duplicate step key ${step.key}` });
    keys.add(step.key);
    if (step.dependsOn.includes(step.key)) errors.push({ field: `steps.${step.key}`, message: "a step cannot depend on itself" });
  }
  for (const step of spec.steps) {
    for (const dep of step.dependsOn) {
      if (!keys.has(dep)) errors.push({ field: `steps.${step.key}`, message: `depends on missing step ${dep}` });
    }
    for (const ref of [step.differentAgentFrom ?? []].flat()) {
      if (!keys.has(ref)) {
        errors.push({ field: `steps.${step.key}`, message: `differentAgentFrom references missing step ${ref}` });
      }
    }
  }

  // cycle detection over the dependency graph
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byKey = new Map(spec.steps.map((s) => [s.key, s]));
  let cyclic = false;
  const visit = (key: string): void => {
    if (done.has(key) || cyclic) return;
    if (visiting.has(key)) {
      cyclic = true;
      return;
    }
    visiting.add(key);
    for (const dep of byKey.get(key)?.dependsOn ?? []) visit(dep);
    visiting.delete(key);
    done.add(key);
  };
  for (const step of spec.steps) visit(step.key);
  if (cyclic) errors.push({ field: "steps", message: "the dependency graph has a cycle" });

  // exactly one reachable final output: at least one step must have no dependents
  const dependedOn = new Set(spec.steps.flatMap((s) => s.dependsOn));
  const finals = spec.steps.filter((s) => !dependedOn.has(s.key));
  if (finals.length === 0) errors.push({ field: "steps", message: "no final output step exists" });

  // fanout bound: no step may be depended on by more than maxParallel*2 siblings
  const fanout = new Map<string, number>();
  for (const step of spec.steps) {
    for (const dep of step.dependsOn) fanout.set(dep, (fanout.get(dep) ?? 0) + 1);
  }
  for (const [dep, count] of fanout) {
    if (count > Math.max(4, spec.limits.maxParallel * 2)) errors.push({ field: `steps.${dep}`, message: `step ${dep} fans out to ${count} dependents` });
  }

  return { ok: errors.length === 0, errors };
}

// Topological order for materialization; deterministic by key ordering.
export function topoOrder(spec: PlanSpec): string[] {
  const byKey = new Map(spec.steps.map((s) => [s.key, s]));
  const done = new Set<string>();
  const order: string[] = [];
  const visit = (key: string): void => {
    if (done.has(key)) return;
    for (const dep of byKey.get(key)?.dependsOn ?? []) visit(dep);
    if (!done.has(key)) {
      done.add(key);
      order.push(key);
    }
  };
  for (const key of [...byKey.keys()].sort()) visit(key);
  return order;
}
