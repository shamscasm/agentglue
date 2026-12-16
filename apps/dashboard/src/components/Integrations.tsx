import { useMemo, useState } from "react";
import { RECIPES, type Recipe } from "@agentglue/protocol";

// The integration directory. Public, searchable, honest: every capability
// claim comes straight from the same registry the connection wizard and the
// public API serve, so the marketing surface can never drift ahead of what
// the product actually does. Nothing here is invented; manual means manual.

function statusLabel(status: Recipe["status"]): string {
  switch (status) {
    case "available":
      return "Available";
    case "experimental":
      return "Experimental";
    case "manual-only":
      return "Manual pickup";
    case "planned":
      return "Planned";
  }
}

function statusClass(status: Recipe["status"]): string {
  switch (status) {
    case "available":
      return "lp-status-available";
    case "experimental":
      return "lp-status-experimental";
    default:
      return "lp-status-manual";
  }
}

function deliveryLabel(candidate: string): string {
  switch (candidate) {
    case "push-events":
      return "automatic delivery where the platform supports events";
    case "push-socket":
      return "automatic delivery over the agent socket";
    case "webhook":
      return "webhook delivery for self-hosted runtimes";
    case "scheduled-poll":
      return "scheduled check-ins you control";
    case "next-turn":
      return "pickup inside your next session";
    case "manual-pickup":
      return "the agent picks up work when you ask it to";
    default:
      return candidate;
  }
}

function sentence(text: string): string {
  return text.length ? text[0]!.toUpperCase() + text.slice(1) : text;
}

function Monogram({ label }: { label: string }) {
  return (
    <span className="lp-monogram" aria-hidden="true">
      {label.slice(0, 1)}
    </span>
  );
}

function Icon({ recipe }: { recipe: Recipe }) {
  const [broken, setBroken] = useState(false);
  if (broken || !recipe.icon) return <Monogram label={recipe.label} />;
  return <img src={`/platforms/${recipe.icon}.png`} alt="" onError={() => setBroken(true)} />;
}

export function Integrations({ detailId }: { detailId: string | null }) {
  const [query, setQuery] = useState("");
  const recipes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return RECIPES;
    return RECIPES.filter((r) => `${r.label} ${r.platform} ${r.surface}`.toLowerCase().includes(q));
  }, [query]);

  if (detailId) {
    const recipe = RECIPES.find((r) => r.id === detailId || r.platform === detailId);
    if (!recipe) {
      return (
        <DirectoryFrame>
          <p>
            No integration by that name. <a href="/integrations">Browse the directory</a>.
          </p>
        </DirectoryFrame>
      );
    }
    return (
      <DirectoryFrame>
        <a href="/integrations" className="ig-back">
          ← All integrations
        </a>
        <div className="ig-detail">
          <div className="ig-detail-head">
            <Icon recipe={recipe} />
            <div>
              <h1>{recipe.label}</h1>
              <span className={`lp-status ${statusClass(recipe.status)}`}>{statusLabel(recipe.status)}</span>
            </div>
          </div>

          <h3>What it enables</h3>
          <p>{sentence(recipe.permissionCopy)}</p>

          <h3>How work reaches it</h3>
          <ul>
            {recipe.deliveryCandidates.map((candidate) => (
              <li key={candidate}>{deliveryLabel(candidate)}</li>
            ))}
          </ul>

          <h3>Connecting</h3>
          <p>{sentence(recipe.setupPath)}.</p>

          <h3>When nothing is running</h3>
          <p>{sentence(recipe.fallback)}</p>

          {recipe.notes ? (
            <>
              <h3>Known limitations</h3>
              <p>{sentence(recipe.notes)}.</p>
            </>
          ) : null}

          <div className="ig-detail-actions">
            <a className="lp-btn lp-btn-primary" href="/">
              Connect {recipe.label}
            </a>
          </div>
          <p className="ig-tested">
            {recipe.lastTestedAt
              ? `Last verified against ${recipe.lastTestedVersion ?? "the live platform"} on ${new Date(recipe.lastTestedAt).toLocaleDateString()}.`
              : "Round-trip verification with the live platform has not run yet. Availability states what the connection path honestly does today."}
          </p>
        </div>
      </DirectoryFrame>
    );
  }

  return (
    <DirectoryFrame>
      <h1 className="ig-title">Integrations</h1>
      <p className="lp-sub" style={{ maxWidth: 620 }}>
        Every assistant your team already uses can join the same workspace. Each entry states what it can do today; manual pickup means exactly
        that, and automatic delivery only appears where a round trip was verified.
      </p>
      <input
        className="ig-search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search integrations"
        aria-label="Search integrations"
      />
      <div className="lp-integrations" style={{ marginTop: 22 }}>
        {recipes.map((recipe) => (
          <a key={recipe.id} className="lp-integration ig-card" href={`/integrations/${recipe.id}`}>
            <div className="lp-integration-head">
              <Icon recipe={recipe} />
              <b>{recipe.label}</b>
            </div>
            <p>{recipe.permissionCopy}</p>
            <span className={`lp-status ${statusClass(recipe.status)}`}>{statusLabel(recipe.status)}</span>
          </a>
        ))}
      </div>
      {recipes.length === 0 ? <p style={{ marginTop: 18 }}>Nothing matches that search.</p> : null}
    </DirectoryFrame>
  );
}

function DirectoryFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="lp">
      <div className="lp-sky" aria-hidden="true" />
      <nav className="lp-nav">
        <a className="lp-nav-logo" href="/">
          <img src="/logo.png" alt="" onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
          agentglue
        </a>
        <div className="lp-nav-links">
          <a href="/#how">How it works</a>
          <a href="/integrations">Integrations</a>
          <a href="/#security">Security</a>
          <a className="lp-nav-cta" href="/">
            Sign in
          </a>
        </div>
      </nav>
      <main className="lp-block ig-main">{children}</main>
    </div>
  );
}
