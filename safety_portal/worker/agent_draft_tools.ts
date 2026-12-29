// AGENT ACCESS — tools that change something (ADR-0007).
//
// They stop at a draft. Generating the document, approving it and sending it stay with a person on
// the website, and no route that does any of those is in AGENT_ROUTES.
//
// The portal's update routes replace the whole draft, so a change here reads the draft, applies
// only what was asked for, and saves the result. Three things keep that from losing work:
//   • only a draft this same person created, and only while it is still a draft;
//   • `expected_version` must match what is saved, so an edit made on the website meanwhile is
//     refused rather than overwritten. The check and the save are separate requests to the portal's
//     own routes, so an edit saved in the moment between them is still replaced, as it is between
//     two browser tabs;
//   • the approver's name is never set here, and one already on the draft is carried over.
import { z } from "zod";
import { CAP, defineTool, holds, type AgentTool, type ToolContext, type ToolResult } from "./agent_tool_types";
import { activeJobs, jobIdInput, link, readDocument, type ActiveJob, type DocumentKind } from "./agent_read_tools";
import { dollarsToCents, percentToBasisPoints, perWattToMicrocents, ToolRefusal } from "./agent_values";
import { CO_SCOPE_PO_DELTA, CO_SCOPE_PO_RESTATEMENT, CO_SCOPE_SUB_DELTA, CO_SCOPE_SUB_RESTATEMENT } from "./wire-types";

type Row = Record<string, unknown>;

const text = (max: number, what: string) => z.string().max(max).describe(what);
const amount = (what: string) => z.string().max(24).describe(`${what} US dollars as text, such as "1234.50".`);
const DAY = "Use a real date as YYYY-MM-DD, or empty text to remove it.";
const day = (what: string) => z.union([z.iso.date(DAY), z.literal("")], DAY).describe(`${what}, YYYY-MM-DD. Empty text removes it.`);
const quantity = z.number().min(0).max(1_000_000_000).describe("Up to three decimal places.");

const draftTarget = {
  draft_id: z.int().min(1).optional().describe("Leave out to start a new draft. Give the id of one of this person's drafts to change it."),
  expected_version: z.int().min(0).optional().describe("Required with draft_id: the version get_document returned."),
  allow_duplicate: z.boolean().default(false)
    .describe("Set true only if the person really wants a second, identical one made within ten minutes of the first."),
};
const shipToInput = z.strictObject({
  name: text(256, "Who or what it ships to.").optional(),
  address: text(1024, "Street address.").optional(),
  city: text(256, "City.").optional(),
  state: z.string().regex(/^[A-Za-z]{2}$/, "Use the two-letter state.").optional(),
  zip: text(16, "ZIP code.").optional(),
}).optional().describe("Only when it differs from the job's saved address, which is used otherwise.");
const deliveryContactInput = z.strictObject({
  name: text(256, "Name.").optional(), phone: text(40, "Phone.").optional(), email: text(320, "Email.").optional(),
}).optional().describe("Only when it differs from the job's saved contact.");

// ── Shared steps ──────────────────────────────────────────────────────────────────────────────────

interface JobFields {
  job: ActiveJob;
  job_no: string;
  site_phase: number;
}

/** The job and its number, the way the website's builders fill them in: the saved number first,
 *  otherwise the number the project name starts with. */
async function jobFields(tc: ToolContext, jobId: string): Promise<JobFields> {
  const job = (await activeJobs(tc)).find((j) => j.job_id === jobId);
  if (!job) throw new ToolRefusal(`There is no active job ${jobId}. Use find_jobs to get the right job_id.`);
  if (job.job_no) return { job, job_no: job.job_no, site_phase: job.site_phase ?? 0 };
  const m = /^(\d{4}\.\d{3})(?:\.(\d+))?(?![\d.])/.exec(job.project_name.trim());
  if (!m) throw new ToolRefusal(`${job.project_name} has no job number yet. Someone needs to add it on the job's page first.`);
  return { job, job_no: m[1], site_phase: m[2] === undefined ? 0 : parseInt(m[2], 10) };
}

/** Refuse unless this is this person's own draft, unchanged since it was read. */
function requireOwnDraft(row: Row, expected: number | undefined, tc: ToolContext): void {
  if (row.status !== "draft") throw new ToolRefusal("That is no longer a draft, so it can't be changed here. Open it on the website.");
  if (row.created_by !== tc.person.username) {
    throw new ToolRefusal("That draft was started by someone else. Only its author's assistant can change it; anyone allowed can still edit it on the website.");
  }
  if (expected === undefined) throw new ToolRefusal("Read the draft with get_document first, then pass its version as expected_version.");
  if (row.draft_version !== expected) {
    throw new ToolRefusal("The draft has changed since it was read. Read it again with get_document and check the change is still wanted.");
  }
}

