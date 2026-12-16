// User management: searchable, sortable, filterable directory with a detail
// view per account. Suspension and reactivation confirm before acting, and
// the CSV export matches the visible directory fields exactly.

import { useCallback, useEffect, useState } from "react";
import { adminApi, type AdminUserDetail, type AdminUserRow } from "./api.js";

function fmt(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtDate(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function Avatar({ picture, name }: { picture: string | null; name: string | null }) {
  if (picture) return <img className="adm-avatar" src={picture} alt="" referrerPolicy="no-referrer" />;
  return <span className="adm-avatar adm-avatar-fallback">{(name ?? "?").slice(0, 1).toUpperCase()}</span>;
}

function UserDetail({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<AdminUserDetail | null>(null);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    adminApi.user(id).then(setDetail).catch(() => setError("could not load this user"));
  }, [id]);
  useEffect(load, [load]);

  async function suspend() {
    const reason = window.prompt("Reason for suspension (visible in the audit log):", "");
    if (reason === null) return;
    setActing(true);
    try {
      await adminApi.suspend(id, reason);
      load();
      onChanged();
    } finally {
      setActing(false);
    }
  }

  async function reactivate() {
    setActing(true);
    try {
      await adminApi.reactivate(id);
      load();
      onChanged();
    } finally {
      setActing(false);
    }
  }

  if (error) return <div className="adm-detail"><p className="adm-error">{error}</p><button className="adm-btn" onClick={onClose}>Back</button></div>;
  if (!detail) return <div className="adm-detail"><p className="adm-loading">Loading…</p></div>;

  const { owner } = detail;
  return (
    <div className="adm-detail">
      <button className="adm-back" onClick={onClose}>← All users</button>
      <div className="adm-detail-head">
        <Avatar picture={owner.picture} name={owner.full_name ?? owner.email} />
        <div>
          <h2 className="adm-detail-name">{owner.full_name ?? "No name on file"}</h2>
          <p className="adm-detail-email">{owner.email ?? "no email"}</p>
        </div>
        <span className={`adm-status ${owner.status === "active" ? "adm-status-active" : "adm-status-suspended"}`}>
          {owner.status}
        </span>
      </div>

      <div className="adm-detail-grid">
        <div className="adm-card">
          <h3 className="adm-h3">Account</h3>
          <dl className="adm-dl">
            <dt>Provider</dt><dd>{owner.provider ?? "unknown"}</dd>
            <dt>Email verified</dt><dd>{owner.email_verified ? "yes" : "no"}</dd>
            <dt>Signed up</dt><dd>{fmtDate(owner.created_at)}</dd>
            <dt>Last login</dt><dd>{fmt(owner.last_login_at)}</dd>
            <dt>Last active</dt><dd>{fmt(owner.last_active_at)}</dd>
            {owner.referrer ? (<><dt>Referrer</dt><dd className="adm-truncate">{owner.referrer}</dd></>) : null}
            {owner.utm && Object.keys(owner.utm).length > 0 ? (
              <><dt>Attribution</dt><dd>{Object.entries(owner.utm).map(([k, v]) => `${k.replace("utm_", "")}: ${v}`).join(", ")}</dd></>
            ) : null}
            {owner.status === "suspended" && owner.suspended_at ? (
              <><dt>Suspended</dt><dd>{fmt(owner.suspended_at)}{owner.suspension_reason ? ` — ${owner.suspension_reason}` : ""}</dd></>
            ) : null}
          </dl>
          <div className="adm-detail-actions">
            {owner.status === "active" ? (
              <button className="adm-btn adm-btn-danger" disabled={acting} onClick={suspend}>Suspend account</button>
            ) : (
              <button className="adm-btn" disabled={acting} onClick={reactivate}>Reactivate account</button>
            )}
          </div>
        </div>

        <div className="adm-card">
          <h3 className="adm-h3">Workspaces ({detail.workspaces.length})</h3>
          {detail.workspaces.length === 0 ? <p className="adm-empty">None.</p> : (
            <div className="adm-ws-list">
              {detail.workspaces.map((ws) => (
                <div key={ws.id} className="adm-ws-row">
                  <span className="adm-ws-name">{ws.name}</span>
                  <span className="adm-ws-stats">{ws.agents} agents · {ws.missions_completed}/{ws.missions} missions done</span>
                </div>
              ))}
            </div>
          )}
          <h3 className="adm-h3" style={{ marginTop: 20 }}>Agent platforms</h3>
          {detail.platforms.length === 0 ? <p className="adm-empty">No agents connected.</p> : (
            <div className="adm-platforms">
              {detail.platforms.map((p) => (
                <div key={p.platform} className="adm-platform-row">
                  <span>{p.platform}</span>
                  <span className="adm-platform-count">{p.count}</span>
                </div>
              ))}
            </div>
          )}
          <h3 className="adm-h3" style={{ marginTop: 20 }}>Onboarding</h3>
          {detail.onboarding.length === 0 ? <p className="adm-empty">No onboarding record.</p> : (
            <div className="adm-platforms">
              {detail.onboarding.map((ob) => (
                <div key={ob.workspaceId} className="adm-platform-row">
                  <span>{ob.completedAt ? "Completed" : ob.dismissedAt ? "Skipped" : "Not finished"}</span>
                  <span className="adm-platform-count">{fmt(ob.completedAt ?? ob.dismissedAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="adm-card">
        <h3 className="adm-h3">Recent activity</h3>
        {detail.recentEvents.length === 0 ? <p className="adm-empty">No events recorded yet.</p> : (
          <table className="adm-table">
            <thead><tr><th>Event</th><th>When</th></tr></thead>
            <tbody>
              {detail.recentEvents.map((event, i) => (
                <tr key={i}><td>{event.event.replaceAll("_", " ")}</td><td>{fmt(event.at)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export function AdminUsers() {
  const [rows, setRows] = useState<AdminUserRow[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState("created");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    adminApi
      .users({ search: search || undefined, status: status || undefined, sort, dir, limit: 200 })
      .then((res) => { setRows(res.users); setTotal(res.total); })
      .catch(() => setError("could not load users"));
  }, [search, status, sort, dir]);

  useEffect(() => {
    const timer = window.setTimeout(load, search ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, search]);

  if (selected) {
    return <UserDetail id={selected} onClose={() => setSelected(null)} onChanged={load} />;
  }

  function toggleSort(column: string) {
    if (sort === column) setDir(dir === "asc" ? "desc" : "asc");
    else { setSort(column); setDir("desc"); }
  }

  const sortMark = (column: string) => (sort === column ? (dir === "asc" ? " ↑" : " ↓") : "");

  return (
    <div>
      <div className="adm-toolbar">
        <input
          className="adm-search"
          placeholder="Search name or email"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select className="adm-select" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          <option value="active">Active</option>
          <option value="suspended">Suspended</option>
        </select>
        <a className="adm-btn" href="/api/admin/users.csv" download>Export CSV</a>
        <span className="adm-total">{total} {total === 1 ? "user" : "users"}</span>
      </div>
      {error ? <p className="adm-error">{error}</p> : null}
      <div className="adm-card adm-table-wrap">
        <table className="adm-table">
          <thead>
            <tr>
              <th></th>
              <th><button className="adm-th" onClick={() => toggleSort("email")}>Email{sortMark("email")}</button></th>
              <th><button className="adm-th" onClick={() => toggleSort("name")}>Name{sortMark("name")}</button></th>
              <th>Provider</th>
              <th><button className="adm-th" onClick={() => toggleSort("created")}>Signed up{sortMark("created")}</button></th>
              <th><button className="adm-th" onClick={() => toggleSort("active")}>Last active{sortMark("active")}</button></th>
              <th>Workspaces</th>
              <th>Agents</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="adm-row" onClick={() => setSelected(row.id)}>
                <td><Avatar picture={row.picture} name={row.full_name ?? row.email} /></td>
                <td>{row.email ?? "—"}</td>
                <td>{row.full_name ?? "—"}</td>
                <td>{row.provider ?? "—"}</td>
                <td>{fmtDate(row.created_at)}</td>
                <td>{fmt(row.last_active_at)}</td>
                <td>{row.workspace_count}</td>
                <td>{row.agent_count}</td>
                <td>
                  <span className={`adm-status ${row.status === "active" ? "adm-status-active" : "adm-status-suspended"}`}>{row.status}</span>
                </td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr><td colSpan={9} className="adm-empty-cell">No users match.</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
