/** AgentsPage — what is connected, what it changed, and cutting it off (ADR-0007). */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/auth", () => ({ useAuth: () => ({ logout: vi.fn() }) }));

import { AgentsPage } from "../AgentsPage";

const row = (over: object) => ({
  id: "c1", mine: true, person: "office.one", client_name: "Helper", redirect_host: "claude.ai", access: "read",
  created_at: 1_780_000_000, expires_at: 1_782_592_000, last_used_at: null, ended: null, ...over,
});
const DATA = {
  address: "https://portal.example/mcp",
  connections: [
    row({}),
    row({ id: "c2", mine: false, person: "office.two", client_name: "Other", access: "read_write", last_used_at: 1_780_000_500 }),
    row({ id: "c3", client_name: "Old one", ended: "password_changed" }),
  ],
  changes: [
    { connection_id: "c2", tool: "save_purchase_order_draft", outcome: "ok", result_ref: "purchase_order:12", created_at: 1_780_000_400 },
    { connection_id: "gone", tool: "create_task", outcome: "started", result_ref: null, created_at: 1_780_000_300 },
  ],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let calls: { url: string; method: string }[];
let answers: Response[];
beforeEach(() => {
  calls = [];
  answers = [json(DATA)];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET" });
    return answers.shift() ?? json({ error: "internal_error" }, 500);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const section = (name: string) => within(screen.getByRole("region", { name }));

describe("AgentsPage", () => {
  it("gives the address only once the person says they are connecting one", async () => {
    render(<AgentsPage onHome={() => {}} />);
    const start = await screen.findByRole("button", { name: "Connect an assistant" });
    expect(screen.queryByText("https://portal.example/mcp")).toBeNull();
    answers.push(json({ ok: true, minutes: 15 }));
    fireEvent.click(start);
    expect(await screen.findByText("https://portal.example/mcp")).toBeTruthy();
    expect(calls[1]).toEqual({ url: "/api/agents/start", method: "POST" });
    expect(screen.getByRole("status").textContent).toMatch(/^You have until .+ to connect one assistant\.$/);
  });

  it("keeps the address back when starting failed", async () => {
    render(<AgentsPage onHome={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect an assistant" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    expect(screen.queryByText("https://portal.example/mcp")).toBeNull();
  });

  it("notices, on coming back to this tab, that the assistant was connected in the other one", async () => {
    render(<AgentsPage onHome={() => {}} />);
    answers.push(json({ ok: true, minutes: 15 }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect an assistant" }));
    await screen.findByText("https://portal.example/mcp");
    answers.push(json({ ...DATA, connections: [row({ id: "c9", client_name: "New helper" }), ...DATA.connections] }));
    fireEvent.focus(window);
    expect(await screen.findByText("New helper is connected.")).toBeTruthy();
    expect(section("Connected now").getByText("New helper")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect an assistant" })).toBeTruthy(); // one press, one assistant
    expect(screen.queryByText("https://portal.example/mcp")).toBeNull();
  });

  it("keeps the address on screen when that quiet second look fails, and takes it away when time runs out", async () => {
    render(<AgentsPage onHome={() => {}} />);
    answers.push(json({ ok: true, minutes: 0.005 }));
    const press = await screen.findByRole("button", { name: "Connect an assistant" });
    fireEvent.click(press);
    await screen.findByText("https://portal.example/mcp");
    fireEvent.focus(window); // answered with a 500
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await screen.findByText(/Time ran out/)).toBeTruthy();
    expect(screen.queryByText("https://portal.example/mcp")).toBeNull();
  });

  it("shows what is live, what was changed and what ended", async () => {
    render(<AgentsPage onHome={() => {}} />);
    await screen.findByRole("region", { name: "Connected now" });
    const live = section("Connected now");
    expect(live.getAllByRole("listitem")).toHaveLength(2);
    expect(live.getByText(/Can look things up\. Goes to claude\.ai\. Not used yet/)).toBeTruthy();
    expect(live.getByText(/Can look things up and prepare drafts\./)).toBeTruthy();
    expect(live.getAllByRole("listitem")[1].textContent).toContain("for office.two"); // someone else's is named
    const did = section("What they changed").getAllByRole("listitem");
    expect(did[0].textContent).toContain("Purchase order draft 12: saved");
    expect(did[1].textContent).toContain("New task: no result recorded, so check it");
    expect(did[1].textContent).toContain("An earlier connection");
    expect(section("Ended").getByText(/Ended: password changed/)).toBeTruthy();
  });

  it("disconnects only on the second press, then reloads", async () => {
    render(<AgentsPage onHome={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Helper" }));
    expect(calls).toHaveLength(1); // armed, nothing sent
    answers.push(json({ ok: true }), json({ ...DATA, connections: [], changes: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: disconnect Helper" }));
    expect(await screen.findByText("Helper is disconnected.")).toBeTruthy();
    expect(calls[1]).toEqual({ url: "/api/agents/connections/c1/disconnect", method: "POST" });
    await waitFor(() => expect(screen.getByText("Nothing is connected.")).toBeTruthy());
  });

  it("a failed disconnect says it may still be connected", async () => {
    render(<AgentsPage onHome={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Helper" }));
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: disconnect Helper" }));
    expect(await screen.findByText(/It may still be connected/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm: disconnect Helper" })).toBeTruthy();
  });

  it("a failed load says so, never 'nothing is connected'", async () => {
    answers = [json({ error: "internal_error" }, 500)];
    render(<AgentsPage onHome={() => {}} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Nothing is connected.")).toBeNull();
    answers.push(json(DATA));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Connect an assistant" })).toBeTruthy();
  });
});
