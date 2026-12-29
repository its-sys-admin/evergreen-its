// AGENT ACCESS — connecting a person's own AI assistant to the portal (ADR-0007).
//
// THE SHAPE. An assistant finds `/mcp`, is told to sign in, registers itself, and sends the person
// to `/oauth/authorize`. The person lands on the portal's own page (/agents/connect), signed in as
// usual, sees what is asking and where it will send the answer, chooses what it may do, and types
// their password. The assistant then holds a token that names ONE row in agent_connections, and
// every request it makes re-reads that row and the person's account before anything runs.
//
// WHO IT IS. The assistant acts as that person, through the website's own routes (agent_dispatch.ts),
// holding a list of routes with no generate, approve or send in it. It can be given less than the
// person has, never more.
//
// SEND-FREE (Invariant 1). Nothing here makes an outbound request. The sign-in library can, in modes
// that fetch a client's published metadata; those stay off, and test/agent-access.test.ts fails if
// the global fetch is ever called.
//
// DARK by default: while AGENT_ACCESS_ENABLED is not "true" every path here falls through to what
// the portal did before this file existed.
import {
  AuthorizationError, OAuthAuthorizationServer, OAuthError, OAuthResourceServer,
  type ConsentDescription, type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { portalCaller } from "./agent_dispatch";
import { answerMcp } from "./agent_server";
import {
  ACCESS_TOKEN_TTL_S, AGENT_CAP, CONNECTION_TTL_S, addressBucket, checkConnection, countHit, credentialTag, endConnectionStmt,
  dropOldestUnapprovedApps, HELD_APP, insertConnectionStmts, listConnections, oauthKeyValue, sha256Hex, touchConnection,
  type AgentAccess, type AgentConnection, type AgentPerson,
} from "./agent_store";
import { auditStmt, auditStmtIfChanged } from "./audit";
import { resolveCapabilities, validateUser } from "./auth";
import type { FieldopsApp, FieldopsGates } from "./fieldops_gates";
import { jsonDepthExceeds, MAX_VALUES_DEPTH } from "./json_depth";
import type { Env, Vars } from "./types";

type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
type OAuthEnv = Env & { OAUTH_KV: KVNamespace };
interface TokenProps {
  connectionId: string;
}
interface LiveProps {
  connection: AgentConnection;
  person: AgentPerson;
}

const SCOPE_READ = "portal:read";
const SCOPE_WRITE = "portal:write";
const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_REGISTRATION_CHARS = 8 * 1024;
const MAX_AUTHORIZE_QUERY = 4096;
const CONSENT_TTL_S = 600;
/** How long after pressing "Connect an assistant" a person can approve one. */
const START_TTL_S = 15 * 60;
const PASSWORD_TRIES = 5;
const PASSWORD_WINDOW_S = 15 * 60;
const REQUESTS_PER_MINUTE = 120;

export const agentAccessEnabled = (env: Env): boolean => env.AGENT_ACCESS_ENABLED === "true";

// ── Which assistants may sign in ──────────────────────────────────────────────────────────────────

/** Where a sign-in may be sent. Anyone can register an assistant under any name, so the name proves
 *  nothing; the answer only ever goes to the published callback address of an assistant people use,
 *  or to the person's own computer (desktop and command-line apps). Adding one is a code change,
 *  reviewed like any other.
 *
 *  This does NOT prove whose assistant it is: chatgpt.com and the rest are shared by everyone who
 *  uses them. What stops a link sent by someone else is that an approval counts only after the
 *  person pressed "Connect an assistant" on their own page (CONNECT_STARTED below). */
const REDIRECT_ALLOWED: readonly RegExp[] = [
  /^https:\/\/claude\.(?:ai|com)\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/,
  /^https:\/\/teams\.microsoft\.com\/api\/platform\/v1\.0\/oAuthRedirect$/,
  /^https:\/\/www\.cursor\.com\/agents\/mcp\/oauth\/callback$/,
  /^https:\/\/vscode\.dev\/redirect$/,
];
export function redirectAllowed(uri: unknown): boolean {
  if (typeof uri !== "string" || uri.length > 512) return false;
  if (REDIRECT_ALLOWED.some((re) => re.test(uri))) return true;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password;
}

/** Web pages that may call /mcp from a browser. Assistants call it from a server or an app, which
 *  sends no Origin; an unlisted one is some other website, and is refused. */
const ORIGINS_ALLOWED = new Set(["https://claude.ai", "https://claude.com", "https://chatgpt.com"]);

// ── The sign-in library, one instance per origin ──────────────────────────────────────────────────

interface Doors {
  signIn: OAuthAuthorizationServer<OAuthEnv>;
  mcp: OAuthResourceServer<OAuthEnv, LiveProps>;
}

const oauthEnv = (env: Env): OAuthEnv => ({ ...env, OAUTH_KV: oauthKeyValue(env.DB) });

function openDoors(origin: string, app: FieldopsApp, cookieName: string): Doors {
  const resource = origin + MCP_PATH;
  const signIn = new OAuthAuthorizationServer<OAuthEnv>({
    issuer: origin,
    resources: [resource],
    defaultResource: resource,
    authorizeEndpoint: `${origin}/oauth/authorize`,
    tokenEndpoint: `${origin}/oauth/token`,
    clientRegistrationEndpoint: `${origin}/oauth/register`,
    scopesSupported: [SCOPE_READ, SCOPE_WRITE],
    accessTokenTTL: ACCESS_TOKEN_TTL_S,
    refreshTokenTTL: CONNECTION_TTL_S,
    clientRegistrationCallback: ({ clientMetadata }) => {
      // The library would store up to 1 MiB of whatever is sent, for 90 days.
      if (JSON.stringify(clientMetadata).length > MAX_REGISTRATION_CHARS) {
        return { code: "invalid_client_metadata", description: "That registration is too large.", status: 400 };
      }
      const uris = clientMetadata.redirect_uris;
      if (Array.isArray(uris) && uris.length > 0 && uris.length <= 10 && uris.every(redirectAllowed)) return undefined;
      return { code: "invalid_redirect_uri", description: "This portal does not accept sign-ins from that app.", status: 400 };
    },
    // A refresh is a request like any other: the connection has to be live to get a new token.
    tokenExchangeCallback: async ({ props, env }) => {
      const check = await checkConnection(env.DB, String((props as TokenProps | undefined)?.connectionId ?? ""));
      if (!check.ok) throw new OAuthError("invalid_grant", { description: "This connection has ended. Connect again." });
      return undefined;
    },
  });
  const mcp = new OAuthResourceServer<OAuthEnv, LiveProps>({
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      bearer_methods_supported: ["header"],
      resource_name: "Project portal",
    },
    // The token names a connection; the row decides. Not live → "invalid token" → sign in again.
    validateToken: (env) => async (forResource, token) => {
      const valid = await signIn.validateToken<TokenProps>(forResource, token, env);
      if (!valid) return null;
      const check = await checkConnection(env.DB, valid.props.connectionId);
      if (!check.ok || String(check.person.id) !== valid.userId) return null;
      return { ...valid, props: { connection: check.connection, person: check.person } };
    },
    handler: {
      fetch: (request, env, ctx) => serveMcp(request, env, ctx, ctx.props, { app, origin, cookieName }),
    },
  });
  return { signIn, mcp };
}