const sameText = (a: unknown, b: unknown): boolean => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/** The ship-to and contact fields given in this request, to lay over `base`: the ones the draft has
 *  without it. */
const shipToFields = (base: Row, s: z.output<typeof shipToInput>, c: z.output<typeof deliveryContactInput>): Row => {
  if ((s?.address !== undefined || s?.city !== undefined) && [s.address, s.city, s.state, s.zip].includes(undefined)) {
    throw new ToolRefusal("A different ship-to street or city needs all of address, city, state and zip, so it is not mixed with the saved ones. If the person doesn't know the ZIP, send it as empty text.");
  }
  // A different person's phone and email are not the saved contact's.
  if (c?.name !== undefined && !sameText(c.name, base.delivery_contact_name)) c = { phone: "", email: "", ...c };
  return Object.fromEntries(Object.entries({
    ship_to_name: s?.name, ship_to_address: s?.address, ship_to_city: s?.city, ship_to_state: s?.state?.toUpperCase(), ship_to_zip: s?.zip,
    delivery_contact_name: c?.name, delivery_contact_phone: c?.phone, delivery_contact_email: c?.email,
  }).filter(([, v]) => v !== undefined));
};

/** A change order's text must open with one of two sentences saying what it covers. New text that
 *  leaves it out keeps the one already chosen. */
const keepOpening = (was: unknown, text: string, openings: string[]): string => {
  const chosen = openings.find((o) => String(was).startsWith(o));
  return chosen === undefined || openings.some((o) => text.startsWith(o)) ? text : `${chosen}\n\n${text}`;
};

/** The job's saved ship-to block, defaulting the name to the project's as the website does. */
async function savedShipTo(tc: ToolContext, job: ActiveJob): Promise<Row> {
  const s = await tc.portal.call<Row>("poShipTo", { params: { job_id: job.job_id } });
  return {
    ship_to_name: s.ship_to_name || job.project_name, ship_to_address: s.ship_to_address, ship_to_city: s.ship_to_city,
    ship_to_state: s.ship_to_state, ship_to_zip: s.ship_to_zip, delivery_contact_name: s.delivery_contact_name,
    delivery_contact_phone: s.delivery_contact_phone, delivery_contact_email: s.delivery_contact_email,
  };
}

async function termsVersion(tc: ToolContext, route: "poTerms" | "subcontractTerms", profileId: string): Promise<string> {
  const { profiles } = await tc.portal.call<{ profiles: { id: string; current_version: string | null }[] }>(route);
  const profile = profiles.find((p) => p.id === profileId);
  if (!profile) throw new ToolRefusal(`There is no terms profile "${profileId}". Use get_draft_options to see the choices.`);
  return profile.current_version ?? "";
}

/** The usual terms of a newly chosen vendor or subcontractor, which picking one on the website also
 *  selects. Without this a draft moved to another vendor kept the first one's legal terms. */
async function termsForNewParty(
  tc: ToolContext, route: "poTerms" | "subcontractTerms", party: Row | undefined, was: unknown,
): Promise<{ set: Row; say: string }> {
  const usual = String(party?.default_terms_profile ?? "");
  if (!usual) return { set: {}, say: `The terms (${String(was) || "none"}) are still the ones chosen for the previous vendor or subcontractor, because this one has no usual terms.` };
  return {
    set: { terms_profile_id: usual, terms_version: await termsVersion(tc, route, usual) },
    say: usual === was ? "" : `The terms changed from ${String(was) || "none"} to ${usual}, the usual ones for the new choice.`,
  };
}

async function saved(kind: DocumentKind, id: number, tc: ToolContext, check: (string | false)[]): Promise<ToolResult> {
  const toCheck = check.filter((c): c is string => c !== false && c !== "");
  // The draft is saved by now. A failure to read it back must not be reported as a failure to save
  // it, or the assistant tries again and makes a second one.
  const draft = await readDocument(kind, id, tc).catch(() => ({ id, note: "Saved, but it could not be read back just now." }));
  return {
    saved: true,
    ...(toCheck.length > 0 ? { check_before_generating: toCheck } : {}),
    next_step: "This is only a draft. Nothing has been generated, approved or sent. The person opens the page, checks it and generates it there. If they already have this draft open, they should open it again first: saving the old page would replace this change.",
    draft,
  };
}

const draftRef = (kind: DocumentKind) => (r: ToolResult): string | null => {
  const draft = r.draft as Row | undefined;
  return typeof draft?.id === "number" ? `${kind}:${draft.id}` : null;
};
const TYPED_ADDRESS = "The ship-to address or contact was typed in, not taken from the job's record.";
const FROM_JOB = "The ship-to address and contact now come from the chosen job's record, except any part given in this request.";
const typed = (args: { ship_to?: object; delivery_contact?: object }): boolean =>
  Object.keys({ ...args.ship_to, ...args.delivery_contact }).length > 0;

