/**
 * AgentConnectPage — the page an assistant sends a person to (ADR-0007). What it must get right: it
 * chooses nothing for them, says where the connection goes, never leaves until the Worker has said
 * where to, and can always be declined without a password.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/auth", () => ({ useAuth: () => ({ logout: vi.fn() }) }));

import { AgentConnectPage, leave } from "../AgentConnectPage";

const ASKING = { client_name: "Helper", redirect_host: "claude.ai", on_this_computer: false, days: 30 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let calls: { url: string; body: Record<string, unknown> | null }[];
let answers: Response[];
const go = vi.spyOn(leave, "to").mockImplementation(() => {});

beforeEach(() => {
  calls = [];
  answers = [];
  go.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    return answers.shift() ?? json({ error: "internal_error" }, 500);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(asking: object = ASKING) {
  answers.push(json(asking));
  render(<AgentConnectPage request="h/1" canConnect onHome={() => {}} />);
  await screen.findByText("Helper");
}
const button = (name: string) => screen.getByRole("button", { name });
const typePassword = () => fireEvent.change(screen.getByLabelText("Your portal password"), { target: { value: "pw-example" } });

describe("AgentConnectPage", () => {
  it("says who is asking and where it goes, and picks nothing for the person", async () => {
    await open();
    expect(calls[0].url).toBe("/api/agents/consent?request=h%2F1");
    expect(screen.getByText("claude.ai")).toBeTruthy();
    for (const radio of screen.getAllByRole("radio")) expect((radio as HTMLInputElement).checked).toBe(false);
    expect(document.body.textContent).toContain("never generate, approve or send");
    expect((button("Connect") as HTMLButtonElement).disabled).toBe(true); // no password yet
    typePassword();
    fireEvent.click(button("Connect"));
    expect(screen.getByRole("alert").textContent).toBe("Choose what it may do first.");
    expect(calls).toHaveLength(1); // nothing was sent
  });

  it.each([
    [/^Look things up(?! and)/, "read"],
    [/^Look things up and prepare drafts/, "read_write"],
  ])("sends exactly what was chosen: %s", async (label, access) => {
    await open();
    fireEvent.click(screen.getByRole("radio", { name: label }));
    typePassword();
    answers.push(json({ redirect_to: "https://claude.ai/done" }));
    fireEvent.click(button("Connect"));
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://claude.ai/done"));
    expect(calls[1]).toEqual({ url: "/api/agents/consent", body: { request: "h/1", decision: "approve", access, password: "pw-example" } });
  });

  it("can be declined with no choice and no password", async () => {
    await open();
    answers.push(json({ redirect_to: "https://claude.ai/no" }));
    fireEvent.click(button("Don't connect"));
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://claude.ai/no"));
    expect(calls[1].body).toEqual({ request: "h/1", decision: "deny" });
  });

  it("warns plainly when the connection goes to a program on this computer", async () => {
    await open({ ...ASKING, redirect_host: "127.0.0.1", on_this_computer: true });
    expect(document.body.textContent).toContain("a program on this computer");
    expect(document.body.textContent).toContain("Only continue if you just started connecting it yourself");
  });

  it("a wrong password stays here, clears the box and can be tried again", async () => {
    await open();
    fireEvent.click(screen.getByRole("radio", { name: /^Look things up(?! and)/ }));
    typePassword();
    answers.push(json({ error: "agent_password_wrong" }, 403));
    fireEvent.click(button("Connect"));
    expect((await screen.findByRole("alert")).textContent).toBe("That password isn't right.");
    expect((screen.getByLabelText("Your portal password") as HTMLInputElement).value).toBe("");
    expect(go).not.toHaveBeenCalled();
  });

  it("a request the person didn't start can't be approved until they say so on their own page", async () => {
    answers.push(json({ error: "agent_not_started_here" }, 409));
    render(<AgentConnectPage request="h/1" canConnect onHome={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toContain("If someone sent you this link, close this page");
    expect(screen.queryByLabelText("Your portal password")).toBeNull();
    expect(screen.getByRole("link", { name: "Open Connected agents" }).getAttribute("href")).toBe("/agents");
    answers.push(json({ error: "agent_not_started_here" }, 409));
    fireEvent.click(button("I've done that"));
    expect((button("Checking…") as HTMLButtonElement).disabled).toBe(true); // a press that changes nothing still shows
    await screen.findByRole("button", { name: "I've done that" });
    answers.push(json(ASKING));
    fireEvent.click(button("I've done that"));
    await screen.findByLabelText("Your portal password");
  });

  it("a dropped connection can be tried again", async () => {
    render(<AgentConnectPage request="h/1" canConnect onHome={() => {}} />); // answered with a 500
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load this page");
    answers.push(json(ASKING));
    fireEvent.click(button("Try again"));
    await screen.findByLabelText("Your portal password");
  });

  it("leaves no password behind, and loads afresh when the person presses Back", async () => {
    await open();
    fireEvent.click(screen.getByRole("radio", { name: /^Look things up(?! and)/ }));
    typePassword();
    answers.push(json({ redirect_to: "https://claude.ai/back" }));
    fireEvent.click(button("Connect"));
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://claude.ai/back"));
    expect((screen.getByLabelText("Your portal password") as HTMLInputElement).value).toBe("");
    const again = vi.spyOn(leave, "again").mockImplementation(() => {});
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(again).not.toHaveBeenCalled();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(again).toHaveBeenCalledOnce();
  });

  it("names the portal's own address, so a request passed on by another server can be spotted", async () => {
    await open();
    expect(screen.getByText(`${window.location.origin}/mcp`)).toBeTruthy();
  });

  it("a request that ran out leaves nothing to press", async () => {
    answers.push(json({ error: "agent_request_expired" }, 404));
    render(<AgentConnectPage request="old" canConnect onHome={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toContain("expired or was already answered");
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it.each([
    [{ problem: "not_allowed", canConnect: true }, "doesn't accept connections from that app"],
    [{ problem: "not_recognized", canConnect: true }, "couldn't be read"],
    [{ canConnect: true }, "couldn't be read"],
    [{ request: "h", canConnect: false }, "Your account can't connect an assistant"],
  ])("explains why there is nothing to answer, without asking the Worker: %o", (props, text) => {
    render(<AgentConnectPage {...props} onHome={() => {}} />);
    expect(screen.getByRole("alert").textContent).toContain(text);
    expect(calls).toHaveLength(0);
  });
});
