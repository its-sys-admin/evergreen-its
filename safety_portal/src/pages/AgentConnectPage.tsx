import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { PageShell } from "../components/PageShell";
import { answerAgentRequest, fetchAgentRequest, type AgentAccess, type AgentRequest } from "../lib/agents";
import { ApiError } from "../lib/errorCopy";

/** Leaving for the assistant's own address, and loading afresh. A seam, because jsdom cannot navigate. */
export const leave = { to: (url: string): void => window.location.assign(url), again: (): void => window.location.reload() };

const PROBLEMS: Record<string, string> = {
  not_recognized: "That assistant's request couldn't be read. Go back to the assistant and start connecting again.",
  not_allowed: "The portal doesn't accept connections from that app. Ask the office if you think it should.",
};

/**
 * The page an assistant sends a person to (ADR-0007). It says who is asking and where the answer
 * goes, and asks for a choice and a password. The app's name is whatever it calls itself, so the
 * wording never vouches for it; the address is the fact the Worker checked.
 */
export function AgentConnectPage({
  request,
  problem,
  canConnect,
  onHome,
}: {
  request?: string;
  problem?: string;
  canConnect: boolean;
  onHome: () => void;
}) {
  const [asking, setAsking] = useState<AgentRequest | null>(null);
  const [access, setAccess] = useState<AgentAccess | null>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null); // nothing left to answer
  const [notStarted, setNotStarted] = useState<string | null>(null); // the person has to say it was them, on their own page
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);

  const stopped = !canConnect
    ? "Your account can't connect an assistant. Ask the office if you need this."
    : problem !== undefined || request === undefined
      ? (PROBLEMS[problem ?? ""] ?? PROBLEMS.not_recognized)
      : over;

  useEffect(() => {
    if (!canConnect || problem !== undefined || request === undefined) return;
    let live = true;
    fetchAgentRequest(request).then(
      (r) => {
        if (!live) return;
        setChecking(false);
        setNotStarted(null);
        setLoadError(null);
        setAsking(r);
      },
      (e: unknown) => {
        if (!live) return;
        setChecking(false);
        const code = e instanceof ApiError ? e.code : "";
        setLoadError(null);
        if (code === "agent_not_started_here") setNotStarted((e as ApiError).message);
        else if (code === "agent_request_expired") setOver((e as ApiError).message);
        else setLoadError("Couldn't load this page. Check your connection and try again.");
      },
    );
    return () => {
      live = false;
    };
  }, [request, problem, canConnect, tries]);

  // Pressing Back after answering would bring this page back exactly as it was left: busy for ever.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) leave.again();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  function checkAgain() {
    setChecking(true);
    setTries((n) => n + 1);
  }

  async function answer(body: Parameters<typeof answerAgentRequest>[1]) {
    if (request === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const next = await answerAgentRequest(request, body);
      setPassword("");
      leave.to(next); // stays busy: the browser is leaving
    } catch (e) {
      setBusy(false);
      setPassword("");
      if (e instanceof ApiError && e.code === "agent_request_expired") setOver(e.message);
      else if (e instanceof ApiError && e.code === "agent_not_started_here") {
        setAsking(null);
        setNotStarted(e.message);
      }
      else setError(e instanceof ApiError ? e.message : "That didn't go through. Check your connection and try again.");
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (access === null) setError("Choose what it may do first.");
    else void answer({ decision: "approve", access, password });
  }

  return (
    <PageShell onHome={onHome}>
      <section className="card">
        <h1 className="page__heading">Connect an assistant</h1>
        {stopped !== null ? (
          <p className="login__error" role="alert">{stopped}</p>
        ) : loadError !== null ? (
          <>
            <p className="login__error" role="alert">{loadError}</p>
            <button className="btn btn--secondary" type="button" disabled={checking} onClick={checkAgain}>
              {checking ? "Checking…" : "Try again"}
            </button>
          </>
        ) : notStarted !== null ? (
          <>
            <p className="login__error" role="alert">{notStarted}</p>
            <div className="jha__actions">
              <a className="btn btn--secondary agent-ask__open" href="/agents" target="_blank" rel="noreferrer">Open Connected agents</a>
              <button className="btn btn--secondary" type="button" disabled={checking} onClick={checkAgain}>
                {checking ? "Checking…" : "I've done that"}
              </button>
            </div>
          </>
        ) : asking === null ? (
          <p className="muted">Loading…</p>
        ) : (
          <form onSubmit={onSubmit} noValidate>
            <p className="agent-ask__who">
              An app that calls itself <strong>{asking.client_name}</strong> is asking to use the portal as you.
            </p>
            <p className="agent-ask__to">
              {asking.on_this_computer ? (
                <>The connection goes to <strong>a program on this computer</strong>. Only continue if you just started connecting it yourself.</>
              ) : (
                <>The connection goes to <strong>{asking.redirect_host}</strong>. If you didn't just start this there, choose Don't connect.</>
              )}
            </p>
            <p>
              Only continue if the address you gave your assistant was <strong className="agent-ask__address">{window.location.origin}/mcp</strong>.
            </p>
            <fieldset className="agent-ask__choices">
              <legend className="field__label">What may it do?</legend>
              <label className="agent-ask__choice">
                <input type="radio" name="access" checked={access === "read"} onChange={() => setAccess("read")} />
                <strong>Look things up</strong>
                <small>
                  Jobs, schedules, materials, hours, people, equipment, tasks, filed forms, vendors, and purchase orders, RFQs and subcontracts
                  with their prices, as far as you can see them yourself.
                </small>
              </label>
              <label className="agent-ask__choice">
                <input type="radio" name="access" checked={access === "read_write"} onChange={() => setAccess("read_write")} />
                <strong>Look things up and prepare drafts</strong>
                <small>Also save draft purchase orders, RFQs and subcontracts, and add or update tasks. Everything it saves has your name on it.</small>
              </label>
            </fieldset>
            <p className="muted">
              It can never generate, approve or send a document. That stays with you, here. What it reads goes to the company that runs the
              assistant.
            </p>
            <label className="field">
              <span className="field__label">Your portal password</span>
              <input
                className="field__input"
                type="password"
                name="password"
                autoComplete="current-password"
                maxLength={256}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {error !== null ? <p className="login__error" role="alert">{error}</p> : null}
            <div className="jha__actions">
              <button className="btn btn--primary" type="submit" disabled={busy || password === ""}>
                {busy ? "Working…" : "Connect"}
              </button>
              <button className="btn btn--secondary" type="button" disabled={busy} onClick={() => void answer({ decision: "deny" })}>
                Don't connect
              </button>
            </div>
            <p className="muted">
              It lasts {asking.days} days. It ends sooner if you disconnect it on the Connected agents page or change your password.
            </p>
          </form>
        )}
      </section>
    </PageShell>
  );
}