// ── Purchase order ────────────────────────────────────────────────────────────────────────────────

const poLine = z.strictObject({
  description: text(512, "What is being bought.").min(1),
  part_number: text(64, "Part number.").optional(),
  quantity: quantity.optional(),
  unit: text(32, "Unit, such as EA or FT.").optional(),
  unit_price: amount("Price for one unit; with lump_sum pricing, the whole amount for the line.").optional(),
  watts: z.int().min(0).optional().describe("per_watt pricing only. Total watts for the whole line, not per panel."),
  price_per_watt: amount("per_watt pricing only.").optional(),
  panels: z.int().min(0).optional().describe("per_watt pricing only."),
  pallets: z.int().min(0).optional().describe("per_watt pricing only."),
});
type Pricing = "unit_price" | "lump_sum" | "per_watt";
const VARIANT: Record<Pricing, string> = { unit_price: "default", lump_sum: "lump_sum", per_watt: "per_watt" };

function poLines(lines: z.output<typeof poLine>[], pricing: Pricing): Row[] {
  return lines.map((l, i) => {
    const at = `Line ${i + 1}`;
    // Refuse a number this kind of pricing would ignore, rather than save a wrong total.
    if (pricing !== "unit_price" && l.quantity !== undefined && l.quantity !== 1) {
      throw new ToolRefusal(pricing === "per_watt"
        ? `${at}: per_watt pricing has no quantity. Give the panel count as panels and the total watts for the whole line as watts.`
        : `${at}: lump_sum pricing has no quantity. Give the whole amount for the line as unit_price, or use unit_price pricing.`);
    }
    if (pricing === "per_watt" ? l.unit_price !== undefined
      : [l.watts, l.price_per_watt, l.panels, l.pallets].some((v) => v !== undefined)) {
      throw new ToolRefusal(`${at} mixes per-watt and other prices. Use watts and price_per_watt with per_watt pricing, and unit_price otherwise.`);
    }
    if (pricing === "per_watt") {
      if (l.watts === undefined || l.price_per_watt === undefined) throw new ToolRefusal(`${at} needs watts and price_per_watt.`);
      return {
        part_number: l.part_number, description: l.description, qty: 1, unit: l.unit, watts: l.watts, panels: l.panels, pallets: l.pallets,
        price_per_watt_microcents: perWattToMicrocents(l.price_per_watt, `${at} price_per_watt`),
      };
    }
    if (l.unit_price === undefined) throw new ToolRefusal(`${at} needs a unit_price. Ask the person rather than guessing one.`);
    if (pricing === "unit_price" && l.quantity === undefined) throw new ToolRefusal(`${at} needs a quantity.`);
    return {
      part_number: l.part_number, description: l.description, qty: pricing === "lump_sum" ? 1 : l.quantity, unit: l.unit,
      unit_cost_cents: dollarsToCents(l.unit_price, `${at} unit_price`),
    };
  });
}

const PO_KEPT = [
  "vendor_key", "job_no", "site_phase", "job_id", "job_name", "ship_to_name", "ship_to_address", "ship_to_city", "ship_to_state",
  "ship_to_zip", "delivery_contact_name", "delivery_contact_phone", "delivery_contact_email", "sow_text", "delivery_instructions",
  "payment_terms_text", "terms_profile_id", "terms_version", "tax_mode", "tax_rate_bp", "shipping_cents", "line_column_variant",
  "approver_name", "approver_title",
] as const;
const PO_LINE_KEPT = [
  "part_number", "description", "qty", "unit", "unit_cost_cents", "watts", "panels", "pallets", "price_per_watt_microcents",
] as const;
const keep = (row: Row, names: readonly string[]): Row => Object.fromEntries(names.map((n) => [n, row[n]]));

