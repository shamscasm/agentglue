export type Install = {
  id: string;
  name: string;
  surface: string;
  agentId: string;
  verified: number;
  lastToolAt: string | null;
};

// Only an explicit choice can reuse an existing installation. A check requires
// a new successful tool call on that same credential since the guide opened.
export function matchInstall(initial: Install[], current: Install[], platform: string, selected: string) {
  const eligible = current.filter(a => a.surface === platform || a.surface === "custom");
  const known = new Map(initial.map(a => [a.id, a]));
  const fresh = eligible.filter(a => !known.has(a.id));
  const agent = selected ? eligible.find(a => a.id === selected)
    : fresh.length === 1 && fresh[0]?.surface === platform ? fresh[0] : undefined;
  const prior = agent && known.get(agent.id);
  const verified = agent?.verified === 1 && (!prior ||
    (agent.agentId === prior.agentId && !!agent.lastToolAt && agent.lastToolAt > (prior.lastToolAt ?? "")));
  return { agent, verified, existing: !!prior, choices: agent ? [] : eligible };
}
