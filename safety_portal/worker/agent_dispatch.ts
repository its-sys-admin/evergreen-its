// AGENT ACCESS — how a tool reaches portal data (ADR-0007).
//
// A tool never runs SQL. It calls the SAME route the website calls, in process, as the person who
// connected the assistant: a session cookie is signed for that one request, so requireSession, the
// capability gate, the ownership rules, input validation, money recomputation and the audit row all
// run exactly as they do for a click. If the person cannot do it on the website, the route says no.
//
// AGENT_ROUTES is the complete list of routes an assistant can reach. A tool names an ENTRY, never
// a path, so a route that is not listed here is unreachable whatever a tool or a model asks for.
// Left out on purpose: everything that generates, approves, sends, cancels, supersedes, signs or
// submits; vendor and contact edits (an email address there decides who a document is sent to);
// payments; vendor estimates; accounts; configuration; publishing; every /internal/ surface.
// test/agent-tools.test.ts fails if an entry of one of those kinds is ever added.
//
// The signed cookie lives only inside callPortal(). It is never returned, logged or stored.
import type { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import { errorText } from "../src/lib/errorCopy";
import type { AgentPerson } from "./agent_store";
import type { Env, SessionClaims, Vars } from "./types";

interface AgentRoute {
  method: "GET" | "POST";
  path: string;
}

export const AGENT_ROUTES = {
  // jobs
  activeJobs: { method: "GET", path: "/api/jobs" },
  jobList: { method: "GET", path: "/api/fieldops/jobs" },
  job: { method: "GET", path: "/api/fieldops/jobs/:job_id" },
  jobProcurement: { method: "GET", path: "/api/fieldops/jobs/:job_id/procurement" },
  portfolio: { method: "GET", path: "/api/fieldops/portfolio" },
  scheduleTasks: { method: "GET", path: "/api/fieldops/schedule-tasks" },
  jobMaterials: { method: "GET", path: "/api/fieldops/expected-materials" },
  // people, equipment, tasks
  people: { method: "GET", path: "/api/fieldops/personnel" },
  equipment: { method: "GET", path: "/api/fieldops/equipment" },
  myTasks: { method: "GET", path: "/api/fieldops/tasks/mine" },
  jobTasks: { method: "GET", path: "/api/fieldops/tasks" },
  taskCreate: { method: "POST", path: "/api/fieldops/job/:job_id/task" },
  taskStatus: { method: "POST", path: "/api/fieldops/task/:id/status" },
  taskAssign: { method: "POST", path: "/api/fieldops/task/:id/assign" },
  // filed forms
  filedForms: { method: "GET", path: "/api/filed" },
  filedMonths: { method: "GET", path: "/api/filed/months" },
  dailyStatus: { method: "GET", path: "/api/fieldops/daily-form/status" },
  // purchase orders and RFQs
  vendors: { method: "GET", path: "/api/po/vendors" },
  poList: { method: "GET", path: "/api/po/pos" },
  po: { method: "GET", path: "/api/po/pos/:id" },
  poTerms: { method: "GET", path: "/api/po/terms" },
  poSettings: { method: "GET", path: "/api/po/config" },
  poParts: { method: "GET", path: "/api/po/materials" },
  poShipTo: { method: "GET", path: "/api/po/jobs/:job_id/ship-to" },
  poDraftCreate: { method: "POST", path: "/api/po/drafts" },
  poDraftUpdate: { method: "POST", path: "/api/po/drafts/:id/update" },
  rfqList: { method: "GET", path: "/api/po/rfqs" },
  rfq: { method: "GET", path: "/api/po/rfqs/:id" },
  rfqDraftCreate: { method: "POST", path: "/api/po/rfqs" },
  rfqDraftUpdate: { method: "POST", path: "/api/po/rfqs/:id/update" },
  // subcontracts
  subcontractors: { method: "GET", path: "/api/subcontracts/subcontractors" },
  subcontractList: { method: "GET", path: "/api/subcontracts/subs" },
  subcontract: { method: "GET", path: "/api/subcontracts/subs/:id" },
  subcontractTerms: { method: "GET", path: "/api/subcontracts/terms" },
  subcontractSettings: { method: "GET", path: "/api/subcontracts/config" },
  subcontractTrades: { method: "GET", path: "/api/subcontracts/trades" },
  subcontractScopeText: { method: "GET", path: "/api/subcontracts/exhibit-templates" },
  subcontractSiteAddress: { method: "GET", path: "/api/subcontracts/jobs/:job_id/site-address" },
  subcontractDraftCreate: { method: "POST", path: "/api/subcontracts/drafts" },
  subcontractDraftUpdate: { method: "POST", path: "/api/subcontracts/drafts/:id/update" },
} as const satisfies Record<string, AgentRoute>;

export type AgentRouteName = keyof typeof AGENT_ROUTES;

/** The website's wording for these tells a person to use a button or a choice the tools don't have. */
const FOR_ASSISTANTS: Record<string, string> = {
  sov_mismatch: "The lines don't add up to contract_price. Nothing was saved. Send lines that add up to it.",
  unknown_tax_state: "The portal has no tax rate for that ship-to state. Ask the person, then set tax to exempt, included, or rate with a rate_percent.",
};

/** A portal route said no. `message` is the wording the website shows for the same answer. */
export class PortalRefusal extends Error {
  constructor(
    readonly code: string | null,
    readonly status: number,
    detail?: string,
  ) {
    const words = FOR_ASSISTANTS[code ?? ""] ?? errorText(code, status);
    super(detail ? `${words} (${detail})` : words);
    this.name = "PortalRefusal";
  }
}

export interface PortalCallOptions {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | undefined>;
  body?: Record<string, unknown>;
}

export interface PortalCaller {
  origin: string;
  call<T>(name: AgentRouteName, options?: PortalCallOptions): Promise<T>;
}

/** Fill `:name` segments. Values are encoded, so none can add a path segment or a query. */
export function buildPath(template: string, params: Record<string, string | number> = {}): string {
  return template.replace(/:([a-z_]+)/g, (_, name: string) => {
    const value = params[name];
    const text = value === undefined ? "" : String(value);
    // "." and ".." survive encodeURIComponent and would be collapsed by URL parsing.
    if (text === "" || text === "." || text === "..") throw new PortalRefusal("bad_request", 400);
    return encodeURIComponent(text);
  });
}

export function portalCaller(options: {
  app: Hono<{ Bindings: Env; Variables: Vars }>;
  env: Env;
  ctx: ExecutionContext;
  origin: string;
  person: AgentPerson;
  cookieName: string;
}): PortalCaller {
  const { app, env, ctx, origin, person, cookieName } = options;
  return {
    origin,
    async call<T>(name: AgentRouteName, { params, query, body }: PortalCallOptions = {}): Promise<T> {
      const route: AgentRoute = AGENT_ROUTES[name];
      const url = new URL(origin + buildPath(route.path, params));
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
      // The same claims a login issues, for the live username and session epoch, dated now. It is
      // used once, below, and re-checked against `users` by requireSession like any other.
      const claims: SessionClaims = {
        sub: person.id,
        username: person.username,
        iat: Math.floor(Date.now() / 1000),
        epoch: person.session_epoch,
      };
      const signed = await generateSignedCookie(cookieName, JSON.stringify(claims), env.SESSION_SIGNING_SECRET);
      const headers = new Headers({ Cookie: signed.split(";")[0] });
      if (body !== undefined) headers.set("Content-Type", "application/json");
      const res = await app.request(
        new Request(url, {
          method: route.method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        undefined,
        env,
        ctx,
      );
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const code = typeof data?.error === "string" ? data.error : null;
        const vendor = typeof data?.vendor_key === "string" ? data.vendor_key : undefined;
        throw new PortalRefusal(code, res.status, vendor);
      }
      if (data === null) throw new PortalRefusal("internal_error", 500);
      return data as T;
    },
  };
}
