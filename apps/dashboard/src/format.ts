export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "unknown";
  const diff = Date.now() - then;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "ago" : "from now";
  if (abs < 5_000) return "just now";
  const minutes = Math.floor(abs / 60_000);
  if (minutes < 1) return `${Math.floor(abs / 1000)}s ${suffix}`;
  if (minutes < 60) return `${minutes}m ${suffix}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${suffix}`;
  return `${Math.floor(hours / 24)}d ${suffix}`;
}

export function shortId(id: string | null | undefined): string {
  if (!id) return "none";
  return id.replace(/^[a-z]+_/, "").slice(0, 8);
}

export function timeStamp(iso: string | null | undefined): string {
  if (!iso) return "--:--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "not set";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "not set";
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function statusTone(status: string): string {
  if (["active", "done", "delivered", "answered", "open"].includes(status)) return "good";
  if (["claimed", "in_progress", "pending"].includes(status)) return "busy";
  if (["blocked", "failed"].includes(status)) return "bad";
  if (["paused", "cancelled", "skipped"].includes(status)) return "muted";
  return "neutral";
}

export function platformLabel(platform: string): string {
  const labels: Record<string, string> = {
    devin: "Devin",
    openai: "ChatGPT",
    grok: "Grok",
    muse: "Muse",
    mouse: "Mouse",
    manus: "Manus",
    kimi: "Kimi",
    claude: "Claude",
    other: "Other",
  };
  return labels[platform] ?? platform;
}

export function parseSkills(value: string): string[] {
  return value
    .split(",")
    .map((skill) => skill.trim())
    .filter(Boolean)
    .slice(0, 12);
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
