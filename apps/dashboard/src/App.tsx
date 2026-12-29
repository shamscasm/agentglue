import { useEffect, useMemo, useState } from "react";
import { v2, type CloudSession } from "./v2/api.js";
import { Shell } from "./v2/Shell.js";
import { Landing2 } from "./components/Landing2.js";
import { Integrations } from "./components/Integrations.js";
import { Admin } from "./admin/Admin.js";
import { SignIn } from "./components/SignIn.js";
import { CreateWorkspace } from "./components/CreateWorkspace.js";
import { JoinPage } from "./team/Invite.js";
import "./shell.css";
import "./team/team.css";

// Entry routing. Cloud accounts bootstrap from the session cookie; legacy
// owner-key links and stored keys still open the same workspace shell, so no
// existing user loses access during migration. The server redirects signed-in
// users to /w/:wid, which this router treats as a workspace hint.

const STORAGE_KEY = "agentglue.session";

type LegacySession = { workspaceId: string; ownerKey: string };
type Boot =
  | { kind: "loading" }
  | { kind: "landing" }
  | { kind: "legacy" }
  | { kind: "legacy-create" }
  | { kind: "shell"; session: CloudSession | null; legacy: LegacySession | null; workspaceId: string | null };

function readHashSession(): LegacySession | null {
  const match = window.location.hash.match(/^#\/ws\/([^/]+)\/key\/([^/]+)$/);
  if (!match) return null;
  return { workspaceId: decodeURIComponent(match[1] ?? ""), ownerKey: decodeURIComponent(match[2] ?? "") };
}

function readStoredSession(): LegacySession | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LegacySession>;
    if (!parsed.workspaceId || !parsed.ownerKey) return null;
    return { workspaceId: parsed.workspaceId, ownerKey: parsed.ownerKey };
  } catch {
    return null;
  }
}

function writeStoredSession(session: LegacySession | null) {
  if (!session) {
    window.localStorage.removeItem(STORAGE_KEY);
    return;
  }
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

function workspaceHintFromPath(): string | null {
  const match = window.location.pathname.match(/^\/w\/([^/]+)/);
  return match ? decodeURIComponent(match[1] ?? "") : null;
}

function integrationPath(): { directory: boolean; detailId: string | null } {
  const detail = window.location.pathname.match(/^\/integrations\/([^/]+)\/?$/);
  if (detail) return { directory: true, detailId: decodeURIComponent(detail[1] ?? "") };
  if (window.location.pathname === "/integrations" || window.location.pathname === "/integrations/") return { directory: true, detailId: null };
  return { directory: false, detailId: null };
}

export default function App() {
  const [boot, setBoot] = useState<Boot>({ kind: "loading" });
  const directory = integrationPath();

  useEffect(() => {
    void (async () => {
      // a sign-in link with an owner key wins first: it is an explicit action
      const fromHash = readHashSession();
      if (fromHash) {
        writeStoredSession(fromHash);
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
        setBoot({ kind: "shell", session: null, legacy: fromHash, workspaceId: fromHash.workspaceId });
        return;
      }
      // cloud session cookie
      try {
        const session = await v2.session();
        setBoot({
          kind: "shell",
          session,
          legacy: null,
          workspaceId: workspaceHintFromPath() ?? session.resumeTo?.match(/^\/w\/([^/]+)/)?.[1] ?? session.workspaces[0]?.id ?? null,
        });
        return;
      } catch {
        // not signed in with a cloud account
      }
      // legacy stored key
      const stored = readStoredSession();
      if (stored) {
        setBoot({ kind: "shell", session: null, legacy: stored, workspaceId: stored.workspaceId });
        return;
      }
      // an oauth consent redirect interrupted by sign-in: the server sent us
      // here with signin=required and the return_to pointing back at the
      // authorize url. starting sign-in immediately is the whole point of
      // the round trip; losing it would strand connector installations.
      const params = new URLSearchParams(window.location.search);
      if (params.get("signin") === "required" && params.get("return_to")) {
        const { startGoogleSignIn } = await import("./v2/signin.js");
        startGoogleSignIn(params.get("return_to") ?? undefined);
        return;
      }
      setBoot({ kind: "landing" });
    })();
  }, []);

  const signOut = useMemo(
    () => () => {
      writeStoredSession(null);
      setBoot({ kind: "landing" });
    },
    [],
  );

  // the integration directory is public for everyone, signed in or not
  if (directory.directory) {
    return <Integrations detailId={directory.detailId} />;
  }

  if (window.location.pathname === "/join") return <JoinPage />;

  // platform admin: authorization is decided server-side; the shell probes
  // and renders a not-found for everyone else
  if (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")) {
    return <Admin />;
  }

  switch (boot.kind) {
    case "loading":
      return (
        <div className="v2-shell">
          <img className="v2-sky" alt="" src="/photos/agentglue-sky.png" />
          <div className="v2-scrim" />
        </div>
      );
    case "shell":
      return (
        <Shell
          session={boot.session}
          legacyKey={boot.legacy?.ownerKey ?? null}
          initialWorkspaceId={boot.workspaceId}
          onSignOut={signOut}
        />
      );
    case "legacy":
      return (
        <SignIn
          onBack={() => setBoot({ kind: "landing" })}
          onCreate={() => setBoot({ kind: "legacy-create" })}
          onSignedIn={(session) => {
            writeStoredSession(session);
            setBoot({ kind: "shell", session: null, legacy: session, workspaceId: session.workspaceId });
          }}
        />
      );
    case "legacy-create":
      return (
        <CreateWorkspace
          onBack={() => setBoot({ kind: "legacy" })}
          onCreated={(session) => {
            writeStoredSession(session);
            setBoot({ kind: "shell", session: null, legacy: session, workspaceId: session.workspaceId });
          }}
        />
      );
    default:
      return <Landing2 onLegacyAccess={() => setBoot({ kind: "legacy" })} />;
  }
}
