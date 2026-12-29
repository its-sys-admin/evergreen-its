// AGENT ACCESS — storage (migration 0081, ADR-0007).
//
// Everything the agent-access feature keeps in D1: the sign-in library's key/value records, the
// connections people approved, the calls those connections made, and the rate counters. No HTTP and
// no Hono types here; agent_access.ts owns the routes and agent_{read,draft}_tools.ts the tools.
//
// Every statement is bound SQL. Every state change that a person makes (connect, disconnect) is
// batched with its audit_log row (the W4 rule).

export const AGENT_CAP = "cap.agents.connect";

export type AgentAccess = "read" | "read_write";

/** A connection lasts at most this long from the moment the person approved it, however often the
 *  assistant refreshes its token. Then the person signs in and approves again. */
export const CONNECTION_TTL_S = 30 * 24 * 60 * 60;
/** How long one access token works before the assistant must refresh it. The connection row is
 *  re-read on every call regardless, so this only bounds a token's life, not a disconnect. */
export const ACCESS_TOKEN_TTL_S = 30 * 60;
/** Ended connections and the log of changes are kept this long, matching audit_log's retention. */
export const AGENT_HISTORY_RETENTION_DAYS = 365;
/** Look-ups are logged for this long. One assistant can make over 100,000 a day. */
export const READ_LOG_RETENTION_DAYS = 30;
/** Apps that registered but were never approved, newest kept. Registering needs no sign-in, so this
 *  is what bounds the space a stranger can take; a daily count would let them lock everyone out. */
export const UNAPPROVED_APPS_KEPT = 500;
/** An identical change from the same connection inside this window is treated as a repeat. */
export const REPEAT_WINDOW_S = 10 * 60;

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── The sign-in library's key/value store, served from D1 ─────────────────────────────────────────

interface KvPutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}
interface KvListOptions {
  prefix?: string | null;
  limit?: number;
  cursor?: string | null;
}

/** The five KVNamespace operations @cloudflare/workers-oauth-provider uses, over agent_oauth_kv.
 *
 *  WHY not Workers KV: KV is eventually consistent (a delete can take a minute to be seen
 *  elsewhere), and "disconnect" has to mean now. An expired row reads as absent whether or not it
 *  has been removed yet. Each write also removes a few expired rows: a stranger can start sign-ins
 *  all day, and the daily prune alone would let those pile up beside the portal's own records. */
class D1KeyValue {
  constructor(private readonly db: D1Database) {}

  async get(key: string, options?: string | { type?: string }): Promise<unknown> {
    const row = await this.db
      .prepare("SELECT value FROM agent_oauth_kv WHERE key = ?1 AND (expires_at IS NULL OR expires_at > ?2)")
      .bind(key, nowSeconds())
      .first<{ value: string }>();
    if (!row) return null;
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? (JSON.parse(row.value) as unknown) : row.value;
  }

  async put(key: string, value: string, options: KvPutOptions = {}): Promise<void> {
    const expiresAt =
      options.expiration ?? (options.expirationTtl === undefined ? null : nowSeconds() + options.expirationTtl);
    const metadata =
      options.metadata === undefined || options.metadata === null ? null : JSON.stringify(options.metadata);
    await this.db.batch([
      this.db
        .prepare("DELETE FROM agent_oauth_kv WHERE key IN (SELECT key FROM agent_oauth_kv WHERE expires_at <= ?1 LIMIT 20)")
        .bind(nowSeconds()),
      this.db
        .prepare(
          "INSERT INTO agent_oauth_kv (key, value, metadata, expires_at) VALUES (?1, ?2, ?3, ?4) " +
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, " +
            "expires_at = excluded.expires_at",
        )
        .bind(key, value, metadata, expiresAt),
    ]);
  }

  async delete(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM agent_oauth_kv WHERE key = ?1").bind(key).run();
  }

  /** Keys in order, a page at a time. The cursor is the last key of the previous page. */
  async list(options: KvListOptions = {}): Promise<{
    keys: { name: string; expiration?: number; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
    cacheStatus: null;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 1000);
    const { results } = await this.db
      .prepare(
        "SELECT key, metadata, expires_at FROM agent_oauth_kv " +
          "WHERE substr(key, 1, length(?1)) = ?1 AND key > ?2 AND (expires_at IS NULL OR expires_at > ?3) " +
          "ORDER BY key ASC LIMIT ?4",
      )
      .bind(options.prefix ?? "", options.cursor ?? "", nowSeconds(), limit + 1)
      .all<{ key: string; metadata: string | null; expires_at: number | null }>();
    const rows = results ?? [];
    const page = rows.slice(0, limit);
    const complete = rows.length <= limit;
    return {
      keys: page.map((r) => ({
        name: r.key,
        ...(r.expires_at === null ? {} : { expiration: r.expires_at }),
        ...(r.metadata === null ? {} : { metadata: JSON.parse(r.metadata) as unknown }),
      })),
      list_complete: complete,
      ...(complete ? {} : { cursor: page[page.length - 1].key }),
      cacheStatus: null,
    };
  }
}

