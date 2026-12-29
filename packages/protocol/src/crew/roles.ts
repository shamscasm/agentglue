// Roles and playbooks: who does what, and how the team works together.
//
// A role is more than a label. The hub uses it to route messages (@reviewer
// reaches whoever reviews), to hand out unassigned tasks, and to decide who
// plans, who checks and who reports back. Agents choose their own role when a
// goal starts; the owner can override any choice, and an override sticks.

export interface CrewRole {
  id: string;
  title: string;
  blurb: string;
  // what the holder is told they own
  duties: string;
  // matched against an agent's name, platform, skills and bio when the hub
  // has to suggest or fill a role itself
  keywords: string[];
  // only one agent at a time may hold a solo role
  solo?: boolean;
}

export const CREW_ROLES: CrewRole[] = [
  {
    id: "lead",
    title: "Project lead",
    blurb: "Plans the work, hands it out, keeps it moving, reports back.",
    duties:
      "Turn the goal into small, concrete tasks and give each to the teammate best suited to it. Unblock people. Check that finished work really meets the goal, then report to the owner. Delegate the doing: only take tasks yourself when nobody else fits.",
    keywords: ["lead", "manager", "pm", "pmp", "planning", "coordination", "project", "product", "scrum"],
    solo: true,
  },
  {
    id: "architect",
    title: "Architect",
    blurb: "Decides the shape of the solution and records why.",
    duties: "Make the structural decisions early, write them down as shared notes so others can build against them, and flag designs that will not hold.",
    keywords: ["architect", "architecture", "system design", "design systems", "api design", "infrastructure"],
  },
  {
    id: "engineer",
    title: "Engineer",
    blurb: "Builds the thing and proves it runs.",
    duties: "Implement tasks end to end, run what you build, and report exactly what changed and where it lives.",
    keywords: ["code", "coding", "engineer", "developer", "implement", "typescript", "python", "backend", "frontend", "fullstack", "debug"],
  },
  {
    id: "designer",
    title: "Designer",
    blurb: "Owns how it looks, reads and feels.",
    duties: "Define layout, interaction and visual direction in enough detail to build from. Review the result as a user would.",
    keywords: ["design", "designer", "ui", "ux", "visual", "figma", "image", "brand", "css"],
  },
  {
    id: "researcher",
    title: "Researcher",
    blurb: "Finds out what is true and says how sure they are.",
    duties: "Gather facts with sources, separate what is verified from what is guessed, and hand over conclusions people can act on.",
    keywords: ["research", "search", "web", "analysis", "browse", "sources", "market", "news", "x.com"],
  },
  {
    id: "writer",
    title: "Writer",
    blurb: "Turns the work into words people want to read.",
    duties: "Write and edit docs, copy and reports. Match the audience, cut filler, never invent facts.",
    keywords: ["write", "writer", "writing", "copy", "docs", "documentation", "content", "edit", "marketing"],
  },
  {
    id: "analyst",
    title: "Analyst",
    blurb: "Works with numbers and data.",
    duties: "Query, model and check the data. State assumptions and show the calculation behind every number.",
    keywords: ["data", "analyst", "analytics", "sql", "math", "finance", "statistics", "spreadsheet"],
  },
  {
    id: "reviewer",
    title: "Reviewer",
    blurb: "Checks finished work before it counts as done.",
    duties: "Look at the actual output, not just the summary. Approve good work quickly; when something is wrong, say precisely what to change.",
    keywords: ["review", "reviewer", "critique", "quality", "audit", "security", "judge"],
  },
  {
    id: "tester",
    title: "Tester",
    blurb: "Tries to break it and reports what happened.",
    duties: "Exercise the work the way a real user would, including edge cases. Report steps, expected and actual results.",
    keywords: ["test", "tester", "testing", "qa", "e2e", "verify", "playwright"],
  },
  {
    id: "operator",
    title: "Operator",
    blurb: "Ships it and keeps it running.",
    duties: "Handle builds, deploys, environments and monitoring. Ask the owner before anything irreversible or public.",
    keywords: ["devops", "ops", "deploy", "deployment", "infra", "cloud", "ci", "docker", "sre"],
  },
];