const savePurchaseOrderDraft = defineTool({
  name: "save_purchase_order_draft",
  title: "Prepare a purchase order draft",
  description:
    "Starts a purchase order draft, or changes one this person started. Address, tax and terms are filled in from the job and vendor. " +
    "It never generates, approves or sends the order. Use prices the person gave; never invent one.",
  offeredTo: holds(CAP.purchasing),
  changes: true,
  overwrites: true,
  input: z.strictObject({
    ...draftTarget,
    job_id: jobIdInput.optional().describe("Required for a new draft."),
    vendor_key: z.string().max(16).optional().describe("From find_vendors, like VEN-000012. Required for a new draft."),
    pricing: z.enum(["unit_price", "lump_sum", "per_watt"]).optional().describe("unit_price when left out. When changing it, give lines too."),
    lines: z.array(poLine).min(1).max(100).optional().describe("Required for a new draft. When changing a draft this replaces every line."),
    scope: text(8192, "Scope of supply.").optional(),
    delivery_instructions: text(4000, "Delivery instructions.").optional(),
    payment_terms: text(2000, "Payment terms, in words.").optional(),
    terms_profile_id: text(64, "From get_draft_options. The vendor's usual terms when left out.").optional(),
    tax: z.strictObject({
      mode: z.enum(["by_state", "exempt", "included", "rate"]).describe("by_state uses the ship-to state's rate. included means prices already include tax."),
      rate_percent: z.string().max(8).optional().describe('Only with mode rate, such as "8.25".'),
    }).optional().describe("by_state when left out."),
    shipping: amount("Shipping charge.").optional(),
    ship_to: shipToInput,
    delivery_contact: deliveryContactInput,
  }),
  ref: draftRef("purchase_order"),
  run: async (args, tc) => {
    const changes: Row = {};
    const typedAddress = typed(args);
    if (args.scope !== undefined) changes.sow_text = args.scope;
    if (args.delivery_instructions !== undefined) changes.delivery_instructions = args.delivery_instructions;
    if (args.payment_terms !== undefined) changes.payment_terms_text = args.payment_terms;
    if (args.shipping !== undefined) changes.shipping_cents = dollarsToCents(args.shipping, "shipping");
    if (args.terms_profile_id) {
      changes.terms_profile_id = args.terms_profile_id;
      changes.terms_version = await termsVersion(tc, "poTerms", args.terms_profile_id);
    }
    if (args.tax !== undefined) {
      if (args.tax.mode !== "rate" && args.tax.rate_percent !== undefined) {
        throw new ToolRefusal("tax.rate_percent only applies with mode rate. Use mode rate, or leave the percentage out.");
      }
      changes.tax_mode = { by_state: "auto", exempt: "exempt", included: "included", rate: "override" }[args.tax.mode];
      if (args.tax.mode === "rate") {
        if (args.tax.rate_percent === undefined) throw new ToolRefusal("tax.rate_percent is needed with mode rate.");
        changes.tax_rate_bp = percentToBasisPoints(args.tax.rate_percent, "tax.rate_percent");
      }
    }
    if (args.vendor_key !== undefined) changes.vendor_key = args.vendor_key;
    if (args.pricing !== undefined) changes.line_column_variant = VARIANT[args.pricing];

    let body: Row;
    if (args.draft_id !== undefined) {
      const { po, line_items } = await tc.portal.call<{ po: Row; line_items: Row[] }>("po", { params: { id: args.draft_id } });
      requireOwnDraft(po, args.expected_version, tc);
      const current = (Object.entries(VARIANT).find(([, v]) => v === po.line_column_variant)?.[0] ?? "unit_price") as Pricing;
      if (args.pricing !== undefined && args.pricing !== current && args.lines === undefined) {
        throw new ToolRefusal("Changing how the order is priced needs its lines again.");
      }
      let fromJob: Row | undefined;
      if (args.job_id !== undefined && args.job_id !== po.job_id) {
        const f = await jobFields(tc, args.job_id);
        Object.assign(changes, { job_id: f.job.job_id, job_name: f.job.project_name, job_no: f.job_no, site_phase: f.site_phase });
        // An order imported from an estimate has its job's number but no job_id. Linking the two
        // is not a move: an address someone typed on it stays.
        const linking = !po.job_id && f.job_no === po.job_no && f.site_phase === po.site_phase && Boolean(po.ship_to_address || po.ship_to_city);
        if (!linking) fromJob = await savedShipTo(tc, f.job);
      }
      Object.assign(changes, fromJob, shipToFields(fromJob ?? po, args.ship_to, args.delivery_contact));
      if (args.scope !== undefined) changes.sow_text = keepOpening(po.sow_text, args.scope, [CO_SCOPE_PO_DELTA, CO_SCOPE_PO_RESTATEMENT]);
      let termsNote = "";
      if (args.vendor_key !== undefined && args.vendor_key !== po.vendor_key && !args.terms_profile_id) {
        const { vendors } = await tc.portal.call<{ vendors: Row[] }>("vendors");
        const terms = await termsForNewParty(tc, "poTerms", vendors.find((v) => v.vendor_key === args.vendor_key), po.terms_profile_id);
        Object.assign(changes, terms.set);
        termsNote = terms.say;
      }
      body = {
        ...keep(po, PO_KEPT), ...changes,
        line_items: args.lines ? poLines(args.lines, args.pricing ?? current) : line_items.map((l) => keep(l, PO_LINE_KEPT)),
      };
      await tc.portal.call("poDraftUpdate", { params: { id: args.draft_id }, body });
      return saved("purchase_order", args.draft_id, tc, [
        typedAddress && TYPED_ADDRESS, fromJob !== undefined && FROM_JOB, termsNote, !body.terms_profile_id && "No terms profile is chosen yet.",
      ]);
    }

    if (args.job_id === undefined || args.vendor_key === undefined || args.lines === undefined) {
      throw new ToolRefusal("A new purchase order draft needs job_id, vendor_key and lines.");
    }
    const f = await jobFields(tc, args.job_id);
    const { vendors } = await tc.portal.call<{ vendors: Row[] }>("vendors");
    const vendor = vendors.find((v) => v.vendor_key === args.vendor_key);
    if (!vendor) throw new ToolRefusal(`There is no active vendor ${args.vendor_key}. Use find_vendors to get the right key.`);
    const usualTerms = String(vendor.default_terms_profile ?? "");
    const place = await savedShipTo(tc, f.job);
    body = {
      job_id: f.job.job_id, job_name: f.job.project_name, job_no: f.job_no, site_phase: f.site_phase,
      ...place, ...shipToFields(place, args.ship_to, args.delivery_contact),
      tax_mode: "auto", line_column_variant: "default",
      ...(usualTerms && !args.terms_profile_id
        ? { terms_profile_id: usualTerms, terms_version: await termsVersion(tc, "poTerms", usualTerms) } : {}),
      ...changes,
      line_items: poLines(args.lines, args.pricing ?? "unit_price"),
    };
    const { id } = await tc.portal.call<{ id: number }>("poDraftCreate", { body });
    return saved("purchase_order", id, tc, [
      typedAddress && TYPED_ADDRESS, !body.terms_profile_id && "No terms profile is chosen yet, and this vendor has no usual one.",
    ]);
  },
});

