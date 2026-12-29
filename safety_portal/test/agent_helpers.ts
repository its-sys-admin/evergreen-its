// Drives the real connect flow the way an assistant and a person do, so the agent tests exercise the
// sign-in library, the consent page's API and /mcp together rather than a shortcut around them.
import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { BASE, call } from "./helpers";

export const CALLBACK = "http://127.0.0.1:43117/callback";
export const PASSWORD = "correct horse battery";

/** Tests in one file share a database. Clear what these suites write; migration-seeded rows stay. */
export async function cleanSlate(extra: string[] = []): Promise<void> {
  await env.DB.batch(
    [...extra, "agent_calls", "agent_connections", "agent_oauth_kv", "agent_rate", "audit_log", "users"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.prepare("DELETE FROM role_capabilities WHERE capability_key = 'cap.agents.connect' AND role_key <> 'admin'").run();
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export interface Tokens {
  access_token: string;
  refresh_token: string;
  scope: string;
  expires_in: number;
}
export interface Connected {
  clientId: string;
  tokens: Tokens;
  connectionId: string;
}

export function register(body: Record<string, unknown> = {}, ip = "203.0.113.7"): Promise<Response> {
  return call("/oauth/register", {
    method: "POST",
    headers: { "cf-connecting-ip": ip },
    body: JSON.stringify({
      client_name: "Desk Helper", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], ...body,
    }),
  });
}

/** Steps up to the portal's own page: returns the one-time handle and the browser's cookie for it. */
export async function askToConnect(clientId: string, over: Record<string, string> = {}, ip = "203.0.113.9") {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256",
    state: "st-1", scope: "portal:read portal:write", resource: `${BASE}/mcp`, ...over,
  });
  for (const [k, v] of Object.entries(over)) if (v === "") query.delete(k);
  const res = await SELF.fetch(`${BASE}/oauth/authorize?${query}`, { redirect: "manual", headers: { "cf-connecting-ip": ip } });
  const location = new URL(res.headers.get("location") ?? "/", BASE);
  return { res, location, verifier, handle: location.searchParams.get("request") ?? "", oneTime: (res.headers.get("set-cookie") ?? "").split(";")[0] };
}

export function decide(session: string, oneTime: string, body: Record<string, unknown>, origin: string | null = BASE): Promise<Response> {
  return call("/api/agents/consent", {
    method: "POST", cookie: `${session}; ${oneTime}`, headers: origin === null ? {} : { Origin: origin }, body: JSON.stringify(body),
  });
}

/** What pressing "Connect an assistant" on the Connected agents page does. */
export function start(session: string, origin: string | null = BASE): Promise<Response> {
  return call("/api/agents/start", { method: "POST", cookie: session, headers: origin === null ? {} : { Origin: origin }, body: "{}" });
}

export function token(form: Record<string, string>): Promise<Response> {
  return call("/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(),
  });
}

/** The whole thing: an assistant registers, the person approves it, the assistant gets its token. */
export async function connect(session: string, access: "read" | "read_write", password = PASSWORD): Promise<Connected> {
  const registered = await register({}, `198.51.100.${Math.floor(Math.random() * 250)}`);
  expect(registered.status, await registered.clone().text()).toBe(201);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  expect((await start(session)).status).toBe(200);
  const ask = await askToConnect(clientId);
  expect(ask.res.status).toBe(302);
  const approved = await decide(session, ask.oneTime, { request: ask.handle, decision: "approve", access, password });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const back = new URL(((await approved.json()) as { redirect_to: string }).redirect_to);
  expect(back.origin + back.pathname).toBe(CALLBACK);
  const issued = await token({
    grant_type: "authorization_code", code: back.searchParams.get("code") ?? "", redirect_uri: CALLBACK, client_id: clientId,
    code_verifier: ask.verifier, resource: `${BASE}/mcp`,
  });
  expect(issued.status, await issued.clone().text()).toBe(200);
  const list = await call("/api/agents/connections", { cookie: session });
  const { connections } = (await list.json()) as { connections: { id: string; ended: string | null }[] };
  return { clientId, tokens: (await issued.json()) as Tokens, connectionId: connections.filter((c) => c.ended === null)[0].id };
}

let nextId = 1;
export function mcp(accessToken: string | null, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return call("/mcp", {
    method: "POST",
    ...(accessToken === null ? {} : { bearer: accessToken }),
    headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
}

/** One JSON-RPC answer. Clients on the older protocol get it as a one-event stream, newer ones as JSON. */
export async function answer<T>(res: Response): Promise<T> {
  const raw = await res.text();
  return JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data: "))[0].slice(6)) as T;
}

export interface ToolReply {
  refused: boolean;
  text: string;
  data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}
export async function use(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const res = await mcp(accessToken, "tools/call", { name, arguments: args });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await answer<{ result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } }>(res);
  if (!body.result) return { refused: true, text: body.error?.message ?? "", data: null };
  const text = body.result.content[0].text;
  const json = text.indexOf("\n{");
  return { refused: body.result.isError === true, text, data: json < 0 ? null : JSON.parse(text.slice(json + 1)) };
}
export async function toolNames(accessToken: string): Promise<string[]> {
  const res = await mcp(accessToken, "tools/list");
  expect(res.status, await res.clone().text()).toBe(200);
  return (await answer<{ result: { tools: { name: string }[] } }>(res)).result.tools.map((t) => t.name).sort();
}
