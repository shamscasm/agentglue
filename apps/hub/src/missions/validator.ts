// Result contract validation. A submitted artifact either satisfies its
// declared contract or returns one targeted repair reason. comparison.v1 is
// the researched-comparison shape from the release demo: exactly three
// distinct option rows with names, source URLs, observation dates and
// explicit assertions. A link alone is not verification.

export interface ValidationResult {
  ok: boolean;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function validateArtifact(contract: string | undefined, payload: unknown): ValidationResult {
  if (!contract) {
    // no declared contract: any structured object passes, but never a bare string
    return isRecord(payload) ? { ok: true } : { ok: false, reason: "the result must be a structured object" };
  }
  if (contract === "text.v1") {
    return isRecord(payload) && typeof payload.text === "string" && payload.text.trim()
      ? { ok: true }
      : { ok: false, reason: "return an object with a nonempty text field" };
  }
  if (contract === "comparison.v1") return validateComparisonV1(payload);
  if (contract === "recommendation.v1") return validateRecommendationV1(payload);
  if (contract.endsWith(".v1")) {
    return isRecord(payload) ? { ok: true } : { ok: false, reason: "the result must be a structured object" };
  }
  return { ok: false, reason: `unknown contract ${contract}` };
}

function validateComparisonV1(payload: unknown): ValidationResult {
  if (!isRecord(payload)) return { ok: false, reason: "comparison must be a structured object" };
  const rows = payload.rows;
  if (!Array.isArray(rows)) return { ok: false, reason: "comparison needs a rows array" };
  if (rows.length !== 3) return { ok: false, reason: `exactly three option rows are required; got ${rows.length}` };
  const domains = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row)) return { ok: false, reason: `row ${index + 1} is not an object` };
    if (typeof row.name !== "string" || !row.name.trim()) return { ok: false, reason: `row ${index + 1} needs a name` };
    if (!safeUrl(row.sourceUrl)) return { ok: false, reason: `row ${index + 1} needs a valid http or https source URL` };
    if (typeof row.observedAt !== "string" || !row.observedAt) return { ok: false, reason: `row ${index + 1} needs an observation date` };
    if (typeof row.assertion !== "string" || !row.assertion.trim()) return { ok: false, reason: `row ${index + 1} needs a supported assertion` };
    try {
      const domain = new URL(row.sourceUrl as string).hostname;
      if (domains.has(domain)) return { ok: false, reason: `rows share the domain ${domain}; duplicates are not distinct products` };
      domains.add(domain);
    } catch {
      return { ok: false, reason: `row ${index + 1} source URL did not parse` };
    }
  }
  if (!isRecord(payload.limitations) && typeof payload.limitations !== "string") {
    return { ok: false, reason: "state the limitations of this comparison" };
  }
  return { ok: true };
}

function validateRecommendationV1(payload: unknown): ValidationResult {
  if (!isRecord(payload)) return { ok: false, reason: "recommendation must be a structured object" };
  if (typeof payload.choice !== "string" || !payload.choice.trim()) return { ok: false, reason: "name the recommended option" };
  if (typeof payload.reasons !== "string" || !payload.reasons.trim()) return { ok: false, reason: "state the reasons" };
  if (!Array.isArray(payload.verifiedClaims)) return { ok: false, reason: "list which claims were verified against sources" };
  if (typeof payload.inputVersion !== "number") return { ok: false, reason: "link the exact input version checked" };
  return { ok: true };
}