// ── RFQ ───────────────────────────────────────────────────────────────────────────────────────────

const rfqLine = z.strictObject({
  description: text(512, "What a price is wanted for.").min(1),
  part_number: text(64, "Part number.").optional(),
  quantity: quantity.optional().describe("Leave out to ask for a price per unit."),
  unit: text(32, "Unit, such as EA or FT.").optional(),
  note: text(256, "A note to the vendor about this line.").optional(),
});
const RFQ_KEPT = [
  "job_no", "site_phase", "job_name", "ship_to_name", "ship_to_address", "ship_to_city", "ship_to_state", "ship_to_zip",
  "delivery_contact_name", "delivery_contact_phone", "delivery_contact_email", "scope_text", "due_date",
] as const;

const saveRfqDraft = defineTool({
  name: "save_rfq_draft",
  title: "Prepare a request for quote draft",
  description:
    "Starts a request-for-quote draft to one or more vendors, or changes one this person started. An RFQ carries no prices. " +
    "It never generates, approves or sends it.",
  offeredTo: holds(CAP.purchasing),
  changes: true,
  overwrites: true,
  input: z.strictObject({
    ...draftTarget,
    job_id: jobIdInput.optional().describe("Required for a new draft."),
    vendor_keys: z.array(z.string().max(16)).min(1).max(12).optional()
      .describe("From find_vendors. Required for a new draft. When changing a draft this replaces the whole list."),
    lines: z.array(rfqLine).min(1).max(100).optional().describe("Required for a new draft. When changing a draft this replaces every line."),
    scope: text(8000, "What the vendors are being asked to quote.").optional(),
    due_date: day("When quotes are due").optional(),
    ship_to: shipToInput,
    delivery_contact: deliveryContactInput,
  }),
  ref: draftRef("rfq"),
  run: async (args, tc) => {
    const changes: Row = {};
    const typedAddress = typed(args);
    if (args.scope !== undefined) changes.scope_text = args.scope;
    if (args.due_date !== undefined) changes.due_date = args.due_date;
    if (args.vendor_keys !== undefined) changes.vendor_keys = args.vendor_keys;
    if (args.lines !== undefined) {
      changes.line_items = args.lines.map((l) => ({
        part_number: l.part_number, description: l.description, qty: l.quantity ?? null, unit: l.unit, line_note: l.note,
      }));
    }

    if (args.draft_id !== undefined) {
      const { rfq, line_items, vendors } = await tc.portal.call<{ rfq: Row; line_items: Row[]; vendors: Row[] }>("rfq", {
        params: { id: args.draft_id },
      });
      requireOwnDraft(rfq, args.expected_version, tc);
      // Saving without its job would cut the RFQ loose from it. The website blanks job_id when it
      // re-saves an opened draft, so fall back to number and name; ask when that is not conclusive.
      const linked = rfq.job_id ? [rfq.job_id] : (await activeJobs(tc)).filter((j) => j.project_name === rfq.job_name
        && (!j.job_no || (j.job_no === rfq.job_no && (j.site_phase ?? 0) === rfq.site_phase))).map((j) => j.job_id);
      const jobId = args.job_id ?? (linked.length === 1 ? String(linked[0]) : undefined);
      if (jobId === undefined) throw new ToolRefusal("Give job_id as well: the portal can't tell which job this RFQ belongs to.");
      let fromJob: Row | undefined;
      if (!linked.includes(jobId)) {
        const f = await jobFields(tc, jobId);
        fromJob = await savedShipTo(tc, f.job);
        Object.assign(changes, { job_name: f.job.project_name, job_no: f.job_no, site_phase: f.site_phase });
      }
      Object.assign(changes, fromJob, shipToFields(fromJob ?? rfq, args.ship_to, args.delivery_contact));
      await tc.portal.call("rfqDraftUpdate", {
        params: { id: args.draft_id },
        body: { ...keep(rfq, RFQ_KEPT), job_id: jobId, line_items, vendor_keys: vendors.map((v) => v.vendor_key), ...changes },
      });
      return saved("rfq", args.draft_id, tc, [
        typedAddress && TYPED_ADDRESS, fromJob !== undefined && FROM_JOB,
      ]);
    }

    if (args.job_id === undefined || args.vendor_keys === undefined || args.lines === undefined) {
      throw new ToolRefusal("A new RFQ draft needs job_id, vendor_keys and lines.");
    }
    const f = await jobFields(tc, args.job_id);
    const place = await savedShipTo(tc, f.job);
    const { id } = await tc.portal.call<{ id: number }>("rfqDraftCreate", {
      body: {
        job_id: f.job.job_id, job_name: f.job.project_name, job_no: f.job_no, site_phase: f.site_phase,
        ...place, ...shipToFields(place, args.ship_to, args.delivery_contact), ...changes,
      },
    });
    return saved("rfq", id, tc, [typedAddress && TYPED_ADDRESS, !args.due_date && "No due date is set."]);
  },
});

