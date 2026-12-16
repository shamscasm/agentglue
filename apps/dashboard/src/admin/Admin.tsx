// Platform admin shell. Gates on the server-side admin session probe; anyone
// without the allowlisted verified email sees the same not-found the hub
// returns, never an hint that the surface exists.

import { useEffect, useState } from "react";
import { adminApi } from "./api.js";
import { AdminOverview } from "./Overview.js";
import { AdminUsers } from "./Users.js";
import { AdminAudit } from "./Audit.js";
import "./admin.css";

type Boot = { kind: "loading" } | { kind: "denied" } | { kind: "ready"; email: string };
type Tab = "overview" | "users" | "audit";

export function Admin() {
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });
  const [tab, setTab] = useState<Tab>("overview");

  useEffect(() => {
    document.title = "AgentGlue platform admin";
    adminApi
      .session()
      .then((res) => setBoot({ kind: "ready", email: res.admin.email }))
      .catch(() => setBoot({ kind: "denied" }));
  }, []);

  if (boot.kind === "loading") {
    return (
      <div className="adm">
        <div className="lp-sky" aria-hidden="true" />
      </div>
    );
  }

  if (boot.kind === "denied") {
    return (
      <div className="adm">
        <div className="lp-sky" aria-hidden="true" />
        <div className="adm-denied">
          <img src="/logo-mark.png" alt="" width="40" height="40" />
          <h1>Page not found</h1>
          <p>This page does not exist.</p>
          <a href="/">Back to agentglue</a>
        </div>
      </div>
    );
  }

  return (
    <div className="adm">
      <div className="lp-sky" aria-hidden="true" />
      <header className="adm-top">
        <a className="adm-brand" href="/admin">
          <img src="/logo-mark.png" alt="" />
          <span>agentglue</span>
          <span className="adm-badge">platform admin</span>
        </a>
        <nav className="adm-tabs">
          {(["overview", "users", "audit"] as Tab[]).map((t) => (
            <button key={t} className={`adm-tab ${tab === t ? "on" : ""}`} onClick={() => setTab(t)}>
              {t === "overview" ? "Overview" : t === "users" ? "Users" : "Audit log"}
            </button>
          ))}
        </nav>
        <span className="adm-email">{boot.email}</span>
      </header>
      <main className="adm-main">
        {tab === "overview" ? <AdminOverview /> : tab === "users" ? <AdminUsers /> : <AdminAudit />}
      </main>
    </div>
  );
}
