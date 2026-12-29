// Connecting an assistant, staying connected, and being cut off (ADR-0007).
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redirectAllowed } from "../worker/agent_access";
import { addressGroup, dropOldestUnapprovedApps, pruneAgentAccess, READ_LOG_RETENTION_DAYS, UNAPPROVED_APPS_KEPT } from "../worker/agent_store";
import { ADMIN_BEARER, BASE, call, get, json, login, post, provision } from "./helpers";
import { askToConnect, CALLBACK, cleanSlate, connect, decide, mcp, PASSWORD, register, start, token, toolNames, use } from "./agent_helpers";

let admin: string;
const outbound = vi.fn();
const realFetch = globalThis.fetch;

beforeEach(async () => {
  await cleanSlate();
  await provision("office.admin", PASSWORD, "admin");
  admin = await login("office.admin", PASSWORD);
  // SEND-FREE: nothing in this feature may make a request to anywhere.
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  expect(outbound).not.toHaveBeenCalled();
});

const newClient = async (): Promise<string> => ((await (await register()).json()) as { client_id: string }).client_id;
const auditRows = async (action: string) =>
  (await env.DB.prepare("SELECT actor_username, target_username, detail FROM audit_log WHERE action = ?").bind(action).all()).results;

describe("finding the door", () => {
  it("tells an assistant without a token where to sign in", async () => {
    const res = await mcp(null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    const resource = await json<Record<string, unknown>>(await call("/.well-known/oauth-protected-resource/mcp"));
    expect(resource).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const server = await json<Record<string, unknown>>(await call("/.well-known/oauth-authorization-server"));
    expect(server).toMatchObject({
      issuer: BASE, authorization_endpoint: `${BASE}/oauth/authorize`, token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`, code_challenge_methods_supported: ["S256"],
    });
  });

  it("is not there at all while the switch is off", async () => {
    const off = { ...env, AGENT_ACCESS_ENABLED: "false" };
    const { default: worker } = await import("../worker/index");
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const at = (path: string, init: RequestInit = {}) => Promise.resolve(worker.fetch(new Request(BASE + path, init), off as never, ctx));
    const { connection, tokens } = await connect(admin, "read").then((c) => ({ connection: c.connectionId, tokens: c.tokens }));
    for (const path of ["/api/agents/connections", "/api/agents/consent?request=x"]) {
      expect((await at(path, { headers: { Cookie: admin } })).status, path).toBe(404);
    }
    const disconnect = await at(`/api/agents/connections/${connection}/disconnect`, { method: "POST", headers: { Cookie: admin } });
    expect(disconnect.status).toBe(404);
    // A token issued earlier is worth nothing: the request never reaches the tools.
    const res = await at("/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(await res.text()).not.toContain("find_jobs");
    for (const path of ["/oauth/token", "/oauth/register"]) {
      expect((await at(path, { method: "POST", body: "{}" })).status, path).toBe(404);
    }
    const session = await json<Record<string, unknown>>(await at("/api/session", { headers: { Cookie: admin } }));
    expect(session.agent_access_enabled).toBe(false);
  });
});

describe("which assistants may ask", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", true],
    ["https://chatgpt.com/connector/oauth/abc_123", true],
    ["http://localhost:9999/callback", true],
    ["http://[::1]:1234/x", true],
    ["https://claude.ai.evil.example/api/mcp/auth_callback", false],
    ["https://claude.ai/api/mcp/auth_callback?next=https://evil.example", false],
    ["https://evil.example/callback", false],
    ["http://claude.ai/api/mcp/auth_callback", false],
    ["http://user:pw@localhost/callback", false],
    ["http://localhost.evil.example/callback", false],
    ["https://localhost/callback", false],
    ["com.example.app:/callback", false],
    ["javascript:alert(1)", false],
    [undefined, false],
  ])("%s → %s", (uri, allowed) => expect(redirectAllowed(uri)).toBe(allowed));

  it("refuses to register one that would send the answer elsewhere", async () => {
    for (const uris of [["https://evil.example/cb"], [CALLBACK, "https://evil.example/cb"], [], undefined]) {
      const res = await register({ redirect_uris: uris });
      expect(res.status, JSON.stringify(uris)).toBe(400);
    }
  });

  it("limits how fast one address can register", async () => {
    const seen: number[] = [];
    for (let i = 0; i < 21; i++) seen.push((await register({}, "203.0.113.200")).status);
    expect(seen.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(seen[20]).toBe(429);
  });

  it("counts an IPv6 caller by its /64, which one computer has to itself", async () => {
    expect(addressGroup("2001:db8:1:2::5")).toBe(addressGroup("2001:0DB8:1:2:ffff:1:2:3"));
    expect(addressGroup("2001:db8:1:2::5")).not.toBe(addressGroup("2001:db8:1:3::5"));
    expect(addressGroup("::1")).toBe("0:0:0:0");
    expect(addressGroup("2001:db8::")).toBe("2001:db8:0:0");
    expect(addressGroup("203.0.113.7")).toBe("203.0.113.7");
    const seen: number[] = [];
    for (let i = 0; i < 21; i++) seen.push((await register({}, `2001:db8:1:2::${i.toString(16)}`)).status);
    expect(seen[20]).toBe(429);
  });

  it("refuses an oversized registration and stores nothing", async () => {
    for (const big of [{ client_name: "x".repeat(20_000) }, { contacts: Array(500).fill("someone@example.com") }]) {
      expect((await register(big)).status).toBe(400);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_oauth_kv").first<{ n: number }>())?.n).toBe(0);
  });

  it("a flood of junk or unused registrations never locks a real person out, and never piles up", async () => {
    const c = await connect(admin, "read");
    await Promise.all(Array.from({ length: 205 }, (_, i) =>
      call("/oauth/register", { method: "POST", headers: { "cf-connecting-ip": `10.0.${i}.1` }, body: "not json" })));
    expect((await register({}, "203.0.113.50")).status).toBe(201);
    const old = Array.from({ length: UNAPPROVED_APPS_KEPT + 20 }, (_, i) =>
      env.DB.prepare("INSERT INTO agent_oauth_kv (key, value, expires_at) VALUES (?1, ?2, unixepoch() + 9999)")
        .bind(`client:stale-${i}`, JSON.stringify({ registrationDate: 1000 + i })));
    await env.DB.batch(old);
    expect((await register({ client_name: "Newest" }, "203.0.113.51")).status).toBe(201);
    const { results } = await env.DB.prepare("SELECT key, value FROM agent_oauth_kv WHERE key LIKE 'client:%'").all<{ key: string; value: string }>();
    expect(results).toHaveLength(UNAPPROVED_APPS_KEPT + 1); // plus the approved one
    expect(results.some((r) => r.key === `client:${c.clientId}`)).toBe(true);
    expect(results.some((r) => r.value.includes("Newest"))).toBe(true);
    expect(results.some((r) => r.key === "client:stale-0")).toBe(false);
    await dropOldestUnapprovedApps(env.DB);
    expect((await mcp(c.tokens.access_token, "tools/list")).status).toBe(200);
  }, 30_000);

  it("a flood while the approval page is open can't remove the app, and one that came earlier leaves no false connection", async () => {
    const flood = () => env.DB.batch(Array.from({ length: UNAPPROVED_APPS_KEPT }, () =>
      env.DB.prepare("INSERT INTO agent_oauth_kv (key, value, expires_at) VALUES (?1, ?2, unixepoch() + 9999)")
        .bind(`client:${crypto.randomUUID()}`, JSON.stringify({ registrationDate: 9_999_999_999 }))));
    const yes = (handle: string) => ({ request: handle, decision: "approve", access: "read", password: PASSWORD });
    const looking = await askToConnect(await newClient());
    expect((await get(admin, `/api/agents/consent?request=${looking.handle}`)).status).toBe(409); // open, not started yet: still held
    await flood();
    await dropOldestUnapprovedApps(env.DB);
    await start(admin);
    expect((await decide(admin, looking.oneTime, yes(looking.handle))).status).toBe(200);

    const late = await askToConnect(await newClient());
    await flood();
    await dropOldestUnapprovedApps(env.DB);
    await start(admin);
    expect((await get(admin, `/api/agents/consent?request=${late.handle}`)).status).toBe(404); // before a password is typed
    const refused = await decide(admin, late.oneTime, yes(late.handle));
    expect([refused.status, await refused.json()]).toEqual([404, { error: "agent_request_expired" }]);
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_connections").first<{ n: number }>())?.n).toBe(1);
    expect(await auditRows("agent_connect")).toHaveLength(1);
  }, 30_000);

  it("clears out finished sign-in requests as new ones arrive, without waiting for the night", async () => {
    await env.DB.batch(Array.from({ length: 15 }, (_, i) =>
      env.DB.prepare("INSERT INTO agent_oauth_kv (key, value, expires_at) VALUES (?1, 'x', unixepoch() - 1)").bind(`old:${i}`)));
    await askToConnect(await newClient());
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_oauth_kv WHERE key LIKE 'old:%'").first<{ n: number }>())?.n).toBe(0);
  });

  it("ignores a request that is huge or does not say which server it is for", async () => {
    const clientId = await newClient();
    const rows = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM agent_oauth_kv").first<{ n: number }>())?.n;
    const before = await rows();
    const asks: Record<string, string>[] = [{ state: "s".repeat(5000) }, { resource: "" }, { resource: "https://other.example/mcp" }];
    for (const over of asks) {
      const { location } = await askToConnect(clientId, over);
      expect(location.searchParams.get("request"), JSON.stringify(over).slice(0, 40)).toBeNull();
    }
    expect(await rows()).toBe(before);
  });

  it("strips characters that could disguise the app's name", async () => {
    const { client_id } = (await (await register({ client_name: "Desk\u202e Hel\u0007per\u200b" })).json()) as { client_id: string };
    await start(admin);
    const ask = await askToConnect(client_id);
    expect(await json(await get(admin, `/api/agents/consent?request=${ask.handle}`))).toMatchObject({ client_name: "Desk Helper" });
  });

  it("sends an unknown assistant to the portal's own page, never to the address it gave", async () => {
    const { res, location } = await askToConnect("nobody", { redirect_uri: "https://evil.example/cb" });
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe(`${BASE}/agents/connect`);
    expect(location.searchParams.get("problem")).toBe("not_recognized");
  });
});

describe("saying yes", () => {
  it("counts only after the person started it from their own page, and once per start", async () => {
    const ask = await askToConnect(await newClient());
    const yes = { request: ask.handle, decision: "approve", access: "read", password: PASSWORD };
    const refused = async (r: Promise<Response>) => {
      const res = await r;
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "agent_not_started_here"]);
    };
    await refused(get(admin, `/api/agents/consent?request=${ask.handle}`)); // a link someone else sent
    await refused(decide(admin, ask.oneTime, yes));
    expect((await start(admin, "https://evil.example")).status).toBe(403); // another site can't start it for them
    expect((await start(admin, null)).status).toBe(403);
    await refused(decide(admin, ask.oneTime, yes));
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_connections").first<{ n: number }>())?.n).toBe(0);
    await provision("other.admin", PASSWORD, "admin");
    await start(await login("other.admin", PASSWORD)); // nor does a colleague's
    await refused(decide(admin, ask.oneTime, yes));
    expect(await json(await start(admin))).toEqual({ ok: true, minutes: 15 });
    expect((await decide(admin, ask.oneTime, yes)).status).toBe(200);
    const second = await askToConnect(await newClient());
    await refused(decide(admin, second.oneTime, { ...yes, request: second.handle }));
  });

  it("shows who is asking and where the answer goes", async () => {
    await start(admin);
    const ask = await askToConnect(await newClient());
    expect(ask.location.pathname).toBe("/agents/connect");
    const view = await json<Record<string, unknown>>(await get(admin, `/api/agents/consent?request=${ask.handle}`));
    expect(view).toEqual({ client_name: "Desk Helper", redirect_host: "127.0.0.1", on_this_computer: true, days: 30 });
  });

  it("needs the password, the choice, the same browser and the portal's own page", async () => {
    await start(admin);
    const ask = await askToConnect(await newClient());
    const yes = { request: ask.handle, decision: "approve", access: "read", password: PASSWORD };
    const status = async (r: Promise<Response>) => [(await r.then((x) => x.clone())).status, ((await (await r).json()) as { error?: string }).error];
    expect(await status(decide(admin, ask.oneTime, yes, "https://evil.example"))).toEqual([403, "forbidden"]);
    expect(await status(decide(admin, ask.oneTime, yes, null))).toEqual([403, "forbidden"]);
    expect(await status(decide(admin, ask.oneTime, { ...yes, password: "wrong" }))).toEqual([403, "agent_password_wrong"]);
    expect(await status(decide(admin, ask.oneTime, { ...yes, password: undefined }))).toEqual([403, "agent_password_wrong"]);
    expect(await status(decide(admin, ask.oneTime, { ...yes, access: undefined }))).toEqual([400, "agent_access_required"]);
    expect(await status(decide(admin, ask.oneTime, { ...yes, access: "everything" }))).toEqual([400, "agent_access_required"]);
    expect(await status(decide(admin, "", yes))).toEqual([404, "agent_request_expired"]); // another browser
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_connections").first<{ n: number }>())?.n).toBe(0);
    expect(await status(decide(admin, ask.oneTime, yes))).toEqual([200, undefined]);
    expect(await status(decide(admin, ask.oneTime, yes))).toEqual([404, "agent_request_expired"]); // once only
  });

  it("locks after five wrong passwords, even for the right one", async () => {
    await start(admin);
    const ask = await askToConnect(await newClient());
    const body = { request: ask.handle, decision: "approve", access: "read" };
    for (let i = 0; i < 5; i++) expect((await decide(admin, ask.oneTime, { ...body, password: `no${i}` })).status).toBe(403);
    expect((await decide(admin, ask.oneTime, { ...body, password: PASSWORD })).status).toBe(429);
  });

  it("is only offered to people allowed to connect an assistant", async () => {
    await provision("field.person", PASSWORD, "submitter");
    const field = await login("field.person", PASSWORD);
    const ask = await askToConnect(await newClient());
    expect((await get(field, `/api/agents/consent?request=${ask.handle}`)).status).toBe(403);
    expect((await decide(field, ask.oneTime, { request: ask.handle, decision: "approve", access: "read", password: PASSWORD })).status).toBe(403);
    expect((await get(field, "/api/agents/connections")).status).toBe(403);
    expect((await call("/api/agents/connections")).status).toBe(401);
    expect((await start(field)).status).toBe(403);
  });

  it("sends a no back to the assistant and keeps nothing", async () => {
    const ask = await askToConnect(await newClient());
    const res = await decide(admin, ask.oneTime, { request: ask.handle, decision: "deny" });
    const back = new URL(((await res.json()) as { redirect_to: string }).redirect_to);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM agent_connections").first<{ n: number }>())?.n).toBe(0);
  });

  it("records the connection in the audit log under the person's name", async () => {
    await connect(admin, "read_write");
    const rows = await auditRows("agent_connect");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_username: "office.admin", target_username: "office.admin" });
    expect(JSON.parse(String(rows[0].detail))).toMatchObject({ app: "Desk Helper", sent_to: "127.0.0.1", access: "read_write" });
  });

  it("stores no password, token or code in the clear", async () => {
    const { tokens } = await connect(admin, "read");
    const dump = JSON.stringify([
      (await env.DB.prepare("SELECT * FROM agent_oauth_kv").all()).results,
      (await env.DB.prepare("SELECT * FROM agent_connections").all()).results,
      (await env.DB.prepare("SELECT * FROM audit_log").all()).results,
    ]);
    for (const secret of [tokens.access_token, tokens.refresh_token, PASSWORD]) expect(dump).not.toContain(secret);
  });
});

describe("being cut off", () => {
  const works = async (t: string) => (await mcp(t, "tools/list")).status;
  const canRefresh = async (c: Awaited<ReturnType<typeof connect>>) =>
    (await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId })).status;

  it("refreshes while the connection is live", async () => {
    const c = await connect(admin, "read");
    const res = await token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await works(((await res.json()) as { access_token: string }).access_token)).toBe(200);
  });

  it("stops at once when the person disconnects it", async () => {
    const c = await connect(admin, "read");
    expect(await works(c.tokens.access_token)).toBe(200);
    expect((await post(admin, `/api/agents/connections/${c.connectionId}/disconnect`)).status).toBe(200);
    expect(await works(c.tokens.access_token)).toBe(401);
    expect(await canRefresh(c)).toBe(400);
    expect((await post(admin, `/api/agents/connections/${c.connectionId}/disconnect`)).status).toBe(200); // harmless twice
    expect(await auditRows("agent_disconnect")).toHaveLength(1);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the password changes", () => call("/api/internal/admin/users/reset", {
      method: "POST", bearer: ADMIN_BEARER, body: JSON.stringify({ username: "office.admin", password: "a brand new password" }) })],
    ["the password hash changes by any route", () => env.DB.prepare("UPDATE users SET password_hash = 'x' WHERE username = 'office.admin'").run()],
    ["the account is disabled", () => env.DB.prepare("UPDATE users SET disabled = 1 WHERE username = 'office.admin'").run()],
    ["the account is removed", () => env.DB.prepare("DELETE FROM users WHERE username = 'office.admin'").run()],
    ["the person loses the permission", () => env.DB.prepare("UPDATE users SET role = 'submitter' WHERE username = 'office.admin'").run()],
    ["thirty days pass", () => env.DB.prepare("UPDATE agent_connections SET expires_at = unixepoch() - 1").run()],
  ])("stops when %s", async (_what, change) => {
    const c = await connect(admin, "read");
    expect(await works(c.tokens.access_token)).toBe(200);
    await change();
    expect(await works(c.tokens.access_token)).toBe(401);
    expect(await canRefresh(c)).toBe(400);
  });

  it("keeps working when the person signs out of the website", async () => {
    const c = await connect(admin, "read");
    await post(admin, "/api/logout");
    expect((await use(c.tokens.access_token, "whoami")).refused).toBe(false);
  });

  it("lists a connection as stopped, and why, whenever it would be refused", async () => {
    const c = await connect(admin, "read");
    const list = async () => {
      const res = await get(admin, "/api/agents/connections");
      const raw = await res.text();
      const { password_hash } = (await env.DB.prepare("SELECT password_hash FROM users WHERE username='office.admin'").first<{ password_hash: string }>())!;
      expect(raw).not.toMatch(/password_hash|credential_tag/);
      expect(raw).not.toContain(password_hash);
      return (JSON.parse(raw) as { connections: { id: string; ended: string | null }[] }).connections.find((x) => x.id === c.connectionId)?.ended;
    };
    expect(await list()).toBeNull();
    await provision("away.manager", PASSWORD, "manager");
    await env.DB.prepare("UPDATE agent_connections SET user_id = (SELECT id FROM users WHERE username='away.manager'), credential_tag = 'x'").run();
    expect(await list()).toBe("password_changed");
    const { credentialTag } = await import("../worker/agent_store");
    const away = (await env.DB.prepare("SELECT id, password_hash FROM users WHERE username='away.manager'").first<{ id: number; password_hash: string }>())!;
    await env.DB.prepare("UPDATE agent_connections SET credential_tag = ?1").bind(await credentialTag(away.id, away.password_hash)).run();
    expect(await list()).toBe("not_allowed"); // a manager may not connect one
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE username='away.manager'").run();
    expect(await list()).toBe("account_disabled");
  });

  it("keeps look-ups for 30 days and changes for a year", async () => {
    const day = 86_400;
    const now = Math.floor(Date.now() / 1000);
    const row = (id: string, changes: number, age: number) =>
      env.DB.prepare("INSERT INTO agent_calls (id, connection_id, user_id, tool, changes_data, args_hash, outcome, created_at) VALUES (?1,'c',1,'t',?2,'h','ok',?3)")
        .bind(id, changes, now - age * day);
    await env.DB.batch([
      row("read-new", 0, READ_LOG_RETENTION_DAYS - 1), row("read-old", 0, READ_LOG_RETENTION_DAYS + 1), row("change-new", 1, 364), row("change-old", 1, 366),
    ]);
    await pruneAgentAccess(env.DB, now);
    expect((await env.DB.prepare("SELECT id FROM agent_calls ORDER BY id").all()).results).toEqual([{ id: "change-new" }, { id: "read-new" }]);
  });

  it("replaces the earlier connection when the same assistant connects again", async () => {
    const c = await connect(admin, "read");
    await start(admin);
    const ask = await askToConnect(c.clientId);
    expect((await decide(admin, ask.oneTime, { request: ask.handle, decision: "approve", access: "read", password: PASSWORD })).status).toBe(200);
    expect(await works(c.tokens.access_token)).toBe(401);
    const { connections } = await json<{ connections: { ended: string | null }[] }>(await get(admin, "/api/agents/connections"));
    expect(connections.map((x) => x.ended)).toEqual([null, "replaced"]);
  });

  it("lets an admin end someone else's, and nobody else", async () => {
    await env.DB.prepare("INSERT INTO role_capabilities (role_key, capability_key) VALUES ('manager','cap.agents.connect')").run();
    for (const name of ["manager.a", "manager.b"]) await provision(name, PASSWORD, "manager");
    const a = await login("manager.a", PASSWORD);
    const b = await login("manager.b", PASSWORD);
    const c = await connect(a, "read");
    const seenByB = await json<{ connections: unknown[] }>(await get(b, "/api/agents/connections"));
    expect(seenByB.connections).toEqual([]);
    expect((await post(b, `/api/agents/connections/${c.connectionId}/disconnect`)).status).toBe(404);
    expect(await works(c.tokens.access_token)).toBe(200);
    const seenByAdmin = await json<{ connections: { person: string; mine: boolean }[] }>(await get(admin, "/api/agents/connections"));
    expect(seenByAdmin.connections).toMatchObject([{ person: "manager.a", mine: false }]);
    expect((await post(admin, `/api/agents/connections/${c.connectionId}/disconnect`)).status).toBe(200);
    expect(await works(c.tokens.access_token)).toBe(401);
  });
});

describe("what /mcp accepts", () => {
  it("takes a token only from the header, and only the portal's own", async () => {
    const { tokens } = await connect(admin, "read");
    expect((await mcp("not:a:token", "tools/list")).status).toBe(401);
    expect((await mcp(ADMIN_BEARER, "tools/list")).status).toBe(401);
    expect((await call(`/mcp?access_token=${tokens.access_token}`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call("/mcp", { method: "POST", cookie: admin, body: "{}" })).status).toBe(401); // a signed-in browser is not a token
    expect((await call("/api/session", { bearer: tokens.access_token })).status).toBe(401); // and a token is not a session
    expect((await call("/api/po/drafts", { method: "POST", bearer: tokens.access_token, body: "{}" })).status).toBe(401);
  });

  it("refuses other websites, other methods, batches, and anything huge or deeply nested", async () => {
    const { tokens } = await connect(admin, "read");
    const t = tokens.access_token;
    expect((await mcp(t, "tools/list", {}, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await mcp(t, "tools/list", {}, { Origin: "https://claude.ai" })).status).toBe(200);
    expect((await call("/mcp", { bearer: t })).status).toBe(405);
    const raw = (body: string) => call("/mcp", { method: "POST", bearer: t, body, headers: { accept: "application/json, text/event-stream" } });
    expect((await raw("[]")).status).toBe(400);
    expect((await raw('[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]')).status).toBe(400);
    expect((await raw("{nope")).status).toBe(400);
    expect((await raw(JSON.stringify({ a: "x".repeat(300_000) }))).status).toBe(413);
    expect((await raw('{"a":'.repeat(60) + "1" + "}".repeat(60))).status).toBe(400);
    expect((await raw('{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{}}')).status).toBe(400);
  });

  it("is never cached", async () => {
    const { tokens } = await connect(admin, "read");
    for (const res of [
      await mcp(tokens.access_token, "tools/list"), await mcp(null, "tools/list"), await get(admin, "/api/agents/connections"),
      await call("/.well-known/oauth-authorization-server"),
    ]) expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("offers drafts only when the person allowed them", async () => {
    const readOnly = await toolNames((await connect(admin, "read")).tokens.access_token);
    expect(readOnly).toContain("find_jobs");
    expect(readOnly.filter((n) => /save|create|update/.test(n))).toEqual([]);
    const both = await toolNames((await connect(admin, "read_write")).tokens.access_token);
    expect(both.filter((n) => !readOnly.includes(n))).toEqual([
      "create_task", "save_purchase_order_draft", "save_rfq_draft", "save_subcontract_draft", "update_task",
    ]);
  });

  it("refuses a tool that was not offered, by name", async () => {
    const { tokens } = await connect(admin, "read");
    const reply = await use(tokens.access_token, "create_task", { job_id: "JOB-1", description: "x" });
    expect(reply.refused).toBe(true);
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM task_assignments").first<{ n: number }>())?.n ?? 0).toBe(0);
  });
});