// ── Subcontract ───────────────────────────────────────────────────────────────────────────────────

const sovLine = z.strictObject({
  item: text(64, "Item number.").optional(),
  description: text(512, "What this part of the price covers.").min(1),
  quantity: quantity.default(1),
  unit: text(32, "Unit.").optional(),
  unit_price: amount("Price for one unit."),
});
const SUB_KEPT = [
  "sub_key", "job_no", "site_phase", "job_id", "job_name", "project_name", "owner_entity", "prime_contractor", "site_name",
  "site_address", "governing_law_state", "trade", "exhibit_a_template_id", "exhibit_a_template_version", "exhibit_a_work_text",
  "scope_summary", "price_basis", "contract_price_cents", "retainage_bp", "start_date", "completion_date", "terms_profile_id",
  "terms_version", "template_family", "approver_name", "approver_title",
] as const;
const SOV_KEPT = ["item_number", "description", "qty", "unit", "unit_price_cents"] as const;

const saveSubcontractDraft = defineTool({
  name: "save_subcontract_draft",
  title: "Prepare a subcontract draft",
  description:
    "Starts a subcontract draft, or changes one this person started. The standard work description for the trade is filled in on a new draft. " +
    "It never generates, approves or sends it. Use the price the person gave; never invent one.",
  offeredTo: holds(CAP.subcontracts),
  changes: true,
  overwrites: true,
  input: z.strictObject({
    ...draftTarget,
    job_id: jobIdInput.optional().describe("Required for a new draft."),
    sub_key: z.string().max(16).optional().describe("From find_vendors with kind subcontractor. Required for a new draft."),
    contract_price: amount("The whole contract price.").optional().describe('Required for a new draft. US dollars as text, such as "48000.00".'),
    lines: z.array(sovLine).min(1).max(100).optional()
      .describe("The schedule of values. It must add up to contract_price. One line for the whole price when left out."),
    trade: text(64, "From get_draft_options.").optional(),
    scope_summary: text(512, "One or two sentences on the work.").optional(),
    work_text: text(100_000, "The full work description. Replaces the trade's standard wording.").optional(),
    owner_entity: text(256, "The Owner company named in the subcontract.").optional(),
    prime_contractor: text(256, "The prime contractor. The usual one when left out.").optional(),
    site_address: text(1024, "The job's saved address when left out.").optional(),
    governing_law_state: z.string().regex(/^[A-Za-z]{2}$/, "Use the two-letter state.").optional(),
    start_date: day("Start date").optional(),
    completion_date: day("Completion date").optional(),
    retainage_percent: z.string().max(8).optional().describe('Such as "10". The usual rate when left out.'),
    price_basis: z.enum(["fixed", "not_to_exceed"]).optional(),
    form: z.enum(["long_form", "short_form"]).optional(),
    terms_profile_id: text(64, "From get_draft_options.").optional(),
  }),
  ref: draftRef("subcontract"),
  run: async (args, tc) => {
    const given: Row = {
      sub_key: args.sub_key, trade: args.trade, scope_summary: args.scope_summary, exhibit_a_work_text: args.work_text,
      owner_entity: args.owner_entity, prime_contractor: args.prime_contractor, site_address: args.site_address,
      governing_law_state: args.governing_law_state?.toUpperCase(), start_date: args.start_date, completion_date: args.completion_date,
      price_basis: args.price_basis, template_family: args.form,
      retainage_bp: args.retainage_percent === undefined ? undefined : percentToBasisPoints(args.retainage_percent, "retainage_percent"),
      contract_price_cents: args.contract_price === undefined ? undefined : dollarsToCents(args.contract_price, "contract_price"),
    };
    const changes: Row = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
    if (args.terms_profile_id) {
      changes.terms_profile_id = args.terms_profile_id;
      changes.terms_version = await termsVersion(tc, "subcontractTerms", args.terms_profile_id);
    }
    if (args.trade !== undefined) {
      const { trades } = await tc.portal.call<{ trades: string[] }>("subcontractTrades");
      if (!trades.includes(args.trade)) throw new ToolRefusal(`"${args.trade}" is not one of the trades. Use get_draft_options to see them.`);
    }
    if (args.governing_law_state !== undefined) {
      const { governing_law_states: states } = await tc.portal.call<{ governing_law_states: string[] }>("subcontractSettings");
      if (!states.includes(args.governing_law_state.toUpperCase())) {
        throw new ToolRefusal(`"${args.governing_law_state}" is not a governing-law state the portal has. Use get_draft_options to see them.`);
      }
    }
    if (args.lines !== undefined) {
      changes.sov_lines = args.lines.map((l, i) => ({
        item_number: l.item, description: l.description, qty: l.quantity, unit: l.unit,
        unit_price_cents: dollarsToCents(l.unit_price, `Line ${i + 1} unit_price`),
      }));
    }
    const standardWork = async (trade: string): Promise<string> =>
      (await tc.portal.call<{ article_ii: string }>("subcontractScopeText", { query: { trade } })).article_ii;
    const missing = (b: Row): (string | false)[] => [
      !b.trade && "No trade is chosen yet.",
      !b.owner_entity && "The Owner company is blank.",
      !b.governing_law_state && "No governing-law state is chosen yet.",
      !b.site_address && "The site address is blank.",
    ];

    if (args.draft_id !== undefined) {
      const { subcontract, sov_lines } = await tc.portal.call<{ subcontract: Row; sov_lines: Row[] }>("subcontract", {
        params: { id: args.draft_id },
      });
      requireOwnDraft(subcontract, args.expected_version, tc);
      if (args.job_id !== undefined && args.job_id !== subcontract.job_id) {
        throw new ToolRefusal("A subcontract draft can't be moved to another job here. Start a new draft for that job.");
      }
      if (args.trade !== undefined && args.trade !== subcontract.trade && args.work_text === undefined) {
        const now = String(subcontract.exhibit_a_work_text ?? "").trim();
        if (now !== "" && now !== (await standardWork(String(subcontract.trade)).catch(() => "")).trim()) {
          throw new ToolRefusal("The work description on this draft has been edited, so it would no longer match the trade. The person can change the trade on the website, or give you the new work description to send as work_text.");
        }
        changes.exhibit_a_work_text = await standardWork(args.trade);
      }
      if (args.work_text !== undefined) {
        changes.exhibit_a_work_text = keepOpening(subcontract.exhibit_a_work_text, args.work_text, [CO_SCOPE_SUB_DELTA, CO_SCOPE_SUB_RESTATEMENT]);
      }
      if (args.contract_price !== undefined && args.lines === undefined && changes.contract_price_cents !== subcontract.contract_price_cents) {
        if (sov_lines.length !== 1 || sov_lines[0].qty !== 1) throw new ToolRefusal("The schedule of values must add up to the new price. Give lines as well.");
        // One line for the whole price: it follows the price, as a new draft's does.
        changes.sov_lines = [{ ...keep(sov_lines[0], SOV_KEPT), qty: 1, unit_price_cents: changes.contract_price_cents }];
      }
      let termsNote = "";
      if (args.sub_key !== undefined && args.sub_key !== subcontract.sub_key && !args.terms_profile_id) {
        const { subcontractors } = await tc.portal.call<{ subcontractors: Row[] }>("subcontractors");
        const terms = await termsForNewParty(
          tc, "subcontractTerms", subcontractors.find((s) => s.sub_key === args.sub_key), subcontract.terms_profile_id);
        Object.assign(changes, terms.set);
        termsNote = terms.say;
      }
      const body: Row = { ...keep(subcontract, SUB_KEPT), sov_lines: sov_lines.map((l) => keep(l, SOV_KEPT)), ...changes };
      await tc.portal.call("subcontractDraftUpdate", { params: { id: args.draft_id }, body });
      return saved("subcontract", args.draft_id, tc, [termsNote, ...missing(body)]);
    }

    if (args.job_id === undefined || args.sub_key === undefined || args.contract_price === undefined) {
      throw new ToolRefusal("A new subcontract draft needs job_id, sub_key and contract_price.");
    }
    const f = await jobFields(tc, args.job_id);
    const { subcontractors } = await tc.portal.call<{ subcontractors: Row[] }>("subcontractors");
    const sub = subcontractors.find((s) => s.sub_key === args.sub_key);
    if (!sub) throw new ToolRefusal(`There is no active subcontractor ${args.sub_key}. Use find_vendors to get the right key.`);
    const settings = await tc.portal.call<{ contractor: { prime_contractor_default: string } }>("subcontractSettings");
    const address = await tc.portal.call<{ site_address: string }>("subcontractSiteAddress", { params: { job_id: f.job.job_id } });
    const usualTerms = String(sub.default_terms_profile ?? "") || "standard_subcontract";
    const body: Row = {
      job_id: f.job.job_id, job_name: f.job.project_name, job_no: f.job_no, site_phase: f.site_phase,
      project_name: f.job.project_name, site_name: f.job.project_name, site_address: address.site_address,
      prime_contractor: settings.contractor.prime_contractor_default,
      ...(args.terms_profile_id
        ? {} : { terms_profile_id: usualTerms, terms_version: await termsVersion(tc, "subcontractTerms", usualTerms) }),
      ...(args.trade !== undefined && args.work_text === undefined
        ? { exhibit_a_work_text: await standardWork(args.trade) }
        : {}),
      ...changes,
    };
    const { id } = await tc.portal.call<{ id: number }>("subcontractDraftCreate", { body });
    return saved("subcontract", id, tc, missing(body));
  },
});

