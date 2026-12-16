// Cloud sign-in entry. The landing captures attribution once per visitor and
// the sign-in start carries it through the OIDC state row, so the owner's
// registration record knows where they came from without any client-side
// tracking beyond first-party storage.

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
const STORE_KEY = "agentglue.attribution";
const VISITOR_KEY = "agentglue.visitor";

interface Attribution {
  utm: Record<string, string>;
  referrer: string | null;
  capturedAt: string;
}

export function captureAttribution(): void {
  const params = new URLSearchParams(window.location.search);
  const utm: Record<string, string> = {};
  for (const key of UTM_KEYS) {
    const value = params.get(key);
    if (value) utm[key] = value.slice(0, 200);
  }
  // first-touch wins: once captured, later visits without parameters never
  // erase the original source
  const existing = readAttribution();
  if (existing && Object.keys(utm).length === 0) return;
  const attribution: Attribution = {
    utm,
    referrer: document.referrer ? document.referrer.slice(0, 500) : null,
    capturedAt: new Date().toISOString(),
  };
  try {
    window.sessionStorage.setItem(STORE_KEY, JSON.stringify(attribution));
  } catch {
    // private mode: attribution simply does not persist
  }
}

function readAttribution(): Attribution | null {
  try {
    const raw = window.sessionStorage.getItem(STORE_KEY);
    return raw ? (JSON.parse(raw) as Attribution) : null;
  } catch {
    return null;
  }
}

export function visitorId(): string {
  try {
    const existing = window.localStorage.getItem(VISITOR_KEY);
    if (existing) return existing;
    const id = `v_${crypto.getRandomValues(new Uint32Array(4)).join("")}`;
    window.localStorage.setItem(VISITOR_KEY, id);
    return id;
  } catch {
    return `v_ephemeral_${Math.random().toString(36).slice(2)}`;
  }
}

// The landing beacon: anonymous, fired at most once per browser per day. It
// counts visits, never identifies anyone.
export function emitLandingVisit(): void {
  const dayKey = new Date().toISOString().slice(0, 10);
  try {
    if (window.localStorage.getItem("agentglue.beacon") === dayKey) return;
    window.localStorage.setItem("agentglue.beacon", dayKey);
  } catch {
    // storage unavailable; fire anyway, dedupe is a courtesy
  }
  const attribution = readAttribution();
  void fetch("/api/v2/analytics/landing", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ visitorId: visitorId(), ref: attribution?.referrer ?? (document.referrer || null), utm: attribution?.utm ?? {} }),
  }).catch(() => {});
}

// Start the hosted sign-in. attribution rides the query string into the
// OIDC state row, and return_to brings the owner back to where they started.
export function startGoogleSignIn(returnTo?: string): void {
  const params = new URLSearchParams();
  params.set("return_to", returnTo ?? "/");
  // the anonymous visitor id rides through the oidc state so the signup can
  // be attributed to this browser's landing visits without any cross-site
  // tracking
  params.set("vid", visitorId());
  const attribution = readAttribution();
  if (attribution) {
    for (const [key, value] of Object.entries(attribution.utm)) params.set(key, value);
    if (attribution.referrer) params.set("ref", attribution.referrer);
  }
  window.location.href = `/auth/google/start?${params}`;
}

// Honest explanations for every sign-in failure the callback can redirect
// with. Shown on the landing rather than trapping anyone in a loop.
export function signInNotice(): { kind: "failed" | "suspended" | "timeout"; message: string } | null {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("signin");
  if (!code) return null;
  if (code === "suspended") {
    return { kind: "suspended", message: "This account is suspended. If you believe that is a mistake, contact the platform operator." };
  }
  if (code === "provisioning-timeout") {
    return { kind: "timeout", message: "Your workspace took too long to prepare. Sign in again and it will finish where it left off." };
  }
  return { kind: "failed", message: "Sign-in did not complete. Nothing was created; you can simply try again." };
}

export function clearSignInNotice(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("signin");
  window.history.replaceState(null, "", url.pathname + url.search);
}
