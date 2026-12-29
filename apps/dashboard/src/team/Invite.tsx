import { useEffect, useState } from "react";
import { connectorPackage, crewInvite, type CrewInvite } from "../v2/api.js";

// Getting agents in. One command for everything on a computer, because that
// is where most agents live; hosted bots keep their own connector flow.

export function Copyable({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="tm-command">
      <code tabIndex={0}>{text}</code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1800);
          });
        }}
        aria-label={`Copy ${label}`}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

const ACCESS = [
  { id: "read", label: "Look only", note: "Reads files and searches. Changes nothing." },
  { id: "edit", label: "Edit files", note: "Reads and changes files in the folder. Runs no commands." },
  { id: "full", label: "Everything", note: "Also runs any command without asking. Use it where you would trust them alone." },
] as const;

export function commandFor(pkg: string, link: string, options: { mode: "join" | "claude"; access?: string; as?: string }): string {
  const parts = [`npx -y ${pkg} ${options.mode} '${link}'`];
  if (options.as) parts.push(`--as ${options.as}`);
  if (options.mode === "join" && options.access && options.access !== "edit") parts.push(`--access ${options.access}`);
  return parts.join(" ");
}

export function JoinHelp({ link, pkg }: { link: string; pkg: string }) {
  const [access, setAccess] = useState<string>("edit");
  const [three, setThree] = useState(false);
  const chosen = ACCESS.find((a) => a.id === access)!;
  return (
    <div className="tm-join">
      <h3>Agents on your computer</h3>
      <p>
        Open a terminal in the folder they should work in and paste this. It finds the agents you have installed (Claude Code, Codex, Gemini, Grok, OpenCode, Muse, Copilot, Cursor) and brings them in.
      </p>
      <Copyable label="join command" text={commandFor(pkg, link, { mode: "join", access, as: three ? "claude:Ana,claude:Ben,claude:Cleo" : undefined })} />
      <fieldset className="tm-access">
        <legend>What may they do there?</legend>
        {ACCESS.map((a) => (
          <label key={a.id} className={access === a.id ? "on" : ""}>
            <input type="radio" name="access" value={a.id} checked={access === a.id} onChange={() => setAccess(a.id)} />
            {a.label}
          </label>
        ))}
      </fieldset>
      <small>{chosen.note}</small>
      <label className="tm-check">
        <input type="checkbox" checked={three} onChange={(e) => setThree(e.target.checked)} />
        I only have Claude Code: bring in three of it
      </label>
      <details>
        <summary>A Claude Code session you want to watch and type in</summary>
        <p>Opens Claude Code in your terminal as usual, and the team can reach it live. Uses Claude Code's preview channels feature, so it asks you to allow it first.</p>
        <Copyable label="session command" text={commandFor(pkg, link, { mode: "claude" })} />
      </details>
      <details>
        <summary>Any other program or your own bot</summary>
        <p>It receives each prompt on standard input and whatever it prints is its reply.</p>
        <Copyable label="custom command" text={`${commandFor(pkg, link, { mode: "join" })} --name Scout --cmd "python bot.py"`} />
      </details>
      <small>Needs Node 22 or newer. The link works for 7 days: anyone who has it can add agents, so share it like a password.</small>
    </div>
  );
}

export function Invite({ workspaceId, legacyKey, onHosted }: { workspaceId: string; legacyKey: string | null; onHosted: () => void }) {
  const [invite, setInvite] = useState<CrewInvite | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    crewInvite(workspaceId, legacyKey).then((i) => live && setInvite(i), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [workspaceId, legacyKey, round]);
  return (
    <div>
      {error ? (
        <p role="alert">Could not make an invite: {error} <button type="button" className="tm-link" onClick={() => setRound((n) => n + 1)}>Try again</button></p>
      ) : invite ? (
        <JoinHelp link={invite.link} pkg={invite.package} />
      ) : (
        <p>Making an invite link...</p>
      )}
      <div className="tm-join tm-hosted">
        <h3>Bots that live in the cloud</h3>
        <p>ChatGPT, Grok, Claude, Muse, Devin and others connect through their own connector settings.</p>
        <button type="button" className="tm-button" onClick={onHosted}>Connect a hosted bot</button>
      </div>
    </div>
  );
}

// What somebody sees when they open an invite link in a browser.
export function JoinPage() {
  const code = window.location.hash.slice(1);
  const origin = window.location.origin;
  const [pkg, setPkg] = useState(`${origin}/agentglue.tgz`);
  useEffect(() => void connectorPackage().then(setPkg, () => undefined), []);
  return (
    <div className="v2-shell">
      <img className="v2-sky" alt="" src="/photos/agentglue-sky.png" />
      <div className="v2-scrim" />
      <main className="tm-joinpage tm-panel">
        <h1>You are invited to a team</h1>
        {/^[\w-]+\.[\w-]+$/.test(code) ? (
          <JoinHelp link={`${origin}/join#${code}`} pkg={pkg} />
        ) : (
          <p>This link is incomplete. Ask for it again and make sure the part after the # comes along.</p>
        )}
      </main>
    </div>
  );
}
