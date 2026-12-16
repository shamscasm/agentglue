// Overview: real counts from the hub database, a 30-day signup growth chart,
// the conversion funnel, platform popularity and activation/retention rates.
// Where a number is zero the interface says so plainly.

import { useEffect, useState } from "react";
import { adminApi, type AdminOverview as OverviewData } from "./api.js";

function StatCard({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div className="adm-stat">
      <span className="adm-stat-label">{label}</span>
      <span className="adm-stat-value">{value}</span>
      {sub ? <span className="adm-stat-sub">{sub}</span> : null}
    </div>
  );
}

// Signup growth: a smooth area chart drawn as plain SVG. Zero-filled days
// stay visible as flatline rather than being hidden.
function GrowthChart({ growth }: { growth: { day: string; count: number }[] }) {
  const width = 720;
  const height = 180;
  const pad = { top: 14, right: 10, bottom: 26, left: 34 };
  const max = Math.max(...growth.map((g) => g.count), 1);
  const x = (i: number) => pad.left + (i / Math.max(growth.length - 1, 1)) * (width - pad.left - pad.right);
  const y = (count: number) => pad.top + (1 - count / max) * (height - pad.top - pad.bottom);
  const points = growth.map((g, i) => `${x(i)},${y(g.count)}`);
  const line = `M${points.join(" L")}`;
  const area = `${line} L${x(growth.length - 1)},${height - pad.bottom} L${x(0)},${height - pad.bottom} Z`;
  const ticks = [0, Math.ceil(max / 2), max];
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="adm-chart" role="img" aria-label="Signups per day for the last 30 days">
      <defs>
        <linearGradient id="adm-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="oklch(77% 0.10 274 / 0.45)" />
          <stop offset="100%" stopColor="oklch(77% 0.10 274 / 0.02)" />
        </linearGradient>
      </defs>
      {ticks.map((tick) => (
        <g key={tick}>
          <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="oklch(100% 0 0 / 0.08)" strokeWidth="1" />
          <text x={pad.left - 8} y={y(tick) + 4} textAnchor="end" className="adm-chart-tick">{tick}</text>
        </g>
      ))}
      <path d={area} fill="url(#adm-fill)" />
      <path d={line} fill="none" stroke="oklch(84% 0.085 274)" strokeWidth="2" strokeLinejoin="round" />
      <text x={pad.left} y={height - 8} className="adm-chart-tick">{growth[0]?.day.slice(5) ?? ""}</text>
      <text x={width - pad.right} y={height - 8} textAnchor="end" className="adm-chart-tick">{growth[growth.length - 1]?.day.slice(5) ?? ""}</text>
    </svg>
  );
}

function Funnel({ steps, visitors }: { steps: { step: string; count: number }[]; visitors: { total: number; linked: number } }) {
  const max = Math.max(...steps.map((s) => s.count), 1);
  return (
    <div className="adm-funnel">
      <p className="adm-funnel-note">
        {visitors.total} unique landing visitors, {visitors.linked} linked to a signup. Each row counts only accounts that
        completed every step above it in order.
      </p>
      {steps.map((step, i) => {
        const prev = i > 0 ? steps[i - 1]!.count : null;
        const conversion = prev !== null && prev > 0 ? Math.round((step.count / prev) * 100) : null;
        return (
          <div key={step.step} className="adm-funnel-row">
            <span className="adm-funnel-step">{step.step}</span>
            <div className="adm-funnel-bar-wrap">
              <div className="adm-funnel-bar" style={{ width: `${Math.max((step.count / max) * 100, step.count > 0 ? 2.5 : 0)}%` }} />
            </div>
            <span className="adm-funnel-count">{step.count}</span>
            <span className="adm-funnel-conv">{conversion !== null && step.count > 0 ? `${conversion}%` : ""}</span>
          </div>
        );
      })}
    </div>
  );
}

// Reporting periods anchor to the calendar in UTC on the server; the picker
// here only chooses the growth chart window. Custom ranges use date inputs,
// interpreted as UTC days.
type Preset = "7d" | "30d" | "90d" | "custom";

function presetRange(preset: Exclude<Preset, "custom">): { from: string; to: string } {
  const to = new Date();
  const days = preset === "7d" ? 6 : preset === "30d" ? 29 : 89;
  const from = new Date(to.getTime() - days * 86400_000);
  return { from: from.toISOString(), to: to.toISOString() };
}

