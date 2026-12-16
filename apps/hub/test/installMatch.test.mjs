import { describe, it, expect } from "vitest";
import { matchInstall } from "../../dashboard/src/v2/installMatch.ts";

const old = { name: "Muse", agentId: "one", id: "old", surface: "muse", verified: 1, lastToolAt: "2026-01-01T00:00:00.000Z" };
const called = { ...old, lastToolAt: "2026-01-01T00:00:01.000Z" };
describe("connector guide", () => {
  it("requires a new success on the selected existing credential", () => {
    expect(matchInstall([old], [called], "muse", "").verified).toBe(false);
    expect(matchInstall([old], [old], "muse", "old").verified).toBe(false);
    expect(matchInstall([old], [called], "muse", "old").verified).toBe(true);
    expect(matchInstall([old], [{ ...called, verified: 0 }], "muse", "old").verified).toBe(false);
    expect(matchInstall([old], [called], "chatgpt", "old").verified).toBe(false);
  });
  it("does not silently swap an existing selection after rotation or deletion", () => {
    const next = { ...called, id: "new" };
    expect(matchInstall([old], [], "muse", "old").verified).toBe(false);
    expect(matchInstall([old], [next], "muse", "old").verified).toBe(false);
    expect(matchInstall([old], [next], "muse", "").verified).toBe(true);
  });
  it("asks which agent when client identity is ambiguous", () => {
    const custom = { ...old, id: "custom", surface: "custom" };
    expect(matchInstall([], [custom], "muse", "").verified).toBe(false);
    expect(matchInstall([], [custom, old], "muse", "").choices).toHaveLength(2);
    expect(matchInstall([], [custom, old], "muse", "custom").verified).toBe(true);
  });
});