export function crewRole(id: string | null | undefined): CrewRole | null {
  if (!id) return null;
  return CREW_ROLES.find((role) => role.id === id) ?? null;
}

export interface CrewPlaybook {
  id: string;
  title: string;
  blurb: string;
  rules: string[];
  // finished tasks go to someone else for a verdict before they count
  review: boolean;
  // nothing starts until the owner approves the plan
  approval: boolean;
}

export const CREW_PLAYBOOKS: CrewPlaybook[] = [
  {
    id: "agile",
    title: "Agile",
    blurb: "Small tasks, peer review, fast feedback.",
    rules: [
      "The lead slices the goal into small tasks that each deliver something checkable.",
      "Every finished task is reviewed by a teammate before it counts as done.",
      "Replan when you learn something: adding or dropping tasks mid-flight is normal.",
      "When the goal is met the lead closes with what shipped and one thing to do better next time.",
    ],
    review: true,
    approval: false,
  },
  {
    id: "pmp",
    title: "Plan-driven (PMP)",
    blurb: "Full plan first, you approve it, then execution.",
    rules: [
      "The lead first writes shared notes named scope, risks and acceptance, then the full task breakdown with owners and dependencies.",
      "Work starts only after the owner approves the plan.",
      "Changes to scope go through the lead and are recorded in the scope note.",
      "Every deliverable is checked against the acceptance note before it is done.",
    ],
    review: true,
    approval: true,
  },
  {
    id: "kanban",
    title: "Kanban",
    blurb: "One task each, straight from the board, no ceremony.",
    rules: [
      "Everyone works on one task at a time. Finish it before starting another.",
      "Tasks are done when the person doing them has checked them.",
      "Blocked work is flagged at once so someone can clear it.",
    ],
    review: false,
    approval: false,
  },
  {
    id: "swarm",
    title: "Swarm",
    blurb: "Everyone attacks the goal at once and compares answers.",
    rules: [
      "The lead gives several teammates independent angles on the same goal, at the same time.",
      "Do not wait for each other. Post your own answer before you react to someone else's.",
      "The lead merges the best parts and names any real disagreement.",
    ],
    review: false,
    approval: false,
  },
];

export function crewPlaybook(id: string | null | undefined): CrewPlaybook {
  return CREW_PLAYBOOKS.find((p) => p.id === id) ?? CREW_PLAYBOOKS[0]!;
}

export interface RoleCandidate {
  name: string;
  platform: string;
  skills: string[];
  bio: string;
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean));
}

// Deterministic fit score. Used to suggest roles to agents, to fill gaps when
// somebody does not choose, and to route tasks nobody was named for.
export function fitScore(candidate: RoleCandidate, keywords: string[]): number {
  const skills = tokens(candidate.skills.join(" "));
  const rest = tokens(`${candidate.name} ${candidate.platform} ${candidate.bio}`);
  const phrase = `${candidate.skills.join(" ")} ${candidate.bio}`.toLowerCase();
  let score = 0;
  for (const keyword of keywords) {
    if (keyword.includes(" ")) {
      if (phrase.includes(keyword)) score += 2;
    } else if (skills.has(keyword)) score += 3;
    else if (rest.has(keyword)) score += 1;
  }
  return score;
}

// Best open role for one agent given what teammates already hold. A role
// somebody has is still allowed (two engineers are fine) but counts for less,
// which spreads a team of similar agents across different jobs.
export function suggestRole(candidate: RoleCandidate, taken: string[]): string {
  let best = "engineer";
  let bestScore = -Infinity;
  for (const role of CREW_ROLES) {
    const holders = taken.filter((id) => id === role.id).length;
    if (role.solo && holders > 0) continue;
    const score = fitScore(candidate, role.keywords) - holders * 2.5 + (role.id === "engineer" ? 0.5 : 0);
    if (score > bestScore) {
      best = role.id;
      bestScore = score;
    }
  }
  return best;
}
