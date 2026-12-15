import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { FeedEvent } from "@agentglue/shared";
import { storeConformance } from "@agentglue/shared/testing/conformance";
import { createD1Store, getWorkspaceBySlug } from "../src/store/d1Store.js";

type Row = Record<string, unknown>;

function makeMeta(rows: Row[], changes: number, lastRowId: number) {
  const writeish = changes > 0;
  return {
    duration: 0,
    size_after: 0,
    rows_read: rows.length,
    rows_written: writeish ? changes : 0,
    last_row_id: lastRowId,
    changed_db: writeish,
    changes,
  };
}

class SqlitePreparedStatement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    this.params = values;
    return this as unknown as D1PreparedStatement;
  }

  executeSync() {
    const statement = this.db.prepare(this.sql);
    const values = this.params as never[];
    const producesRows = statement.columns().length > 0;
    if (producesRows) {
      const rows = statement.all(...values).map((row) => ({ ...row }) as Row);
      const changes = /^\s*(insert|update|delete)/i.test(this.sql) ? rows.length : 0;
      return {
        success: true as const,
        results: rows,
        meta: makeMeta(rows, changes, 0),
      };
    }
    const info = statement.run(...values);
    const changes = Number(info.changes);
    const lastRowId = Number(info.lastInsertRowid);
    return {
      success: true as const,
      results: [],
      meta: makeMeta([], changes, lastRowId),
    };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const statement = this.db.prepare(this.sql);
    const row = statement.get(...(this.params as never[])) as Row | undefined;
    if (!row) return null;
    if (colName !== undefined) return ((row[colName] ?? null) as T | null);
    return { ...row } as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as D1Result<T>;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync() as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const statement = this.db.prepare(this.sql);
    const columns = statement.columns().map((column) => column.name);
    const rows = statement.all(...(this.params as never[]));
    const values = rows.map((row) => columns.map((column) => row[column]) as T);
    if (options?.columnNames) return [columns, ...values] as [string[], ...T[]];
    return values;
  }
}

class SqliteD1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(query: string): D1PreparedStatement {
    return new SqlitePreparedStatement(this.db, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement) =>
        (statement as unknown as SqlitePreparedStatement).executeSync(),
      ) as D1Result<T>[];
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the original error is more useful
      }
      throw error;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.db.exec(query);
    const count = query.split(";").filter((part) => part.trim().length > 0).length;
    return { count, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    throw new Error("withSession is not implemented in the test adapter");
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error("dump is not implemented in the test adapter");
  }
}

function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }
  return new SqliteD1Database(sqlite) as unknown as D1Database;
}

storeConformance("d1", () => createD1Store(createTestD1()));

