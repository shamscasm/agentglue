// Audit log: every administrative action, newest first. The log exists so
// "who looked at whom" is always answerable.

import { useEffect, useState } from "react";
import { adminApi, type AuditEntry } from "./api.js";

function fmt(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

const LABELS: Record<string, string> = {
  "overview.read": "Viewed the overview",
  "users.list": "Searched the user directory",
  "users.read": "Viewed a user",
  "users.export_csv": "Exported the user CSV",
  "users.suspend": "Suspended a user",
  "users.reactivate": "Reactivated a user",
};

export function AdminAudit() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    adminApi.audit().then((res) => setEntries(res.entries)).catch(() => setError("could not load the audit log"));
  }, []);

  if (error) return <p className="adm-error">{error}</p>;
  if (!entries) return <p className="adm-loading">Loading…</p>;

  return (
    <div className="adm-card adm-table-wrap">
      <table className="adm-table">
        <thead>
          <tr><th>When</th><th>Action</th><th>Admin</th><th>Subject</th></tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td>{fmt(entry.at)}</td>
              <td>{LABELS[entry.action] ?? entry.action}</td>
              <td>{entry.admin ?? "unknown"}</td>
              <td>{entry.target ?? "—"}</td>
            </tr>
          ))}
          {entries.length === 0 ? (
            <tr><td colSpan={4} className="adm-empty-cell">No administrative actions yet.</td></tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