/** The library types its binding as a full KVNamespace; this is the subset it calls (pinned by
 *  test/agent-access.test.ts, which runs the library's whole flow against it). */
export function oauthKeyValue(db: D1Database): KVNamespace {
  return new D1KeyValue(db) as unknown as KVNamespace;
}

/** Marks an app whose approval page a permitted person has open. */
export const HELD_APP = "held-app:";

/** Keep the newest UNAPPROVED_APPS_KEPT registrations nobody has approved, every approved one, and
 *  every one being looked at now. `client:<id>` is the library's own key for a registered app. */
export async function dropOldestUnapprovedApps(db: D1Database): Promise<void> {
  await db
    .prepare(
      "DELETE FROM agent_oauth_kv WHERE key IN (SELECT key FROM agent_oauth_kv " +
        "WHERE key >= 'client:' AND key < 'client;' AND substr(key, 8) NOT IN (SELECT client_id FROM agent_connections) " +
        "AND ?2 || substr(key, 8) NOT IN (SELECT key FROM agent_oauth_kv WHERE key >= ?2 AND key < 'held-app;' AND expires_at > unixepoch()) " +
        "ORDER BY json_extract(value, '$.registrationDate') DESC, rowid DESC LIMIT -1 OFFSET ?1)",
    )
    .bind(UNAPPROVED_APPS_KEPT, HELD_APP)
    .run();
}

// ── Rate counters ─────────────────────────────────────────────────────────────────────────────────

/** Count one hit in `bucket`'s current window. False = over the limit.
 *
 *  A D1 error propagates: these guard sign-in endpoints, so "could not count" must refuse the
 *  request (the caller's 500), not wave it through. */
export async function countHit(
  db: D1Database,
  bucket: string,
  limit: number,
  windowS: number,
): Promise<boolean> {
  const windowStart = nowSeconds() - (nowSeconds() % windowS);
  const row = await db
    .prepare(
      "INSERT INTO agent_rate (bucket, window_start, hits) VALUES (?1, ?2, 1) " +
        "ON CONFLICT(bucket, window_start) DO UPDATE SET hits = hits + 1 RETURNING hits",
    )
    .bind(bucket, windowStart)
    .first<{ hits: number }>();
  return (row?.hits ?? limit + 1) <= limit;
}

/** The part of an address that one caller cannot change at will: all of an IPv4 address, and the
 *  first half (the /64) of an IPv6 one, where a single computer has the other half to itself. */
export function addressGroup(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(gap).fill("0"), ...right]
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":");
}

/** A counter bucket for one caller's address. The address itself is never stored. */
export async function addressBucket(kind: string, request: Request, secret: string): Promise<string> {
  const address = addressGroup(request.headers.get("cf-connecting-ip") ?? "unknown");
  return `${kind}:${(await sha256Hex(`agent-rate:v1\n${secret}\n${address}`)).slice(0, 32)}`;
}

// ── Connections ───────────────────────────────────────────────────────────────────────────────────

export interface AgentConnection {
  id: string;
  user_id: number;
  client_id: string;
  client_name: string;
  redirect_host: string;
  access: AgentAccess;
  created_at: number;
  expires_at: number;
}

/** The person behind a connection, read live from `users` on every call. */
export interface AgentPerson {
  id: number;
  username: string;
  role: string;
  session_epoch: number;
}

/** Ties a connection to the password that approved it. Any password change (their own, or an
 *  office reset) changes the stored hash and therefore ends every connection made under the old
 *  one. A digest of the bcrypt string, so this column is no more useful to a reader than that. */
export function credentialTag(userId: number, passwordHash: string): Promise<string> {
  return sha256Hex(`agent-credential:v1\n${userId}\n${passwordHash}`);
}

export type ConnectionCheck =
  | { ok: true; connection: AgentConnection; person: AgentPerson }
  | { ok: false; reason: "unknown" | "ended" | "expired" | "account_disabled" | "password_changed" | "not_allowed" };

/** The authority check, run on EVERY assistant request and every token refresh. The token only
 *  names a connection; whether that connection still works is decided here from live rows. */