describe("d1 store integration details", () => {
  it("emits hook events after mutations", async () => {
    const events: FeedEvent[] = [];
    const store = createD1Store(createTestD1(), {
      onEvent: (event) => {
        events.push(event);
      },
    });
    const { workspace } = await store.createWorkspace({ name: "Hooks" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "hello", createdBy: agent.agent.id });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: agent.agent.id,
      toAgentId: null,
      body: "hello team",
      format: "markdown",
      hop: 0,
    });
    expect(events.map((event) => event.type)).toEqual(["workspace", "agent", "thread", "message"]);
  });

  it("dedupes pending wake rows per agent", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Wake" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const first = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "one" },
    });
    const second = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "two" },
    });
    expect(second.id).toBe(first.id);
    expect(await store.listOutbox(workspace.id)).toHaveLength(1);
  });

  it("looks up workspaces by slug", async () => {
    const db = createTestD1();
    const store = createD1Store(db);
    const { workspace } = await store.createWorkspace({ name: "Slug Team" });
    const found = await getWorkspaceBySlug(db, workspace.slug);
    expect(found?.id).toBe(workspace.id);
  });

  it("paginates messages by insertion order", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Pages" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "pages", createdBy: agent.agent.id });
    const bodies = ["one", "two", "three"];
    const written = [];
    for (const body of bodies) {
      written.push(
        await store.postMessage({
          workspaceId: workspace.id,
          threadId: thread.id,
          fromAgentId: agent.agent.id,
          toAgentId: null,
          body,
          format: "markdown",
          hop: 0,
        }),
      );
    }
    const page = await store.listMessages(thread.id, { afterId: written[0]!.id, limit: 2 });
    expect(page.map((message) => message.body)).toEqual(["two", "three"]);
  });

  it("increments and resets thread hops", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Hops" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "hops", createdBy: "owner" });
    expect(await store.incrementThreadHops(thread.id)).toBe(1);
    expect(await store.incrementThreadHops(thread.id)).toBe(2);
    await store.resetThreadHops(thread.id);
    expect((await store.getThread(thread.id))?.hops).toBe(0);
    expect(await store.incrementThreadHops("th_missing")).toBe(0);
  });

  it("increments fixed window rate limits", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Rate" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(true);
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(true);
    expect(await store.checkRateLimit(agent.agent.id, 2)).toBe(false);
  });

  it("exposes the slug lookup method used by the API router", async () => {
    const store = createD1Store(createTestD1()) as ReturnType<typeof createD1Store> & {
      getWorkspaceBySlug?: (slug: string) => Promise<unknown>;
    };
    const { workspace } = await store.createWorkspace({ name: "Runtime Slug" });
    const found = (await store.getWorkspaceBySlug?.(workspace.slug)) as { id?: string } | null;
    expect(found?.id).toBe(workspace.id);
  });

  it("tracks outbox retries and delivery state", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Outbox" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const row = await store.enqueueWake({
      workspaceId: workspace.id,
      agentId: agent.agent.id,
      payload: { reason: "message", summary: "retry me" },
    });
    const retryAt = new Date(Date.now() + 30000).toISOString();
    await store.markOutbox(row.id, { status: "pending", lastError: "temporary", nextAttemptAt: retryAt });
    const retry = (await store.listOutbox(workspace.id))[0]!;
    expect(retry.attempts).toBe(1);
    expect(retry.lastError).toBe("temporary");
    expect(retry.nextAttemptAt).toBe(retryAt);
    await store.markOutbox(row.id, { status: "delivered", deliveredAt: new Date().toISOString() });
    const delivered = (await store.listOutbox(workspace.id))[0]!;
    expect(delivered.status).toBe("delivered");
    expect(delivered.deliveredAt).toBeTruthy();
    expect(await store.dueOutbox(new Date(Date.now() + 60000).toISOString(), 10)).toEqual([]);
  });

  it("updates workspaces and agents", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Mutable", mode: "peer" });
    const agent = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });

    const updatedWorkspace = await store.updateWorkspace(workspace.id, {
      name: "Mutable Two",
      mode: "lead",
      hopLimit: 9,
      paused: true,
    });
    expect(updatedWorkspace).toMatchObject({ name: "Mutable Two", mode: "lead", hopLimit: 9, paused: true });

    const updatedAgent = await store.updateAgent(agent.agent.id, {
      name: "alpha prime",
      description: "updated description",
      skills: ["tests", "review"],
      role: "lead",
      status: "paused",
      wake: { kind: "xai", apiKey: "secret", model: "grok-test" },
    });
    expect(updatedAgent).toMatchObject({
      name: "alpha prime",
      description: "updated description",
      skills: ["tests", "review"],
      role: "lead",
      status: "paused",
    });
    expect(updatedAgent?.wake).toEqual({ kind: "xai", apiKey: "secret", model: "grok-test" });

    const seenAt = new Date().toISOString();
    await store.touchAgent(agent.agent.id, seenAt);
    expect((await store.getAgent(agent.agent.id))?.lastSeenAt).toBe(seenAt);
    expect((await store.listAgents(workspace.id)).map((item) => item.id)).toEqual([agent.agent.id]);
  });

  it("uses since as a strict timestamp filter for inboxes", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Since" });
    const a = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const b = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "since", createdBy: a.agent.id });
    const first = await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "first",
      format: "markdown",
      hop: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "second",
      format: "markdown",
      hop: 0,
    });
    const inbox = await store.getInbox(b.agent.id, { since: first.createdAt, markRead: false });
    expect(inbox.map((message) => message.body)).toEqual(["second"]);
  });

  it("returns thread participants without the owner", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Participants" });
    const a = await store.createAgent(workspace.id, { name: "alpha", platform: "devin" });
    const b = await store.createAgent(workspace.id, { name: "beta", platform: "openai" });
    const thread = await store.createThread({ workspaceId: workspace.id, subject: "participants", createdBy: "owner" });
    await store.postMessage({
      workspaceId: workspace.id,
      threadId: thread.id,
      fromAgentId: a.agent.id,
      toAgentId: b.agent.id,
      body: "hello",
      format: "markdown",
      hop: 0,
    });
    expect(await store.threadParticipants(thread.id)).toEqual([a.agent.id, b.agent.id]);
  });

  it("paginates threads, tasks and activity in newest first order", async () => {
    const store = createD1Store(createTestD1());
    const { workspace } = await store.createWorkspace({ name: "Pagination" });
    const threads = [];
    for (const subject of ["one", "two", "three"]) {
      threads.push(await store.createThread({ workspaceId: workspace.id, subject, createdBy: "owner" }));
    }
    const firstThreads = await store.listThreads(workspace.id, { limit: 2 });
    expect(firstThreads.map((thread) => thread.subject)).toEqual(["three", "two"]);
    const nextThreads = await store.listThreads(workspace.id, { limit: 2, cursor: firstThreads[1]!.id });
    expect(nextThreads.map((thread) => thread.subject)).toEqual(["one"]);

    const tasks = [];
    for (const title of ["one", "two", "three"]) {
      tasks.push(await store.createTask({ workspaceId: workspace.id, title, brief: "brief", createdBy: "owner" }));
    }
    const firstTasks = await store.listTasks(workspace.id, { limit: 2 });
    expect(firstTasks.map((task) => task.title)).toEqual(["three", "two"]);
    const nextTasks = await store.listTasks(workspace.id, { limit: 2, cursor: firstTasks[1]!.id });
    expect(nextTasks.map((task) => task.title)).toEqual(["one"]);

    for (const summary of ["one", "two", "three"]) {
      await store.logActivity({ workspaceId: workspace.id, agentId: null, kind: "test", summary });
    }
    const firstActivity = await store.listActivity(workspace.id, { limit: 2 });
    expect(firstActivity.map((entry) => entry.summary)).toEqual(["three", "two"]);
    const nextActivity = await store.listActivity(workspace.id, { limit: 2, cursor: firstActivity[1]!.id });
    expect(nextActivity.map((entry) => entry.summary)).toEqual(["one"]);
    expect(threads).toHaveLength(3);
    expect(tasks).toHaveLength(3);
  });
});
