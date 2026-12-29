// AGENT ACCESS — tools that look things up (ADR-0007).
//
// Each calls the route the matching page calls, then keeps what a person would read off that page.
// Dropped on the way out: signatures (`hmac`), Box and Smartsheet ids, sync bookkeeping, login
// usernames, and the address lists that decide who a report is emailed to.
import { z } from "zod";
import { pacificDateString } from "./fieldops_recurrence";
import { PortalRefusal } from "./agent_dispatch";
import { CAP, defineTool, holds, type AgentTool, type ToolContext, type ToolResult } from "./agent_tool_types";
import { jobNumber, known, matches, money, page, percent, perWatt, when } from "./agent_values";
import type {
  DailyFormStatus, ExpectedMaterialRow, ExpectedMaterialsResponse, JobDetailResponse, JobListResponse,
  JobProcurementResponse, JobTasksResponse, MyTasksResponse, PortfolioResponse, ScheduleTaskRow,
  ScheduleTasksResponse,
} from "./wire-types";

type Row = Record<string, unknown>;

export const jobIdInput = z
  .string().min(1).max(64)
  .describe("The portal's own key for the job, such as JOB-000034. Get it from find_jobs; do not guess it.");
const startInput = z.int().min(0).max(100_000).default(0).describe("Where to start. Use next_start from the previous page.");
const limitInput = z.int().min(1).max(50).default(25).describe("How many to return.");
const searchInput = z.string().max(100).optional().describe("Words to look for. Every word must match.");

export interface ActiveJob {
  job_id: string;
  project_name: string;
  job_no: string;
  site_phase: number;
}
export const activeJobs = async (tc: ToolContext): Promise<ActiveJob[]> =>
  (await tc.portal.call<{ jobs: ActiveJob[] }>("activeJobs")).jobs;

export const link = (tc: ToolContext, path: string): string => tc.portal.origin + path;
const jobLink = (tc: ToolContext, jobId: string, tail = ""): string =>
  link(tc, `/jobs/${encodeURIComponent(jobId)}${tail}`);

export type DocumentKind = "purchase_order" | "rfq" | "subcontract";
export const DOCUMENT_PAGE: Record<DocumentKind, string> = {
  purchase_order: "/purchase-orders",
  rfq: "/purchase-orders/rfqs",
  subcontract: "/subcontracts",
};
const kindInput = z.enum(["purchase_order", "rfq", "subcontract"]);

// ── Jobs ──────────────────────────────────────────────────────────────────────────────────────────

const whoami = defineTool({
  name: "whoami",
  title: "Who this connection acts for",
  description:
    "Shows which portal account this connection acts for, whether it may prepare drafts, and when it stops working.",
  offeredTo: () => true,
  changes: false,
  input: z.strictObject({}),
  run: async (_args, tc) => ({
    account: tc.person.username,
    role: tc.person.role,
    may_prepare_drafts: tc.connection.access === "read_write",
    connected_since: when(tc.connection.created_at),
    connection_ends: when(tc.connection.expires_at),
    manage_connections: link(tc, "/agents"),
    cannot_do: "Nothing here can generate, approve, send, sign, submit, cancel or delete anything. A person does that on the website.",
  }),
});

const JOB_PAGES = 4;