const refuse = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }, { status, headers });

/** Read at most MAX_BODY_BYTES. Null = too big. */
async function readCapped(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** One message from a connected assistant. The token and the connection are already checked. */
async function serveMcp(
  request: Request,
  env: OAuthEnv,
  ctx: ExecutionContext,
  { connection, person }: LiveProps,
  portal: { app: FieldopsApp; origin: string; cookieName: string },
): Promise<Response> {
  if (request.method !== "POST") return refuse(405, "Use POST.", { Allow: "POST" });
  if (!(await countHit(env.DB, `requests:${connection.id}`, REQUESTS_PER_MINUTE, 60))) {
    return refuse(429, "Too many requests. Wait a minute.", { "Retry-After": "60" });
  }
  const text = await readCapped(request);
  if (text === null) return refuse(413, "That request is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "That is not valid JSON.");
  }
  // One message per request: a batch would carry any number of calls past the limits above.
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(400, "Send one message at a time.");
  if (jsonDepthExceeds(body, MAX_VALUES_DEPTH)) return refuse(400, "That request is nested too deeply.");
  // Listening for changes holds a connection open, and this server never has any to announce.
  if (["subscriptions/listen", "events/stream"].includes(String((body as { method?: unknown }).method))) {
    return refuse(400, "This portal does not send notifications.");
  }

  await touchConnection(env.DB, connection.id);
  const { OAUTH_KV: _unused, ...portalEnv } = env;
  return answerMcp(
    request, body,
    {
      connection, person,
      capabilities: await resolveCapabilities(person.role, env.DB),
      portal: portalCaller({ ...portal, env: { ...portalEnv, AGENT_CONNECTION_ID: connection.id }, ctx, person }),
    },
    env.DB,
  );
}

// ── Routes ────────────────────────────────────────────────────────────────────────────────────────

const CONSENT_VIEW = "consent-view:";
const CONNECT_STARTED = "connect-started:";
interface ConsentView {
  client_id: string;
  client_name: string;
  redirect_host: string;
  on_this_computer: boolean;
}

export function registerAgentAccess(app: FieldopsApp, gates: FieldopsGates, options: { cookieName: string }): void {
  // Building the two library objects is pure configuration, so they are kept per origin. An origin
  // is a hostname routed to this Worker, of which there are one or two; the cap is for the rest.
  const doors = new Map<string, Doors>();
  const doorsFor = (origin: string): Doors => {
    let found = doors.get(origin);
    if (!found) {
      if (doors.size >= 8) doors.clear();
      found = openDoors(origin, app, options.cookieName);
      doors.set(origin, found);
    }
    return found;
  };
  const originOf = (c: Ctx): string => new URL(c.req.url).origin;
  const helpers = (c: Ctx): OAuthHelpers => doorsFor(originOf(c)).signIn.getOAuthApi(oauthEnv(c.env));

  /** Off → carry on as if none of this were here. On → never cached. */
  const whenEnabled = createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) => {
    await next();
    if (agentAccessEnabled(c.env)) c.header("Cache-Control", "no-store");
  });
  const limit = (kind: string, hits: number, windowS: number) =>
    createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) => {
      if (!agentAccessEnabled(c.env)) return next();
      if (!(await countHit(c.env.DB, await addressBucket(kind, c.req.raw, c.env.SESSION_SIGNING_SECRET), hits, windowS))) {
        return c.json({ error: "temporarily_unavailable", error_description: "Too many requests. Try again later." }, 429, {
          "Retry-After": String(windowS),
        });
      }
      return next();
    });

  // ── For the assistant ──
  app.all(MCP_PATH, whenEnabled, async (c, next) => {
    if (!agentAccessEnabled(c.env)) return next();
    const from = c.req.header("Origin");
    if (from !== undefined && from !== originOf(c) && !ORIGINS_ALLOWED.has(from)) return refuse(403, "This website may not use the portal.");
    return doorsFor(originOf(c)).mcp.fetch(c.req.raw, oauthEnv(c.env), c.executionCtx as ExecutionContext);
  });
  app.get("/.well-known/oauth-protected-resource/mcp", whenEnabled, async (c, next) => {
    if (!agentAccessEnabled(c.env)) return next();
    return doorsFor(originOf(c)).mcp.fetch(c.req.raw, oauthEnv(c.env), c.executionCtx as ExecutionContext);
  });
  const signInDoor = async (c: Ctx, next: () => Promise<void>): Promise<Response | void> => {
    if (!agentAccessEnabled(c.env)) return next();
    return doorsFor(originOf(c)).signIn.fetch(c.req.raw, oauthEnv(c.env), c.executionCtx as ExecutionContext);
  };
  app.get("/.well-known/oauth-authorization-server", whenEnabled, signInDoor);
  app.post("/oauth/token", whenEnabled, limit("token", 300, 600), signInDoor);
  app.post("/oauth/register", whenEnabled, limit("register", 20, 3600), async (c, next) => {
    const answer = await signInDoor(c, next);
    if (answer?.status === 201) await dropOldestUnapprovedApps(c.env.DB);
    return answer;
  });

  // The assistant sends the person here. Nothing is decided on this request: it checks who is
  // asking, remembers it, and hands over to the portal's own page.
  app.get("/oauth/authorize", whenEnabled, limit("authorize", 60, 600), async (c, next) => {
    if (!agentAccessEnabled(c.env)) return next();
    // An assistant says which server it is signing in to. One that does not may be about to hand
    // the portal's key to some other server that pointed it here, and the library would let it.
    const asked = new URL(c.req.url);
    if (asked.search.length > MAX_AUTHORIZE_QUERY || !asked.searchParams.get("resource")) {
      return c.redirect("/agents/connect?problem=not_recognized", 302);
    }
    const oauth = helpers(c);
    let view: ConsentDescription;
    let consent: { handle: string; headers: Headers };
    try {
      const request = await oauth.parseAuthRequest(c.req.raw);
      view = await oauth.describeConsent(request);
      if (!redirectAllowed(view.redirectUri)) return c.redirect("/agents/connect?problem=not_allowed", 302);
      consent = await oauth.beginConsent(request);
    } catch (e) {
      if (!(e instanceof AuthorizationError)) throw e;
      // Only an error raised after the app and its address were checked carries a redirect.
      return e.redirectTo !== undefined && redirectAllowed(e.redirectUri)
        ? c.redirect(e.redirectTo, 302)
        : c.redirect("/agents/connect?problem=not_recognized", 302);
    }
    const stored: ConsentView = {
      client_id: view.clientId,
      // Shown to the person who decides, so nothing that hides or reorders the text around it.
      client_name: view.clientName.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120),
      redirect_host: view.redirectHost,
      on_this_computer: view.redirectIsLoopback,
    };
    await oauthKeyValue(c.env.DB).put(CONSENT_VIEW + (await sha256Hex(consent.handle)), JSON.stringify(stored), {
      expirationTtl: CONSENT_TTL_S,
    });
    const headers = new Headers(consent.headers);
    headers.set("Location", `/agents/connect?request=${encodeURIComponent(consent.handle)}`);
    return new Response(null, { status: 302, headers });
  });

  // ── For the person, on the website ──
  const readView = async (c: Ctx, handle: string): Promise<ConsentView | null> =>
    handle === "" || handle.length > 256 ? null
      : ((await oauthKeyValue(c.env.DB).get(CONSENT_VIEW + (await sha256Hex(handle)), "json")) as ConsentView | null);
  const person = gates.requireSession;
  const allowed = gates.requireCapability(AGENT_CAP);
  const enabledApi = createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) =>
    agentAccessEnabled(c.env) ? next() : c.json({ error: "not_found" }, 404));

  const startedHere = async (c: Ctx): Promise<boolean> =>
    (await oauthKeyValue(c.env.DB).get(CONNECT_STARTED + c.get("session").sub)) !== null;

  // The person says "I am about to connect one". Without this, an approval link sent by someone
  // else would look the same as their own.
  app.post("/api/agents/start", whenEnabled, enabledApi, person, allowed, async (c) => {
    if (c.req.header("Origin") !== originOf(c)) return c.json({ error: "forbidden" }, 403);
    await oauthKeyValue(c.env.DB).put(CONNECT_STARTED + c.get("session").sub, "1", { expirationTtl: START_TTL_S });
    return c.json({ ok: true, minutes: START_TTL_S / 60 });
  });

  app.get("/api/agents/consent", whenEnabled, enabledApi, person, allowed, async (c) => {
    const view = await readView(c, c.req.query("request") ?? "");
    if (!view || !(await helpers(c).lookupClient(view.client_id))) return c.json({ error: "agent_request_expired" }, 404);
    // Someone allowed to answer is looking at it: a flood of new registrations must not push this
    // app out before they do.
    await oauthKeyValue(c.env.DB).put(HELD_APP + view.client_id, "1", { expirationTtl: CONSENT_TTL_S });
    if (!(await startedHere(c))) return c.json({ error: "agent_not_started_here" }, 409);
    return c.json({
      client_name: view.client_name, redirect_host: view.redirect_host, on_this_computer: view.on_this_computer,
      days: CONNECTION_TTL_S / 86_400,
    });
  });

  app.post("/api/agents/consent", whenEnabled, enabledApi, person, allowed, async (c) => {
    // The one request that hands access to something outside the portal. It must come from the
    // portal's own page, and the person must prove they are there by typing their password: a
    // signed-in browser left open is not enough.
    if (c.req.header("Origin") !== originOf(c)) return c.json({ error: "forbidden" }, 403);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ error: "bad_request" }, 400);
    const handle = typeof body.request === "string" ? body.request : "";
    const view = await readView(c, handle);
    if (!view) return c.json({ error: "agent_request_expired" }, 404);
    const oauth = helpers(c);
    const forget = (): Promise<unknown> =>
      sha256Hex(handle).then((h) => oauthKeyValue(c.env.DB).delete(CONSENT_VIEW + h));
    const session = c.get("session");

    if (body.decision === "deny") {
      try {
        const denied = await oauth.denyConsent(c.req.raw, handle);
        await forget();
        return withHeaders(c.json({ redirect_to: denied.redirectTo }), denied.headers);
      } catch (e) {
        if (e instanceof AuthorizationError) return c.json({ error: "agent_request_expired" }, 404);
        throw e;
      }
    }
    if (body.decision !== "approve") return c.json({ error: "bad_request" }, 400);
    const access: AgentAccess | null = body.access === "read" || body.access === "read_write" ? body.access : null;
    if (access === null) return c.json({ error: "agent_access_required" }, 400);
    if (!(await startedHere(c))) return c.json({ error: "agent_not_started_here" }, 409);
    const password = typeof body.password === "string" ? body.password : "";
    if (password === "" || password.length > 256) return c.json({ error: "agent_password_wrong" }, 403);
    if (!(await countHit(c.env.DB, `consent-password:${session.sub}`, PASSWORD_TRIES, PASSWORD_WINDOW_S))) {
      return c.json({ error: "agent_password_locked" }, 429);
    }
    const user = await validateUser(c.env, session.username, password);
    if (!user || user.id !== session.sub) return c.json({ error: "agent_password_wrong" }, 403);
    const account = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?1").bind(user.id).first<{ password_hash: string }>();
    if (!account) return c.json({ error: "forbidden" }, 403);

    const scope = access === "read_write" ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];
    if (!(await oauth.lookupClient(view.client_id))) return c.json({ error: "agent_request_expired" }, 404);
    let approved: Awaited<ReturnType<OAuthHelpers["approveConsent"]>>;
    try {
      approved = await oauth.approveConsent(c.req.raw, handle, { scope });
    } catch (e) {
      if (e instanceof AuthorizationError) return c.json({ error: "agent_request_expired" }, 404);
      throw e;
    }
    await forget();
    await oauthKeyValue(c.env.DB).delete(CONNECT_STARTED + session.sub);
    const connectionId = crypto.randomUUID();
    // Before the connection is written, so one that could not be finished is never listed or audited.
    // The code goes nowhere until the write succeeds, and is refused without its connection.
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: String(user.id), metadata: { connectionId }, scope,
      props: { connectionId } satisfies TokenProps,
    });
    await c.env.DB.batch([
      ...insertConnectionStmts(
        c.env.DB,
        {
          id: connectionId, user_id: user.id, client_id: approved.request.clientId, client_name: view.client_name,
          redirect_host: view.redirect_host, access,
        },
        await credentialTag(user.id, account.password_hash),
      ),
      auditStmt(c, session.username, "agent_connect", session.username, {
        connection_id: connectionId, app: view.client_name, sent_to: view.redirect_host, access,
      }),
    ]);
    return withHeaders(c.json({ redirect_to: redirectTo }), approved.headers);
  });

  // GET — this person's connections and what they changed. An admin also sees everyone else's, so a
  // connection made by someone who is away can still be ended.
  app.get("/api/agents/connections", whenEnabled, enabledApi, person, allowed, async (c) => {
    const session = c.get("session");
    const everyone = c.get("role") === "admin";
    const [connections, { results: changes }] = await Promise.all([
      listConnections(c.env.DB, session.sub, everyone),
      c.env.DB
        .prepare(
          "SELECT k.connection_id, k.tool, k.outcome, k.result_ref, k.created_at FROM agent_calls k " +
            "WHERE k.changes_data = 1 AND (?1 = 1 OR k.user_id = ?2) ORDER BY k.created_at DESC LIMIT 50",
        )
        .bind(everyone ? 1 : 0, session.sub)
        .all(),
    ]);
    return c.json({
      connections: connections.map((r) => ({
        id: r.id, mine: r.user_id === session.sub, person: r.username, client_name: r.client_name, redirect_host: r.redirect_host,
        access: r.access, created_at: r.created_at, expires_at: r.expires_at, last_used_at: r.last_used_at, ended: r.ended,
      })),
      changes,
      address: originOf(c) + MCP_PATH,
    });
  });

  app.post("/api/agents/connections/:id/disconnect", whenEnabled, enabledApi, person, allowed, async (c) => {
    const session = c.get("session");
    const id = c.req.param("id");
    const row = await c.env.DB
      .prepare("SELECT a.user_id, a.client_name, u.username FROM agent_connections a LEFT JOIN users u ON u.id = a.user_id WHERE a.id = ?1")
      .bind(id)
      .first<{ user_id: number; client_name: string; username: string | null }>();
    if (!row || (row.user_id !== session.sub && c.get("role") !== "admin")) return c.json({ error: "not_found" }, 404);
    await c.env.DB.batch([
      endConnectionStmt(c.env.DB, id, session.username, "disconnected"),
      auditStmtIfChanged(c, session.username, "agent_disconnect", row.username, { connection_id: id, app: row.client_name }),
    ]);
    return c.json({ ok: true });
  });
}

/** Carry the library's own headers (it clears its one-time cookie) onto a JSON answer. */
function withHeaders(response: Response, extra: Headers): Response {
  const out = new Response(response.body, response);
  extra.forEach((value, name) => {
    if (name.toLowerCase() === "set-cookie") out.headers.append("Set-Cookie", value);
  });
  return out;
}
