// AGENT ACCESS — turning portal values into plain ones and back (ADR-0007). Pure functions.
//
// Money crosses the tool boundary as US-dollar TEXT and is converted digit by digit. The routes
// store integer cents and per-watt microcents; asking an assistant for either invites a silent
// hundredfold error, and parsing dollars as a float invites a one-cent one.
import { PortalRefusal } from "./agent_dispatch";

/** Something the tool itself can explain. The message goes to the assistant as written. */
export class ToolRefusal extends PortalRefusal {
  constructor(message: string) {
    super(null, 400);
    this.message = message;
  }
}

/** "1,234.5" with scale 2 → 123450. Refuses more digits than the scale holds. */
export function decimalToInteger(text: string, scale: number, what: string): number {
  const clean = text.trim().replace(/^\$\s*/, "");
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(clean);
  if (!m) throw new ToolRefusal(`${what} "${text}" is not an amount. Write it like 1234.50.`);
  const fraction = (m[2] ?? "").replace(/0+$/, "");
  if (fraction.length > scale) {
    throw new ToolRefusal(`${what} "${text}" has too many decimal places (${scale} at most).`);
  }
  const value = Number(m[1].replace(/,/g, "") + fraction.padEnd(scale, "0"));
  if (!Number.isSafeInteger(value)) throw new ToolRefusal(`${what} "${text}" is too large.`);
  return value;
}

export const dollarsToCents = (text: string, what: string): number => decimalToInteger(text, 2, what);
/** Dollars per watt → microcents per watt, the unit the per-watt purchase order stores. */
export const perWattToMicrocents = (text: string, what: string): number => decimalToInteger(text, 8, what);
/** "8.25" percent → 825 basis points. */
export const percentToBasisPoints = (text: string, what: string): number =>
  decimalToInteger(text.replace(/\s*%\s*$/, ""), 2, what);

function integerToDecimal(value: number, scale: number, minDecimals: number): string {
  const digits = String(Math.abs(value)).padStart(scale + 1, "0");
  const whole = digits.slice(0, -scale).replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = digits.slice(-scale).replace(/0+$/, "").padEnd(minDecimals, "0");
  return `${value < 0 ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function money(cents: unknown): string | null {
  const v = num(cents);
  if (v === null) return null;
  const text = integerToDecimal(v, 2, 2);
  return text.startsWith("-") ? `-$${text.slice(1)}` : `$${text}`;
}
export function perWatt(microcents: unknown): string | null {
  const v = num(microcents);
  return v === null ? null : `$${integerToDecimal(v, 8, 2)}`;
}
export function percent(basisPoints: unknown): string | null {
  const v = num(basisPoints);
  return v === null ? null : `${integerToDecimal(v, 2, 0)}%`;
}

const PACIFIC = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
/** Epoch seconds → "2026-08-20 14:05 Pacific", the clock the portal itself shows. */
export function when(epochSeconds: unknown): string | null {
  const v = num(epochSeconds);
  return v === null ? null : `${PACIFIC.format(new Date(v * 1000)).replace(", ", " ")} Pacific`;
}

/** Every word of `search` appears somewhere in the given fields. Empty search matches all. */
export function matches(search: string | undefined, ...fields: unknown[]): boolean {
  const words = (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = fields.flat().filter((f) => f !== null && f !== undefined).join(" ").toLowerCase();
  return words.every((w) => text.includes(w));
}

export interface Page<T> {
  items: T[];
  total: number;
  /** Pass this as `start` to get the next page; absent on the last one. */
  next_start?: number;
}

/** One page of a list that is already in hand. Never drops rows silently: `total` is always the
 *  full count and `next_start` says there is more. */
export function page<T>(rows: T[], start: number, limit: number): Page<T> {
  const items = rows.slice(start, start + limit);
  const end = start + items.length;
  return { items, total: rows.length, ...(end < rows.length && items.length > 0 ? { next_start: end } : {}) };
}

/** Drop null, empty-string and empty-list fields so a result is only what is known. */
export function known(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(([, v]) => !(v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0))),
  );
}

/** The job number as people write it: 2026.384 for site 0, otherwise 2026.384.1. */
export function jobNumber(jobNo: unknown, sitePhase: unknown): string | null {
  if (typeof jobNo !== "string" || jobNo.trim() === "") return null;
  const site = num(sitePhase) ?? 0;
  return site > 0 ? `${jobNo.trim()}.${site}` : jobNo.trim();
}

/** JSON with sorted keys, so the same request hashes the same whatever order it arrived in. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
