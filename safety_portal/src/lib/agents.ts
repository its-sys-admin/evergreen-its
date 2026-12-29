// "Connected agents" — the person's side of letting their own AI assistant use the portal (ADR-0007).
// The Worker decides everything; these are the calls the two pages make.
import { raiseApiError } from "./errorCopy";

export type AgentAccess = "read" | "read_write";

/** What an assistant asking to connect says about itself, and the one checked fact: where the answer goes. */
export interface AgentRequest {
  client_name: string;
  redirect_host: string;
  on_this_computer: boolean;
  days: number;
}

export interface AgentConnectionRow {
  id: string;
  mine: boolean;
  person: string | null;
  client_name: string;
  redirect_host: string;
  access: AgentAccess;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  /** null = still connected; otherwise why it stopped. */
  ended: string | null;
}

export interface AgentChangeRow {
  connection_id: string;
  tool: string;
  outcome: "started" | "ok" | "refused" | "failed";
  /** "purchase_order:12", "task:7" … or null when nothing was made. */
  result_ref: string | null;
  created_at: number;
}

export interface AgentConnections {
  connections: AgentConnectionRow[];
  changes: AgentChangeRow[];
  /** The address the person gives their assistant. */
  address: string;
}

async function read<T>(res: Response): Promise<T> {
  if (!res.ok) await raiseApiError(res);
  return (await res.json()) as T;
}

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

export const fetchAgentRequest = async (request: string): Promise<AgentRequest> =>
  read(await fetch(`/api/agents/consent?request=${encodeURIComponent(request)}`, { credentials: "same-origin" }));

/** Says this person is about to connect one. Without it an approval is refused, so a link sent by
 *  someone else can't be approved by mistake. Resolves to how many minutes it counts for. */
export const startConnecting = async (): Promise<number> =>
  (await read<{ minutes: number }>(await post("/api/agents/start", {}))).minutes;

/** Answers the assistant. Resolves to the address the browser must now go to. */
export const answerAgentRequest = async (
  request: string,
  answer: { decision: "deny" } | { decision: "approve"; access: AgentAccess; password: string },
): Promise<string> => (await read<{ redirect_to: string }>(await post("/api/agents/consent", { request, ...answer }))).redirect_to;

export const fetchAgentConnections = async (): Promise<AgentConnections> =>
  read(await fetch("/api/agents/connections", { credentials: "same-origin" }));

export const disconnectAgent = async (id: string): Promise<void> => {
  await read(await post(`/api/agents/connections/${encodeURIComponent(id)}/disconnect`, {}));
};

// ── Wording ──

const ENDED: Record<string, string> = {
  disconnected: "Disconnected",
  replaced: "Replaced by a newer connection",
  expired: "Ended after 30 days",
  password_changed: "Ended: password changed",
  account_disabled: "Ended: account turned off",
  not_allowed: "Stopped: this account may no longer connect assistants",
};
export const endedText = (reason: string): string => ENDED[reason] ?? "Ended";

const DID: Record<string, string> = {
  save_purchase_order_draft: "Purchase order draft",
  save_rfq_draft: "RFQ draft",
  save_subcontract_draft: "Subcontract draft",
  create_task: "New task",
  update_task: "Task update",
};
const RESULT: Record<AgentChangeRow["outcome"], string> = {
  ok: "saved", refused: "not saved", failed: "went wrong partway, so check it", started: "no result recorded, so check it",
};
/** "Purchase order draft 12: saved". */
export function changeText(c: AgentChangeRow): string {
  const id = c.result_ref?.split(":")[1];
  return `${DID[c.tool] ?? c.tool.replaceAll("_", " ")}${id ? ` ${id}` : ""}: ${RESULT[c.outcome]}`;
}

export const whenText = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const timeText = (epochMs: number): string => new Date(epochMs).toLocaleTimeString(undefined, { timeStyle: "short" });
export const dayText = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toLocaleDateString(undefined, { dateStyle: "medium" });