const findJobs = defineTool({
  name: "find_jobs",
  title: "Find jobs",
  description:
    "Finds jobs by name or job number and returns the job_id other tools need. Active jobs only, unless include_closed is true.",
  offeredTo: holds(CAP.jobs, CAP.purchasing, CAP.subcontracts, CAP.ownTasks),
  changes: false,
  input: z.strictObject({
    search: searchInput,
    include_closed: z.boolean().default(false),
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    const active = await activeJobs(tc);
    const rows: Row[] = active.map((j) => ({
      job_id: j.job_id, name: j.project_name, job_number: jobNumber(j.job_no, j.site_phase), state: "active",
    }));
    let incomplete = false;
    if (args.include_closed && tc.capabilities.has(CAP.jobs)) {
      const seen = new Set(active.map((j) => j.job_id));
      let cursor: string | undefined;
      for (let i = 0; i < JOB_PAGES; i++) {
        const res = await tc.portal.call<JobListResponse>("jobList", { query: { status: "all", limit: 50, cursor } });
        for (const j of res.jobs) {
          if (!seen.has(j.job_id)) rows.push({ job_id: j.job_id, name: j.project_name, state: j.lifecycle });
        }
        cursor = res.next_cursor ?? undefined;
        if (!cursor) break;
      }
      incomplete = cursor !== undefined;
    }
    const found = page(rows.filter((r) => matches(args.search, r.name, r.job_number, r.job_id)), args.start, args.limit);
    return {
      jobs: found.items.map(known),
      total: found.total,
      ...(found.next_start === undefined ? {} : { next_start: found.next_start }),
      ...(args.include_closed && !tc.capabilities.has(CAP.jobs) ? { note: "This person can only look up active jobs, so closed ones are not included." }
        : incomplete ? { note: "Not every closed job was searched. The rest are on the Jobs page. Closed jobs are found by name, not number." }
          : args.include_closed && args.search ? { note: "Closed jobs are found by name, not number." } : {}),
    };
  },
});

const getJob = defineTool({
  name: "get_job",
  title: "Read one job",
  description: "One job at a glance: client, crew, open tasks, schedule summary, equipment on site and recent inspections.",
  offeredTo: holds(CAP.jobs),
  changes: false,
  input: z.strictObject({ job_id: jobIdInput }),
  run: async (args, tc) => {
    const { job, cursors } = await tc.portal.call<JobDetailResponse>("job", {
      params: { job_id: args.job_id }, query: { limit: 25 },
    });
    return {
      job_id: job.job_id,
      name: job.project_name,
      job_number: jobNumber(job.job_no, job.site_phase),
      state: job.lifecycle,
      client: job.client && known({ ...job.client }),
      schedule: job.schedule,
      crew: job.crew.map((p) => known({ person_id: p.id, name: p.name, trade: p.trade })),
      tasks: job.tasks.map((t) =>
        known({ task_id: t.id, description: t.description, status: t.status, assigned_to: t.personnel_name, due: t.due_date })),
      equipment_on_site: job.equipment_on_site.map((e) => known({ name: e.name, kind: e.kind, identifier: e.identifier })),
      recent_inspections: job.inspections.map((i) =>
        known({ form: i.form_code, equipment: i.equipment_name, done: when(i.performed_at ?? i.recorded_at) })),
      ...(cursors.tasks ? { more_tasks: "Only the first 25 tasks are listed. Use list_tasks for the rest." } : {}),
      link: jobLink(tc, job.job_id),
    };
  },
});

const getPortfolio = defineTool({
  name: "get_portfolio",
  title: "Compare active jobs",
  description:
    "Every active job that has a schedule or materials due: percent complete, late tasks, deliveries and materials due this week, milestones at risk.",
  offeredTo: holds(CAP.jobs),
  changes: false,
  input: z.strictObject({ start: startInput, limit: limitInput }),
  run: async (args, tc) => {
    const res = await tc.portal.call<PortfolioResponse>("portfolio");
    const p = page(res.jobs, args.start, args.limit);
    return {
      as_of: res.today,
      week_ends: res.week_end,
      jobs: p.items,
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
      link: link(tc, "/jobs"),
    };
  },
});

const isLate = (t: ScheduleTaskRow, today: string): boolean =>
  t.finish_date !== null && t.finish_date < today && t.percent_done < 100;

const getJobSchedule = defineTool({
  name: "get_job_schedule",
  title: "Read a job's schedule",
  description: "The job's schedule tasks with dates, percent complete and how far each finish date has moved from the original plan.",
  offeredTo: holds(CAP.jobs),
  changes: false,
  input: z.strictObject({
    job_id: jobIdInput,
    show: z.enum(["all", "late", "next_two_weeks", "milestones", "deliveries"]).default("all"),
    search: searchInput,
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    const res = await tc.portal.call<ScheduleTasksResponse>("scheduleTasks", { query: { job_id: args.job_id } });
    const today = pacificDateString(Date.now());
    const soon = pacificDateString(Date.now() + 14 * 24 * 60 * 60 * 1000);
    const wanted: Record<typeof args.show, (t: ScheduleTaskRow) => boolean> = {
      all: () => true,
      late: (t) => isLate(t, today),
      next_two_weeks: (t) =>
        t.percent_done < 100 && (t.start_date ?? t.finish_date ?? "9999") <= soon && (t.finish_date ?? t.start_date ?? "") >= today,
      milestones: (t) => t.is_milestone === 1,
      deliveries: (t) => t.is_delivery === 1,
    };
    const p = page(res.tasks.filter((t) => wanted[args.show](t) && matches(args.search, t.name, t.section)), args.start, args.limit);
    return {
      job: res.project_name,
      as_of: today,
      tasks: p.items.map((t) =>
        known({
          name: t.name, section: t.section, start: t.start_date, finish: t.finish_date,
          planned_finish: t.baseline_finish_date === t.finish_date ? null : t.baseline_finish_date,
          percent_done: t.percent_done, late: isLate(t, today) || null,
          milestone: t.is_milestone === 1 || null, delivery: t.is_delivery === 1 || null, delivered: t.delivered_date,
        })),
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
      ...(res.truncated ? { note: "This schedule is longer than the portal reads at once, so the end of it is missing here." } : {}),
      link: jobLink(tc, args.job_id, "/schedule"),
    };
  },
});

const isDelivered = (m: ExpectedMaterialRow): boolean =>
  m.receipt_status === "delivered" || (m.receipt_status === null && m.status === "received");

const getJobMaterials = defineTool({
  name: "get_job_materials",
  title: "Read a job's materials",
  description: "The job's expected materials: quantities, ship and delivery dates, what has arrived, and the shipments behind them.",
  offeredTo: holds(CAP.materials),
  changes: false,
  input: z.strictObject({
    job_id: jobIdInput,
    show: z.enum(["all", "outstanding", "delivered", "problems"]).default("all")
      .describe("outstanding = not fully delivered. problems = marked not delivered, or with a reported problem."),
    search: searchInput,
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    const res = await tc.portal.call<ExpectedMaterialsResponse>("jobMaterials", { query: { job_id: args.job_id } });
    const wanted: Record<typeof args.show, (m: ExpectedMaterialRow) => boolean> = {
      all: () => true,
      outstanding: (m) => !isDelivered(m),
      delivered: isDelivered,
      problems: (m) => m.status === "incident" || m.receipt_status === "not_delivered",
    };
    const today = pacificDateString(Date.now());
    const loads = (m: ExpectedMaterialRow): Row => {
      const on = res.shipments.filter((s) => s.line_id === m.id);
      const coming = on.filter((s) => s.delivery_date !== null && s.delivery_date >= today)
        .sort((a, b) => (a.delivery_date! < b.delivery_date! ? -1 : 1));
      // Newest first from the route.
      const marks = res.receipt_events.filter((e) => e.line_id === m.id && e.voided_at === null);
      return {
        shipments: (on.length <= 5 ? on : coming.length > 0 ? coming.slice(0, 5) : on.slice(-5)).map((s) =>
          known({ load: s.bol_number, carrier: s.carrier, quantity: s.qty, ships: s.ship_date, arrives: s.delivery_date })),
        shipments_total: on.length > 5 ? on.length : null,
        deliveries: marks.slice(0, 5).map((e) =>
          known({ date: e.event_date, result: e.kind, quantity: e.qty, note: e.note, marked_by: e.actor_name })),
        deliveries_total: marks.length > 5 ? marks.length : null,
        list_note: on.length > 5 || marks.length > 5
          ? "Not everything is listed: at most five loads (those still to come, or the last ones when none are) and the five latest deliveries. The rest are on the materials page." : null,
      };
    };
    const p = page(
      res.expected_materials.filter(
        (m) => wanted[args.show](m) && matches(args.search, m.description, m.material_name, m.part_number, m.category)),
      args.start, args.limit);
    return {
      job: res.project_name,
      materials: p.items.map((m) =>
        known({
          description: m.description ?? m.material_name, part_number: m.part_number, category: m.category,
          quantity: m.qty, unit: m.unit, ships: m.expected_ship_date, due: m.expected_date,
          delivery: m.receipt_status ?? (m.status === "received" ? "delivered" : "not marked"),
          received_so_far: m.qty_received_total, problem_reported: m.status === "incident" || null, note: m.note,
          ...loads(m),
        })),
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
      link: jobLink(tc, args.job_id, "/materials"),
    };
  },
});

const getJobHours = defineTool({
  name: "get_job_hours",
  title: "Read hours logged on a job",
  description: "Hours logged on a job, newest first, with who worked and what on.",
  offeredTo: holds(CAP.jobs),
  changes: false,
  input: z.strictObject({
    job_id: jobIdInput,
    cursor: z.string().max(500).optional().describe("next_cursor from the previous page."),
  }),
  run: async (args, tc) => {
    const { job, cursors } = await tc.portal.call<JobDetailResponse>("job", {
      params: { job_id: args.job_id }, query: { limit: 50, time_cursor: args.cursor },
    });
    return {
      job: job.project_name,
      entries: job.time_entries.map((e) =>
        known({
          person: e.personnel_name, hours: e.voided ? null : e.hours, started: when(e.work_started_at), ended: when(e.work_ended_at),
          logged: when(e.recorded_at), task: e.task_description, notes: e.notes,
          voided: e.voided || null, corrected: (e.amended && !e.voided) || null,
        })),
      ...(cursors.time ? { next_cursor: cursors.time } : {}),
      link: jobLink(tc, args.job_id),
    };
  },
});

// ── Tasks, people, equipment ──────────────────────────────────────────────────────────────────────

const listTasks = defineTool({
  name: "list_tasks",
  title: "List tasks",
  description: "Tasks on one job, or the connected person's own tasks when no job is given.",
  offeredTo: holds(CAP.jobs, CAP.ownTasks),
  changes: false,
  input: z.strictObject({
    job_id: jobIdInput.optional(),
    include_done: z.boolean().default(false),
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    let rows: Row[];
    let extra: Row = { link: link(tc, "/tasks") };
    if (args.job_id !== undefined) {
      const res = await tc.portal.call<JobTasksResponse>("jobTasks", { query: { job_id: args.job_id } });
      rows = res.tasks.map((t) => ({
        task_id: t.id, description: t.description, status: t.status, due: t.due_date, assigned_to: t.assignee_name,
      }));
      extra = { job: res.project_name, link: link(tc, `/site-tasks/${encodeURIComponent(args.job_id)}`) };
    } else {
      const res = await tc.portal.call<MyTasksResponse>("myTasks");
      rows = res.tasks.map((t) => ({
        task_id: t.id, job_id: t.job_id, job: t.project_name, description: t.description, status: t.status, due: t.due_date,
      }));
      if (!res.linked) extra.note = "This account is not linked to anyone on the personnel list, so it has no tasks of its own.";
    }
    const p = page(rows.filter((t) => args.include_done || t.status !== "done"), args.start, args.limit);
    return { tasks: p.items.map(known), total: p.total, ...(p.next_start === undefined ? {} : { next_start: p.next_start }), ...extra };
  },
});

const listPeople = defineTool({
  name: "list_people",
  title: "List people",
  description: "People on the personnel list: trade, the job they are placed on, and their last logged hours. Gives the person_id used to assign a task.",
  offeredTo: holds(CAP.people),
  changes: false,
  input: z.strictObject({ cursor: z.string().max(500).optional().describe("next_cursor from the previous page."), search: searchInput }),
  run: async (args, tc) => {
    const people: Row[] = [];
    let cursor = args.cursor;
    // A search keeps reading until it has looked at 200 people; a plain list is one page.
    for (let i = 0; i < (args.search ? 4 : 1); i++) {
      const res = await tc.portal.call<{ personnel: Row[]; latest_entries: Row[]; next_cursor: string | null }>("people", {
        query: { limit: 50, cursor },
      });
      const last = new Map(res.latest_entries.map((e) => [e.personnel_id, e]));
      for (const p of res.personnel) {
        if (!matches(args.search, p.name, p.trade, p.current_job_name)) continue;
        const e = last.get(p.id);
        people.push(known({
          person_id: p.id, name: p.name, trade: p.trade, placed_on: p.current_job_name, placed_on_job_id: p.current_job,
          last_hours: e ? known({ job: e.project_name, hours: e.hours, logged: when(e.recorded_at) }) : null,
        }));
      }
      cursor = res.next_cursor ?? undefined;
      if (!cursor) break;
    }
    return { people, ...(cursor ? { next_cursor: cursor } : {}), link: link(tc, "/personnel") };
  },
});

const EQUIPMENT_STATUS: Record<string, string> = { fmc: "working", degraded: "working with a problem", down: "out of service" };

const listEquipment = defineTool({
  name: "list_equipment",
  title: "List equipment",
  description: "The equipment fleet: condition, where each unit was last recorded, and its last inspection.",
  offeredTo: holds(CAP.equipment),
  changes: false,
  input: z.strictObject({ cursor: z.string().max(500).optional().describe("next_cursor from the previous page."), search: searchInput }),
  run: async (args, tc) => {
    const equipment: Row[] = [];
    let cursor = args.cursor;
    for (let i = 0; i < (args.search ? 4 : 1); i++) {
      const res = await tc.portal.call<{ equipment: Row[]; next_cursor: string | null }>("equipment", { query: { limit: 50, cursor } });
      for (const e of res.equipment) {
        const at = e.location as Row | null;
        if (!matches(args.search, e.name, e.kind, e.identifier, at?.label)) continue;
        const inspected = e.latest_inspection as Row | null;
        equipment.push(known({
          name: e.name, kind: e.kind, identifier: e.identifier,
          condition: EQUIPMENT_STATUS[String(e.status)] ?? e.status, condition_note: e.status_note,
          last_seen: at ? known({ place: at.label, job_id: at.job_id, recorded: when(at.recorded_at) }) : null,
          last_inspection: inspected ? known({ form: inspected.form_code, done: when(inspected.performed_at ?? inspected.recorded_at) }) : null,
        }));
      }
      cursor = res.next_cursor ?? undefined;
      if (!cursor) break;
    }
    return { equipment, ...(cursor ? { next_cursor: cursor } : {}), link: link(tc, "/equipment") };
  },
});

// ── Purchase orders, RFQs, subcontracts ───────────────────────────────────────────────────────────

export const vendorNames = async (tc: ToolContext): Promise<Map<unknown, unknown>> =>
  new Map((await tc.portal.call<{ vendors: Row[] }>("vendors", { query: { include_inactive: 1 } })).vendors
    .map((v) => [v.vendor_key, v.vendor_name]));
export const subcontractorNames = async (tc: ToolContext): Promise<Map<unknown, unknown>> =>
  new Map((await tc.portal.call<{ subcontractors: Row[] }>("subcontractors", { query: { include_inactive: 1 } })).subcontractors
    .map((s) => [s.sub_key, s.sub_name]));

const documentRow = (r: Row): Row =>
  known({
    id: r.id, number: r.po_number ?? r.rfq_number ?? r.sc_number, status: r.status, job: r.job_name,
    job_number: jobNumber(r.job_no, r.site_phase), total: money(r.total_cents ?? r.contract_price_cents),
    due: r.due_date, change_order_of_id: r.change_order_of, updated: when(r.updated_at),
  });

const listDocuments = defineTool({
  name: "list_documents",
  title: "List purchase orders, RFQs or subcontracts",
  description:
    "Purchase orders, requests for quote or subcontracts, most recently changed first. Give job_id to see one job's, or status to narrow.",
  offeredTo: holds(CAP.purchasing, CAP.subcontracts),
  changes: false,
  input: z.strictObject({
    kind: kindInput,
    job_id: jobIdInput.optional(),
    status: z.string().max(32).optional()
      .describe("draft, queued, pending_review, approved, sent, canceled, superseded; RFQs also generated, partially_sent, closed; subcontracts also executed."),
    search: searchInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    const done = (rows: Row[], more: boolean): ToolResult => ({
      documents: rows.slice(0, args.limit),
      ...(more && args.search
        ? { note: "Only the most recently changed ones were searched, so an older match may be missing. Give job_id or status, or look on the page." }
        : more || rows.length > args.limit
          ? { note: "There are more. Narrow it with job_id, status or search, or open the page." } : {}),
      link: args.job_id === undefined ? link(tc, DOCUMENT_PAGE[args.kind]) : jobLink(tc, args.job_id, "/procurement"),
    });
    if (args.job_id !== undefined) {
      const res = await tc.portal.call<JobProcurementResponse>("jobProcurement", { params: { job_id: args.job_id } });
      const lane = { purchase_order: "purchase_orders", rfq: "rfqs", subcontract: "subcontracts" }[args.kind] as
        "purchase_orders" | "rfqs" | "subcontracts";
      if (res[lane] === null) throw new PortalRefusal("forbidden", 403);
      const rows = res[lane] as unknown as Row[];
      return done(
        rows.filter((r) => args.status === undefined || r.status === args.status)
          .filter((r) => matches(args.search, r.po_number, r.rfq_number, r.sc_number, r.vendor_name, r.sub_name, r.trade))
          .map((r) => known({
            ...documentRow(r), vendor: r.vendor_name, subcontractor: r.sub_name, trade: r.trade,
            vendors_asked: r.vendor_count, vendors_replied: r.responded_count,
          })),
        res.truncated_lanes.includes(lane));
    }
    // Read a wider window than asked for only when there is a search to run over it.
    const window = args.search ? 100 : args.limit;
    const query = { status: args.status, limit: window };
    if (args.kind === "purchase_order") {
      const { pos } = await tc.portal.call<{ pos: Row[] }>("poList", { query });
      const names = await vendorNames(tc);
      return done(pos.map((r) => known({ ...documentRow(r), vendor: names.get(r.vendor_key) ?? r.vendor_key }))
        .filter((r) => matches(args.search, r.number, r.job, r.job_number, r.vendor)), pos.length === window);
    }
    if (args.kind === "rfq") {
      const { rfqs } = await tc.portal.call<{ rfqs: Row[] }>("rfqList", { query: { ...query, limit: Math.min(window, 50) } });
      const names = await vendorNames(tc);
      return done(rfqs.map((r) => known({
        ...documentRow(r),
        vendors: (r.vendors as Row[]).map((v) => ({ vendor: names.get(v.vendor_key) ?? v.vendor_key, status: v.status })),
      })).filter((r) => matches(args.search, r.number, r.job, r.job_number, (r.vendors as Row[] | undefined)?.map((v) => v.vendor))),
      rfqs.length === Math.min(window, 50));
    }
    const { subcontracts } = await tc.portal.call<{ subcontracts: Row[] }>("subcontractList", { query });
    const names = await subcontractorNames(tc);
    return done(subcontracts.map((r) => known({ ...documentRow(r), subcontractor: names.get(r.sub_key) ?? r.sub_key }))
      .filter((r) => matches(args.search, r.number, r.job, r.job_number, r.subcontractor)), subcontracts.length === window);
  },
});

const shipTo = (r: Row): Row => known({
  name: r.ship_to_name, address: r.ship_to_address, city: r.ship_to_city, state: r.ship_to_state, zip: r.ship_to_zip,
});
const deliveryContact = (r: Row): Row => known({
  name: r.delivery_contact_name, phone: r.delivery_contact_phone, email: r.delivery_contact_email,
});
export const EDITABLE_NOTE =
  "Give this version as expected_version when changing the draft, so a change made on the website in the meantime is not overwritten.";
const editing = (r: Row, tc: ToolContext): Row =>
  r.status === "draft"
    ? { version: r.draft_version, created_by_you: r.created_by === tc.person.username, version_note: EDITABLE_NOTE }
    : {};

/** The whole document as a person would read it. Used by get_document and after every save. */
export async function readDocument(kind: DocumentKind, id: number, tc: ToolContext, fullText = false): Promise<ToolResult> {
  if (kind === "purchase_order") {
    const { po, line_items } = await tc.portal.call<{ po: Row; line_items: Row[] }>("po", { params: { id } });
    const names = await vendorNames(tc);
    return known({
      ...documentRow(po), kind, vendor_key: po.vendor_key, vendor: names.get(po.vendor_key), job_id: po.job_id,
      ship_to: shipTo(po), delivery_contact: deliveryContact(po), scope: po.sow_text,
      delivery_instructions: po.delivery_instructions, payment_terms: po.payment_terms_text, terms_profile_id: po.terms_profile_id,
      pricing: { default: "unit_price", lump_sum: "lump_sum", per_watt: "per_watt" }[String(po.line_column_variant)],
      lines: line_items.map((l) => known({
        description: l.description, part_number: l.part_number, quantity: l.qty, unit: l.unit, unit_price: money(l.unit_cost_cents),
        watts: l.watts, price_per_watt: perWatt(l.price_per_watt_microcents), panels: l.panels, pallets: l.pallets,
        amount: money(l.extended_cents),
      })),
      subtotal: money(po.subtotal_cents), tax: money(po.tax_cents), tax_rate: percent(po.tax_rate_bp), tax_mode: { auto: "by_state", override: "rate" }[String(po.tax_mode)] ?? po.tax_mode,
      shipping: money(po.shipping_cents), accepted_by_vendor: po.accepted_at, ...editing(po, tc),
      link: link(tc, DOCUMENT_PAGE[kind]),
    });
  }
  if (kind === "rfq") {
    const { rfq, line_items, vendors } = await tc.portal.call<{ rfq: Row; line_items: Row[]; vendors: Row[] }>("rfq", { params: { id } });
    const names = await vendorNames(tc);
    return known({
      ...documentRow(rfq), kind, ship_to: shipTo(rfq), delivery_contact: deliveryContact(rfq), scope: rfq.scope_text,
      lines: line_items.map((l) => known({
        description: l.description, part_number: l.part_number, quantity: l.qty, unit: l.unit, note: l.line_note,
      })),
      vendors: vendors.map((v) => known({ vendor_key: v.vendor_key, vendor: names.get(v.vendor_key), status: v.status, sent: v.sent_at })),
      ...editing(rfq, tc), link: link(tc, DOCUMENT_PAGE[kind]),
    });
  }
  const { subcontract: s, sov_lines } = await tc.portal.call<{ subcontract: Row; sov_lines: Row[] }>("subcontract", { params: { id } });
  const names = await subcontractorNames(tc);
  const work = String(s.exhibit_a_work_text ?? "");
  return known({
    ...documentRow(s), total: null, contract_price: money(s.contract_price_cents), kind, sub_key: s.sub_key,
    subcontractor: names.get(s.sub_key), job_id: s.job_id, trade: s.trade, project_name: s.project_name,
    owner_entity: s.owner_entity, prime_contractor: s.prime_contractor, site_name: s.site_name, site_address: s.site_address,
    governing_law_state: s.governing_law_state, scope_summary: s.scope_summary,
    work_text: fullText || work.length <= 1000 ? work : `${work.slice(0, 1000)}… (${work.length} characters; ask with full_text to read it all)`,
    price_basis: s.price_basis, retainage: percent(s.retainage_bp), start_date: s.start_date, completion_date: s.completion_date,
    terms_profile_id: s.terms_profile_id, form: s.template_family,
    lines: sov_lines.map((l) => known({
      item: l.item_number, description: l.description, quantity: l.qty, unit: l.unit, unit_price: money(l.unit_price_cents),
      amount: money(l.extended_cents),
    })),
    ...editing(s, tc), link: link(tc, DOCUMENT_PAGE[kind]),
  });
}

const getDocument = defineTool({
  name: "get_document",
  title: "Read one purchase order, RFQ or subcontract",
  description: "Everything on one purchase order, request for quote or subcontract. Read a draft with this before changing it.",
  offeredTo: holds(CAP.purchasing, CAP.subcontracts),
  changes: false,
  input: z.strictObject({
    kind: kindInput,
    id: z.int().min(1).describe("The id from list_documents, not the document number."),
    full_text: z.boolean().default(false).describe("Subcontracts only: return the whole work description, however long."),
  }),
  run: (args, tc) => readDocument(args.kind, args.id, tc, args.full_text),
});

const findVendors = defineTool({
  name: "find_vendors",
  title: "Find vendors or subcontractors",
  description: "Finds vendors or subcontractors and returns the key a draft needs. New ones, and contact changes, are made on the website.",
  offeredTo: holds(CAP.purchasing, CAP.subcontracts),
  changes: false,
  input: z.strictObject({
    kind: z.enum(["vendor", "subcontractor"]),
    search: searchInput,
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    const rows = args.kind === "vendor"
      ? (await tc.portal.call<{ vendors: Row[] }>("vendors")).vendors.map((v) => ({
          vendor_key: v.vendor_key, name: v.vendor_name, supplies: v.supply_categories, region: v.region, address: v.address,
          contact: v.contact_name, email: v.contact_email, phone: v.contact_phone, usual_terms_profile_id: v.default_terms_profile, notes: v.notes,
        }))
      : (await tc.portal.call<{ subcontractors: Row[] }>("subcontractors")).subcontractors.map((s) => ({
          sub_key: s.sub_key, name: s.sub_name, trades: s.trades, state: s.state, address: s.address, contact: s.contact_name,
          email: s.contact_email, phone: s.contact_phone, usual_terms_profile_id: s.default_terms_profile, license: s.license_number, notes: s.notes,
        }));
    const p = page(rows.filter((r) => matches(args.search, ...Object.values(r))), args.start, args.limit);
    return {
      [args.kind === "vendor" ? "vendors" : "subcontractors"]: p.items.map(known),
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
      link: link(tc, args.kind === "vendor" ? "/vendors" : "/subcontractors"),
    };
  },
});

const profiles = (rows: Row[]): Row[] => rows.map((p) => known({ id: p.id, label: p.label, description: p.description }));

const getDraftOptions = defineTool({
  name: "get_draft_options",
  title: "See the choices for a draft",
  description: "The allowed choices when preparing a purchase order or subcontract: terms profiles, tax rates by state, trades, governing-law states.",
  offeredTo: holds(CAP.purchasing, CAP.subcontracts),
  changes: false,
  input: z.strictObject({ kind: z.enum(["purchase_order", "subcontract"]) }),
  run: async (args, tc) => {
    if (args.kind === "purchase_order") {
      const terms = await tc.portal.call<{ profiles: Row[] }>("poTerms");
      const settings = await tc.portal.call<{ tax: { rates_bp: Record<string, number> } }>("poSettings");
      return {
        terms_profiles: profiles(terms.profiles),
        tax_rate_by_ship_to_state: Object.fromEntries(Object.entries(settings.tax.rates_bp).map(([s, bp]) => [s, percent(bp)])),
      };
    }
    const terms = await tc.portal.call<{ profiles: Row[] }>("subcontractTerms");
    const settings = await tc.portal.call<{
      contractor: { prime_contractor_default: string }; payment_terms: { retainage_bp: number }; governing_law_states: string[];
    }>("subcontractSettings");
    const { trades } = await tc.portal.call<{ trades: string[] }>("subcontractTrades");
    return {
      trades,
      terms_profiles: profiles(terms.profiles),
      governing_law_states: settings.governing_law_states,
      usual_retainage: percent(settings.payment_terms.retainage_bp),
      usual_prime_contractor: settings.contractor.prime_contractor_default,
    };
  },
});

const searchParts = defineTool({
  name: "search_parts",
  title: "Search the materials catalog",
  description: "Parts in the materials catalog, for filling in purchase order and RFQ lines. The catalog has no prices.",
  offeredTo: holds(CAP.purchasing),
  changes: false,
  input: z.strictObject({ search: searchInput, start: startInput, limit: limitInput }),
  run: async (args, tc) => {
    const { materials } = await tc.portal.call<{ materials: Row[] }>("poParts");
    const p = page(materials.filter((m) => matches(args.search, m.model_id, m.manufacturer, m.category, m.key_specs)), args.start, args.limit);
    return {
      parts: p.items.map((m) => known({ part_number: m.model_id, manufacturer: m.manufacturer, category: m.category, specs: m.key_specs })),
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
    };
  },
});

// ── Filed forms ───────────────────────────────────────────────────────────────────────────────────

const monthInput = z.string().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM.").describe("YYYY-MM.");
const dateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").describe("YYYY-MM-DD.");

const listFiledForms = defineTool({
  name: "list_filed_forms",
  title: "List filed forms",
  description: "Forms filed for an active job. Without a month it returns how many were filed in each month. The PDFs are downloaded on the website.",
  offeredTo: holds(CAP.forms),
  changes: false,
  input: z.strictObject({
    job_id: jobIdInput,
    month: monthInput.optional(),
    form_code: z.string().max(64).optional().describe("A form code from a previous result."),
    start: startInput,
    limit: limitInput,
  }),
  run: async (args, tc) => {
    if (args.month === undefined && args.form_code === undefined) {
      return { ...(await tc.portal.call<Row>("filedMonths", { query: { job_id: args.job_id } })), link: link(tc, "/request") };
    }
    const { filed } = await tc.portal.call<{ filed: Row[] }>("filedForms", {
      query: { job_id: args.job_id, month: args.month, form_code: args.form_code },
    });
    const p = page(filed, args.start, args.limit);
    return {
      forms: p.items.map((f) => known({ form_code: f.form_code, work_date: f.work_date, filed: when(f.filed_at) })),
      total: p.total,
      ...(p.next_start === undefined ? {} : { next_start: p.next_start }),
      ...(filed.length >= 500 ? { note: "Only the newest 500 are counted. Give a month to see older ones." } : {}),
      link: link(tc, "/request"),
    };
  },
});

const getDailyReportStatus = defineTool({
  name: "get_daily_report_status",
  title: "Check today's paperwork",
  description: "Whether the daily report, JHA, visitor sign-in, incident report and material incident forms were filed for a job on a date.",
  offeredTo: holds(CAP.ownTasks),
  changes: false,
  input: z.strictObject({ job_id: jobIdInput, date: dateInput.optional().describe("YYYY-MM-DD. Today, Pacific time, when left out.") }),
  run: async (args, tc) => {
    const date = args.date ?? pacificDateString(Date.now());
    const res = await tc.portal.call<DailyFormStatus>("dailyStatus", { query: { job_id: args.job_id, date } });
    return {
      date,
      daily_report_filed: res.daily_filed !== null,
      filed: Object.entries(res.filed).map(([form, f]) => known({ form, filed: when(f.filed_at), by: f.filed_by_name })),
    };
  },
});

export const READ_TOOLS: readonly AgentTool[] = [
  whoami, findJobs, getJob, getPortfolio, getJobSchedule, getJobMaterials, getJobHours, listTasks, listPeople, listEquipment,
  listDocuments, getDocument, findVendors, getDraftOptions, searchParts, listFiledForms, getDailyReportStatus,
];
