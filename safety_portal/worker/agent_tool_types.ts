// AGENT ACCESS — the shape of one tool (ADR-0007).
import type { z } from "zod";
import type { PortalCaller } from "./agent_dispatch";
import type { AgentConnection, AgentPerson } from "./agent_store";

export interface ToolContext {
  portal: PortalCaller;
  person: AgentPerson;
  connection: AgentConnection;
  capabilities: ReadonlySet<string>;
}

export type ToolResult = Record<string, unknown>;

export interface AgentTool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  /** Read by the assistant when it picks a tool. Says what it does and what it does not do. */
  description: string;
  /** Offered only to a person who could open the matching page. The route still decides. */
  offeredTo: (capabilities: ReadonlySet<string>) => boolean;
  /** Changes portal data. Offered only on a connection approved for drafts, logged before it runs,
   *  and refused when it repeats an identical recent request. */
  changes: boolean;
  /** Can overwrite something already saved (tells the assistant's app to ask first). */
  overwrites?: boolean;
  /** Repeating the same request is harmless, so the repeat check is skipped. */
  repeatable?: boolean;
  input: S;
  run: (args: z.output<S>, tc: ToolContext) => Promise<ToolResult>;
  /** What a change produced, for the call log ("purchase_order:41"). */
  ref?: (result: ToolResult) => string | null;
}

/** Keeps `args` typed from `input` inside each definition, then forgets it for the shared list. */
export function defineTool<S extends z.ZodObject>(tool: AgentTool<S>): AgentTool {
  return tool as unknown as AgentTool;
}

export const CAP = {
  jobs: "cap.jobtracker.read",
  manageJobs: "cap.jobtracker.manage",
  materials: "cap.materials.receive",
  people: "cap.personnel.read",
  equipment: "cap.equipment.field",
  ownTasks: "cap.tasks.own",
  assignTasks: "cap.tasks.assign",
  forms: "cap.form.request",
  purchasing: "cap.po.manage",
  subcontracts: "cap.subcontracts.manage",
} as const;

export const holds = (...caps: string[]) => (held: ReadonlySet<string>): boolean => caps.some((c) => held.has(c));
