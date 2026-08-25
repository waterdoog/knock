import { DatabaseSync } from "node:sqlite";

import type { AccessContext, AuditEvent, CapabilityGrant } from "@aicoo/sharedos";
import type { AccessRequest, GrantSummary, KnockRequest, Person, PersonId } from "../protocol.js";

const WORLD = "knock";

export class HubStore {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, handle TEXT UNIQUE, name TEXT, team TEXT, answers TEXT);
      CREATE TABLE IF NOT EXISTS presence (person TEXT PRIMARY KEY, endpoint TEXT, last_seen TEXT);
      CREATE TABLE IF NOT EXISTS grants (grant_id TEXT PRIMARY KEY, issuer TEXT, subject TEXT, revoked_at TEXT, body TEXT);
      CREATE TABLE IF NOT EXISTS usage (grant_id TEXT PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, from_person TEXT, to_person TEXT, path TEXT, actions TEXT, purpose TEXT, because TEXT, requested_at TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, to_person TEXT, body TEXT, queued_at TEXT, delivered_at TEXT);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, owner TEXT, kind TEXT, outcome TEXT, target TEXT, purpose TEXT, reason TEXT);
      CREATE TABLE IF NOT EXISTS knocks (id TEXT PRIMARY KEY, from_person TEXT, to_person TEXT, question TEXT, purpose TEXT, asked_at TEXT, status TEXT, answer TEXT, read_files TEXT);
    `);
  }

  // ---- directory ---------------------------------------------------------

  addPerson(person: Person): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO people (id, handle, name, team, answers) VALUES (?, ?, ?, ?, ?)")
      .run(person.id, person.handle, person.name, person.team, person.answers);
  }

  people(): Person[] {
    return (this.#db.prepare("SELECT * FROM people ORDER BY handle").all() as Array<Record<string, string>>).map(
      (row) => ({ id: row.id!, handle: row.handle!, name: row.name!, team: row.team!, answers: row.answers! }),
    );
  }

  byHandle(handle: string): Person | undefined {
    const row = this.#db.prepare("SELECT * FROM people WHERE handle = ?").get(handle) as Record<string, string> | undefined;
    return row === undefined
      ? undefined
      : { id: row.id!, handle: row.handle!, name: row.name!, team: row.team!, answers: row.answers! };
  }

  // ---- presence ----------------------------------------------------------

  checkIn(person: PersonId, endpoint: string): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO presence (person, endpoint, last_seen) VALUES (?, ?, ?)")
      .run(person, endpoint, new Date().toISOString());
  }

  checkOut(person: PersonId): void {
    this.#db.prepare("DELETE FROM presence WHERE person = ?").run(person);
  }

  endpointFor(person: PersonId): string | undefined {
    const row = this.#db.prepare("SELECT endpoint FROM presence WHERE person = ?").get(person) as
      | { endpoint?: string }
      | undefined;
    return row?.endpoint;
  }

  reachable(): PersonId[] {
    return (this.#db.prepare("SELECT person FROM presence").all() as Array<{ person: string }>).map((r) => r.person);
  }

  // ---- grants ------------------------------------------------------------

  issue(grant: CapabilityGrant): void {
    const issuer = "userId" in grant.issuer ? grant.issuer.userId : JSON.stringify(grant.issuer);
    const subject = "agentId" in grant.subject ? grant.subject.agentId : JSON.stringify(grant.subject);
    this.#db
      .prepare("INSERT OR REPLACE INTO grants (grant_id, issuer, subject, revoked_at, body) VALUES (?, ?, ?, NULL, ?)")
      .run(grant.id, issuer, subject, JSON.stringify(grant));
  }

  revoke(grantId: string): boolean {
    return (
      this.#db
        .prepare("UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL")
        .run(new Date().toISOString(), grantId).changes > 0
    );
  }

  /** Every live grant this agent holds, whoever issued it. */
  grantsFor(subjectAgentId: string): CapabilityGrant[] {
    const rows = this.#db
      .prepare("SELECT body FROM grants WHERE subject = ? AND revoked_at IS NULL")
      .all(subjectAgentId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as CapabilityGrant);
  }

  grantsRawIssuedBy(issuer: PersonId): CapabilityGrant[] {
    const rows = this.#db
      .prepare("SELECT body FROM grants WHERE issuer = ? AND revoked_at IS NULL")
      .all(issuer) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as CapabilityGrant);
  }

  grantsIssuedBy(issuer: PersonId): GrantSummary[] {
    const rows = this.#db.prepare("SELECT body, revoked_at FROM grants WHERE issuer = ?").all(issuer) as Array<{
      body: string;
      revoked_at: string | null;
    }>;
    return rows.map((row) => {
      const grant = JSON.parse(row.body) as CapabilityGrant;
      const capability = grant.capabilities[0]!;
      return {
        id: grant.id,
        to: "agentId" in grant.subject ? grant.subject.agentId : "?",
        path: capability.resource.path,
        actions: capability.actions,
        purpose: grant.constraints.purposes?.[0] ?? "any",
        expiresAt: grant.constraints.expiresAt ?? "never",
        revokedAt: row.revoked_at,
      };
    });
  }

  // ---- SharedOS host ports ----------------------------------------------

  async getUsage(_namespaceId: string, grantId: string): Promise<number> {
    const row = this.#db.prepare("SELECT used FROM usage WHERE grant_id = ?").get(grantId) as { used?: number } | undefined;
    return row?.used ?? 0;
  }

  async tryConsume(_namespaceId: string, grantId: string, maximumUses: number): Promise<boolean> {
    return (
      this.#db
        .prepare(
          `INSERT INTO usage (grant_id, used) VALUES (?, 1)
           ON CONFLICT (grant_id) DO UPDATE SET used = used + 1 WHERE usage.used < ?`,
        )
        .run(grantId, maximumUses).changes > 0
    );
  }

  async verify(grant: CapabilityGrant): Promise<boolean> {
    const row = this.#db.prepare("SELECT revoked_at FROM grants WHERE grant_id = ?").get(grant.id) as
      | { revoked_at?: string | null }
      | undefined;
    return row !== undefined && (row.revoked_at ?? null) === null;
  }

  async chainGet(_namespaceId: string, grantId: string): Promise<CapabilityGrant | undefined> {
    const row = this.#db.prepare("SELECT body, revoked_at FROM grants WHERE grant_id = ?").get(grantId) as
      | { body: string; revoked_at?: string | null }
      | undefined;
    if (row === undefined || (row.revoked_at ?? null) !== null) return undefined;
    return JSON.parse(row.body) as CapabilityGrant;
  }

  async record(event: AuditEvent): Promise<void> {
    this.#db
      .prepare("INSERT INTO audit (at, actor, owner, kind, outcome, target, purpose, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        event.at,
        label(event.actor),
        label(event.owner),
        event.type,
        event.outcome,
        event.tool ?? event.resource?.path.join("/") ?? null,
        event.purpose,
        event.reason ?? null,
      );
  }

  // ---- access requests ---------------------------------------------------

  raise(request: AccessRequest): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO requests (id, from_person, to_person, path, actions, purpose, because, requested_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        request.id,
        request.from,
        request.to,
        JSON.stringify(request.path),
        JSON.stringify(request.actions),
        request.purpose,
        request.because,
        request.requestedAt,
        request.state,
      );
  }

  pendingFor(person: PersonId): AccessRequest[] {
    const rows = this.#db
      .prepare("SELECT * FROM requests WHERE to_person = ? AND state = 'pending' ORDER BY requested_at")
      .all(person) as Array<Record<string, string>>;
    return rows.map((row) => ({
      id: row.id!,
      from: row.from_person!,
      to: row.to_person!,
      path: JSON.parse(row.path!) as string[],
      actions: JSON.parse(row.actions!) as string[],
      purpose: row.purpose!,
      because: row.because!,
      requestedAt: row.requested_at!,
      state: row.state as AccessRequest["state"],
    }));
  }

  settleRequest(id: string, state: "approved" | "declined"): AccessRequest | undefined {
    const row = this.#db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as Record<string, string> | undefined;
    if (row === undefined) return undefined;
    this.#db.prepare("UPDATE requests SET state = ? WHERE id = ?").run(state, id);
    return {
      id: row.id!,
      from: row.from_person!,
      to: row.to_person!,
      path: JSON.parse(row.path!) as string[],
      actions: JSON.parse(row.actions!) as string[],
      purpose: row.purpose!,
      because: row.because!,
      requestedAt: row.requested_at!,
      state,
    };
  }

  // ---- knocks and the outbox --------------------------------------------

  recordKnock(knock: KnockRequest, status: string, answer?: string, readFiles?: readonly string[]): void {
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO knocks (id, from_person, to_person, question, purpose, asked_at, status, answer, read_files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        knock.id,
        knock.from,
        knock.to,
        knock.question,
        knock.purpose,
        knock.askedAt,
        status,
        answer ?? null,
        readFiles === undefined ? null : JSON.stringify(readFiles),
      );
  }

  queue(knock: KnockRequest): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO outbox (id, to_person, body, queued_at, delivered_at) VALUES (?, ?, ?, ?, NULL)")
      .run(knock.id, knock.to, JSON.stringify(knock), new Date().toISOString());
  }

  takeQueued(person: PersonId): KnockRequest[] {
    const rows = this.#db
      .prepare("SELECT id, body FROM outbox WHERE to_person = ? AND delivered_at IS NULL ORDER BY queued_at")
      .all(person) as Array<{ id: string; body: string }>;
    for (const row of rows) {
      this.#db.prepare("UPDATE outbox SET delivered_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    }
    return rows.map((row) => JSON.parse(row.body) as KnockRequest);
  }

  knockLog(person: PersonId): Array<Record<string, string>> {
    return this.#db
      .prepare("SELECT * FROM knocks WHERE to_person = ? OR from_person = ? ORDER BY asked_at DESC LIMIT 50")
      .all(person, person) as Array<Record<string, string>>;
  }

  auditFor(owner: PersonId): Array<Record<string, string>> {
    return this.#db
      .prepare("SELECT at, actor, kind, outcome, target, purpose, reason FROM audit WHERE owner = ? ORDER BY seq DESC LIMIT 60")
      .all(owner) as Array<Record<string, string>>;
  }
}

function label(address: { kind: string } & Record<string, unknown>): string {
  if (address.kind === "human") return String(address.userId);
  if (address.kind === "agent") return String(address.agentId);
  return address.kind;
}

export { WORLD };