// ── Tasks ─────────────────────────────────────────────────────────────────────────────────────────

const personIdInput = z.int().min(1).describe("person_id from list_people.");

const createTask = defineTool({
  name: "create_task",
  title: "Add a task to a job",
  description: "Adds a task to a job, with an optional person and due date. It shows up in that person's task list on the website.",
  offeredTo: holds(CAP.manageJobs, CAP.assignTasks),
  changes: true,
  input: z.strictObject({
    job_id: jobIdInput,
    description: text(256, "What needs doing.").min(1),
    person_id: personIdInput.optional(),
    due_date: z.iso.date("Use a real date as YYYY-MM-DD.").optional().describe("YYYY-MM-DD."),
    allow_duplicate: draftTarget.allow_duplicate,
  }),
  ref: (r) => `task:${String(r.task_id)}`,
  run: async (args, tc) => {
    const { id } = await tc.portal.call<{ id: number }>("taskCreate", {
      params: { job_id: args.job_id },
      body: { description: args.description, personnel_id: args.person_id, due_date: args.due_date },
    });
    return { saved: true, task_id: id, link: link(tc, `/site-tasks/${encodeURIComponent(args.job_id)}`) };
  },
});

const updateTask = defineTool({
  name: "update_task",
  title: "Update a task",
  description: "Marks a task open, in progress or done, or gives it to someone else. Change one thing at a time.",
  offeredTo: holds(CAP.ownTasks, CAP.manageJobs, CAP.assignTasks),
  changes: true,
  overwrites: true,
  repeatable: true,
  input: z.strictObject({
    task_id: z.int().min(1).describe("From list_tasks."),
    status: z.enum(["open", "in_progress", "done"]).optional(),
    person_id: personIdInput.nullable().optional().describe("person_id from list_people, or null to leave it with nobody."),
  }),
  ref: (r) => `task:${String(r.task_id)}`,
  run: async (args, tc) => {
    if ((args.status === undefined) === (args.person_id === undefined)) {
      throw new ToolRefusal("Give either status or person_id, one at a time.");
    }
    if (args.status !== undefined) {
      await tc.portal.call("taskStatus", { params: { id: args.task_id }, body: { status: args.status } });
    } else {
      await tc.portal.call("taskAssign", { params: { id: args.task_id }, body: { personnel_id: args.person_id } });
    }
    return { saved: true, task_id: args.task_id, link: link(tc, "/tasks") };
  },
});

export const CHANGE_TOOLS: readonly AgentTool[] = [
  savePurchaseOrderDraft, saveRfqDraft, saveSubcontractDraft, createTask, updateTask,
];