export async function checkConnection(db: D1Database, connectionId: string): Promise<ConnectionCheck> {
  const row = await db
    .prepare(
      "SELECT a.id, a.user_id, a.client_id, a.client_name, a.redirect_host, a.access, a.credential_tag, " +
        "a.created_at, a.expires_at, a.ended_at, " +
        "u.username, u.role, u.disabled, u.session_epoch, u.password_hash, " +
        "EXISTS (SELECT 1 FROM role_capabilities rc WHERE rc.role_key = u.role AND rc.capability_key = ?2) AS allowed " +
        "FROM agent_connections a LEFT JOIN users u ON u.id = a.user_id WHERE a.id = ?1",
    )
    .bind(connectionId, AGENT_CAP)
    .first<
      AgentConnection & {
        credential_tag: string;
        ended_at: number | null;
        username: string | null;
        role: string | null;
        disabled: number | null;
        session_epoch: number | null;
        password_hash: string | null;
        allowed: number;
      }
    >();
  if (!row) return { ok: false, reason: "unknown" };
  if (row.ended_at !== null) return { ok: false, reason: "ended" };
  if (row.expires_at <= nowSeconds()) return { ok: false, reason: "expired" };
  if (row.username === null || row.role === null || row.password_hash === null || row.disabled !== 0) {
    return { ok: false, reason: "account_disabled" };
  }
  if ((await credentialTag(row.user_id, row.password_hash)) !== row.credential_tag) {
    return { ok: false, reason: "password_changed" };
  }
  if (row.allowed !== 1) return { ok: false, reason: "not_allowed" };
  return {
    ok: true,
    connection: {
      id: row.id,
      user_id: row.user_id,
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_host: row.redirect_host,
      access: row.access,
      created_at: row.created_at,
      expires_at: row.expires_at,
    },
    person: {
      id: row.user_id,
      username: row.username,
      role: row.role,
      session_epoch: row.session_epoch ?? 0,
    },
  };
}

export interface ListedConnection extends AgentConnection {
  username: string | null;
  last_used_at: number | null;
  /** Null while it works; otherwise why it does not. */
  ended: string | null;
}

/** For the Connected agents page: this person's connections, or everyone's. Working ones first.
 *  The password hash it compares never leaves this function. */
export async function listConnections(db: D1Database, userId: number, everyone: boolean): Promise<ListedConnection[]> {
  const now = nowSeconds();
  const { results } = await db
    .prepare(
      "SELECT a.id, a.user_id, a.client_id, a.client_name, a.redirect_host, a.access, a.credential_tag, a.created_at, " +
        "a.expires_at, a.last_used_at, a.ended_at, a.ended_reason, u.username, u.disabled, u.password_hash, " +
        "EXISTS (SELECT 1 FROM role_capabilities rc WHERE rc.role_key = u.role AND rc.capability_key = ?4) AS allowed " +
        "FROM agent_connections a LEFT JOIN users u ON u.id = a.user_id WHERE ?1 = 1 OR a.user_id = ?2 " +
        "ORDER BY (a.ended_at IS NULL AND a.expires_at > ?3) DESC, a.created_at DESC LIMIT 100",
    )
    .bind(everyone ? 1 : 0, userId, now, AGENT_CAP)
    .all<
      Omit<ListedConnection, "ended"> & {
        credential_tag: string;
        ended_at: number | null;
        ended_reason: string | null;
        disabled: number | null;
        password_hash: string | null;
        allowed: number;
      }
    >();
  return Promise.all(
    results.map(async ({ credential_tag, ended_at, ended_reason, disabled, password_hash, allowed, ...row }) => ({
      ...row,
      // The same order of reasons as checkConnection.
      ended: ended_at !== null ? (ended_reason ?? "disconnected")
        : row.expires_at <= now ? "expired"
          : password_hash === null || disabled !== 0 ? "account_disabled"
            : (await credentialTag(row.user_id, password_hash)) !== credential_tag ? "password_changed"
              : allowed !== 1 ? "not_allowed" : null,
    })),
  );
}

/** Statements that record a new connection. An earlier live connection of the same person to the
 *  same registered assistant is ended first: the sign-in library revokes that one's tokens too, so
 *  leaving the row "live" would list a connection that can no longer work. */
export function insertConnectionStmts(
  db: D1Database,
  c: Omit<AgentConnection, "created_at" | "expires_at">,
  credential: string,
): D1PreparedStatement[] {
  const now = nowSeconds();
  return [
    db
      .prepare(
        "UPDATE agent_connections SET ended_at = ?3, ended_by = '(system)', ended_reason = 'replaced' " +
          "WHERE user_id = ?1 AND client_id = ?2 AND ended_at IS NULL",
      )
      .bind(c.user_id, c.client_id, now),
    db
      .prepare(
        "INSERT INTO agent_connections (id, user_id, client_id, client_name, redirect_host, access, " +
          "credential_tag, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
      )
      .bind(
        c.id, c.user_id, c.client_id, c.client_name, c.redirect_host, c.access,
        credential, now, now + CONNECTION_TTL_S,
      ),
  ];
}