export function AdminOverview() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preset, setPreset] = useState<Preset>("30d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (preset === "custom" && (!customFrom || !customTo)) return;
    setLoading(true);
    const range =
      preset === "custom"
        ? { from: new Date(`${customFrom}T00:00:00Z`).toISOString(), to: new Date(`${customTo}T23:59:59Z`).toISOString() }
        : presetRange(preset);
    adminApi
      .overview(range)
      .then((d) => {
        setData(d);
        setLoading(false);
      })
      .catch(() => {
        setError("could not load the overview");
        setLoading(false);
      });
  }, [preset, customFrom, customTo]);

  if (error) return <p className="adm-error">{error}</p>;
  if (!data) return <p className="adm-loading">Loading…</p>;

  const { stats, funnel, onboarding } = data;
  const ob = onboarding.onboarding;

  return (
    <div className="adm-overview">
      <div className="adm-datebar">
        <span className="adm-datebar-label">Reporting window</span>
        {(["7d", "30d", "90d", "custom"] as const).map((p) => (
          <button key={p} type="button" className={`adm-datebtn${preset === p ? " adm-datebtn-active" : ""}`} onClick={() => setPreset(p)}>
            {p === "custom" ? "Custom" : p === "7d" ? "7 days" : p === "30d" ? "30 days" : "90 days"}
          </button>
        ))}
        {preset === "custom" ? (
          <span className="adm-datebar-custom">
            <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} aria-label="From date" />
            <span className="adm-datebar-sep">to</span>
            <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} aria-label="To date" />
          </span>
        ) : null}
        {loading ? <span className="adm-datebar-loading">Refreshing…</span> : null}
      </div>
      <section className="adm-section">
        <h2 className="adm-h2">Registration</h2>
        <div className="adm-stat-grid">
          <StatCard label="Total users" value={stats.users.total} />
          <StatCard label="Signups today" value={stats.users.today} />
          <StatCard label="Signups this week" value={stats.users.week} />
          <StatCard label="Signups this month" value={stats.users.month} />
        </div>
      </section>

      <section className="adm-section">
        <h2 className="adm-h2">
          Signup growth, {stats.range.days} days <span className="adm-h2-sub">{stats.users.inRange} in window</span>
        </h2>
        <div className="adm-card">
          <GrowthChart growth={stats.growth} />
        </div>
      </section>

      <section className="adm-section">
        <h2 className="adm-h2">Activity</h2>
        <div className="adm-stat-grid">
          <StatCard label="Active today" value={stats.activity.dau} />
          <StatCard label="Active this week" value={stats.activity.wau} />
          <StatCard label="Active this month" value={stats.activity.mau} />
          <StatCard
            label="Connection rate"
            value={`${Math.round(stats.connection.rate * 100)}%`}
            sub={`${stats.connection.connected} of ${stats.connection.total} connected an agent`}
          />
          <StatCard
            label="Activation rate"
            value={`${Math.round(stats.activation.rate * 100)}%`}
            sub={`${stats.activation.activated} of ${stats.activation.total} completed cross-agent work`}
          />
          <StatCard
            label="Week retention"
            value={`${Math.round(stats.retention.rate * 100)}%`}
            sub={`${stats.retention.retained} of ${stats.retention.eligible} accounts older than a week`}
          />
        </div>
      </section>

      <section className="adm-section">
        <h2 className="adm-h2">Conversion funnel</h2>
        <div className="adm-card">
          <Funnel steps={funnel.steps} visitors={funnel.visitors} />
        </div>
      </section>

      <div className="adm-two-col">
        <section className="adm-section">
          <h2 className="adm-h2">Product</h2>
          <div className="adm-stat-grid">
            <StatCard label="Workspaces" value={stats.workspaces} />
            <StatCard label="Connected agents" value={stats.agents} />
            <StatCard label="Messages exchanged" value={stats.messages} />
            <StatCard label="Missions created" value={stats.missions.created} />
            <StatCard label="Missions completed" value={stats.missions.completed} />
          </div>
        </section>

        <section className="adm-section">
          <h2 className="adm-h2">Platforms in use</h2>
          <div className="adm-card">
            {stats.platforms.length === 0 ? (
              <p className="adm-empty">No agents connected yet.</p>
            ) : (
              <div className="adm-platforms">
                {stats.platforms.map((p) => (
                  <div key={p.platform} className="adm-platform-row">
                    <span>{p.platform}</span>
                    <span className="adm-platform-count">{p.count}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <h2 className="adm-h2" style={{ marginTop: 28 }}>Connection failures by platform</h2>
          <div className="adm-card">
            {onboarding.connectionFailures.length === 0 ? (
              <p className="adm-empty">No failed connections recorded.</p>
            ) : (
              <div className="adm-platforms">
                {onboarding.connectionFailures.map((f) => (
                  <div key={f.platform} className="adm-platform-row">
                    <span>{f.platform}</span>
                    <span className="adm-platform-count">{f.count}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <h2 className="adm-h2" style={{ marginTop: 28 }}>Onboarding outcome</h2>
          <div className="adm-card">
            <div className="adm-platforms">
              {(["completed", "stalled", "skipped"] as const).map((state) => (
                <div key={state} className="adm-platform-row">
                  <span>{state === "completed" ? "Completed" : state === "stalled" ? "Stalled partway" : "Skipped"}</span>
                  <span className="adm-platform-count">{ob[state] ?? 0}</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