export function endConnectionStmt(
  db: D1Database,
  connectionId: string,
  by: string,
  reason: string,
): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE agent_connections SET ended_at = ?2, ended_by = ?3, ended_reason = ?4 " +
        "WHERE id = ?1 AND ended_at IS NULL",
    )
    .bind(connectionId, nowSeconds(), by, reason);
}

/** Written at most once a minute per connection: it answers "is this still in use", not "how much". */
export async function touchConnection(db: D1Database, connectionId: string): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      "UPDATE agent_connections SET last_used_at = ?2 WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at < ?3)",
    )
    .bind(connectionId, now, now - 60)
    .run();
}

// ── Calls ─────────────────────────────────────────────────────────────────────────────────────────

export type CallOutcome = "ok" | "refused" | "failed";

export async function recordRead(
  db: D1Database,
  call: { connectionId: string; userId: number; tool: string; argsHash: string; outcome: CallOutcome },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO agent_calls (id, connection_id, user_id, tool, changes_data, args_hash, outcome, created_at) " +
        "VALUES (?1,?2,?3,?4,0,?5,?6,?7)",
    )
    .bind(crypto.randomUUID(), call.connectionId, call.userId, call.tool, call.argsHash, call.outcome, nowSeconds())
    .run();
}

export type BeginChange =
  | { started: true; callId: string }
  | { started: false; earlier: { outcome: string; result_ref: string | null } };

/** Claim a change before making it. Refused when this connection already made (or is making) the
 *  very same change in the last few minutes: assistants retry after a timeout, and none of the
 *  draft or task routes can tell a retry from a second request.
 *
 *  The check and the claim are ONE statement, so two copies arriving together cannot both pass. */
export async function beginChange(
  db: D1Database,
  call: { connectionId: string; userId: number; tool: string; argsHash: string; allowRepeat: boolean },
): Promise<BeginChange> {
  const id = crypto.randomUUID();
  const now = nowSeconds();
  const claimed = await db
    .prepare(
      "INSERT INTO agent_calls (id, connection_id, user_id, tool, changes_data, args_hash, outcome, created_at) " +
        "SELECT ?1,?2,?3,?4,1,?5,'started',?6 WHERE ?7 = 1 OR NOT EXISTS (" +
        "SELECT 1 FROM agent_calls WHERE connection_id = ?2 AND tool = ?4 AND args_hash = ?5 " +
        "AND created_at > ?8 AND outcome IN ('started','ok'))",
    )
    .bind(
      id, call.connectionId, call.userId, call.tool, call.argsHash, now,
      call.allowRepeat ? 1 : 0, now - REPEAT_WINDOW_S,
    )
    .run();
  if ((claimed.meta.changes ?? 0) === 1) return { started: true, callId: id };
  const earlier = await db
    .prepare(
      "SELECT outcome, result_ref FROM agent_calls WHERE connection_id = ?1 AND tool = ?2 AND args_hash = ?3 " +
        "AND created_at > ?4 AND outcome IN ('started','ok') ORDER BY created_at DESC LIMIT 1",
    )
    .bind(call.connectionId, call.tool, call.argsHash, now - REPEAT_WINDOW_S)
    .first<{ outcome: string; result_ref: string | null }>();
  return { started: false, earlier: earlier ?? { outcome: "started", result_ref: null } };
}

export async function finishChange(
  db: D1Database,
  callId: string,
  outcome: CallOutcome,
  resultRef: string | null,
): Promise<void> {
  await db
    .prepare("UPDATE agent_calls SET outcome = ?2, result_ref = ?3 WHERE id = ?1")
    .bind(callId, outcome, resultRef)
    .run();
}

// ── Housekeeping (called from the daily prune) ────────────────────────────────────────────────────

const RATE_KEEP_S = 2 * 24 * 60 * 60;

/** Drop expired sign-in records, spent counters, and history past retention. Live connections are
 *  never touched; an expired or ended one goes only once it is past the history window. */
export async function pruneAgentAccess(db: D1Database, nowSec: number): Promise<number> {
  const historyCutoff = nowSec - AGENT_HISTORY_RETENTION_DAYS * 24 * 60 * 60;
  let removed = 0;
  for (const statement of [
    db.prepare("DELETE FROM agent_oauth_kv WHERE expires_at IS NOT NULL AND expires_at <= ?1").bind(nowSec),
    db.prepare("DELETE FROM agent_rate WHERE window_start < ?1").bind(nowSec - RATE_KEEP_S),
    db
      .prepare("DELETE FROM agent_calls WHERE created_at < ?1 OR (changes_data = 0 AND created_at < ?2)")
      .bind(historyCutoff, nowSec - READ_LOG_RETENTION_DAYS * 24 * 60 * 60),
    db.prepare("DELETE FROM agent_connections WHERE COALESCE(ended_at, expires_at) < ?1").bind(historyCutoff),
  ]) {
    removed += (await statement.run()).meta.changes ?? 0;
  }
  return removed;
}
