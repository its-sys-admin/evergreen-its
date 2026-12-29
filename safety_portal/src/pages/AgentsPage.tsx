import { useCallback, useEffect, useRef, useState } from "react";
import { PageShell } from "../components/PageShell";
import {
  changeText, dayText, disconnectAgent, endedText, fetchAgentConnections, startConnecting, timeText, whenText, type AgentConnectionRow, type AgentConnections,
} from "../lib/agents";
import { ApiError } from "../lib/errorCopy";

const messageOf = (e: unknown, fallback: string): string => (e instanceof ApiError ? e.message : fallback);

/**
 * Connected agents (ADR-0007): the address to give an assistant, what is connected, what it changed,
 * and the way to cut it off. An admin also sees other people's connections, so one belonging to
 * someone who is away can still be ended.
 */
export function AgentsPage({ onHome }: { onHome: () => void }) {
  const [data, setData] = useState<AgentConnections | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<string | null>(null); // the row whose Disconnect was pressed once
  const [busy, setBusy] = useState(false);
  const [until, setUntil] = useState<number | null>(null); // when the press of "Connect an assistant" runs out
  const known = useRef<Set<string> | null>(null); // connections already on the page

  const load = useCallback(async (quiet = false) => {
    try {
      const next = await fetchAgentConnections();
      const made = known.current === null ? undefined : next.connections.find((c) => c.mine && c.ended === null && !known.current?.has(c.id));
      known.current = new Set(next.connections.map((c) => c.id));
      setData(next);
      setLoadError(null);
      if (made) {
        // One press is good for one assistant, so the page goes back to the start.
        setUntil(null);
        setBanner({ ok: true, text: `${made.client_name} is connected.` });
      }
    } catch (e) {
      if (!quiet) setLoadError(messageOf(e, "Couldn't load your connections. Check your connection and try again."));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // The person says yes in another tab. Look again when they come back to this one.
  const lastWake = useRef(0);
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastWake.current < 1500) return;
      lastWake.current = Date.now();
      void load(true);
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [load]);

  useEffect(() => {
    if (until === null) return;
    const t = window.setTimeout(() => {
      setUntil(null);
      setBanner({ ok: false, text: "Time ran out. Press Connect an assistant to start again." });
    }, until - Date.now());
    return () => window.clearTimeout(t);
  }, [until]);

  async function disconnect(c: AgentConnectionRow) {
    setBusy(true);
    try {
      await disconnectAgent(c.id);
      setBanner({ ok: true, text: `${c.client_name} is disconnected.` });
      setAsking(null);
      await load();
    } catch (e) {
      setBanner({ ok: false, text: messageOf(e, "That didn't go through. It may still be connected. Try again.") });
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    setBusy(true);
    try {
      const end = Date.now() + (await startConnecting()) * 60_000;
      setUntil(end);
      setBanner({ ok: true, text: `You have until ${timeText(end)} to connect one assistant.` });
    } catch (e) {
      setBanner({ ok: false, text: messageOf(e, "That didn't go through. Check your connection and try again.") });
    } finally {
      setBusy(false);
    }
  }

  async function copyAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setBanner({ ok: true, text: "Address copied." });
    } catch {
      setBanner({ ok: false, text: "Couldn't copy it. Select the address and copy it yourself." });
    }
  }

  const live = data?.connections.filter((c) => c.ended === null) ?? [];
  const ended = data?.connections.filter((c) => c.ended !== null) ?? [];
  const nameOf = new Map(data?.connections.map((c) => [c.id, c]) ?? []);
  const owner = (c: AgentConnectionRow | undefined): string => (c === undefined || c.mine ? "" : `, for ${c.person ?? "a removed account"}`);

  return (
    <PageShell onHome={onHome}>
      <div className="agent-stack">
        <div role="status">
          {banner ? <p className={banner.ok ? "banner banner--ok" : "banner banner--err"}>{banner.text}</p> : null}
        </div>
        <section className="card">
          <h1 className="page__heading">Connected agents</h1>
          <p>
            Your own AI assistant can look things up here and prepare drafts for you. It works as you, sees only what you can see, and can't
            generate, approve or send anything.
          </p>
          {loadError !== null ? (
            <>
              <p className="login__error" role="alert">{loadError}</p>
              <button type="button" className="btn btn--secondary" onClick={() => void load()}>Try again</button>
            </>
          ) : data === null ? (
            <p className="muted">Loading…</p>
          ) : until === null ? (
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void start()}>Connect an assistant</button>
          ) : (
            <>
              <p>Add this address as a custom connector (some apps say MCP server) in your assistant's settings:</p>
              <div className="agent-address">
                <code>{data.address}</code>
                <button type="button" className="btn btn--secondary" onClick={() => void copyAddress(data.address)}>Copy address</button>
                <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void start()}>Restart the clock</button>
              </div>
              <p>It will bring you back to the portal to say yes. You have until {timeText(until)}, for one assistant.</p>
              <p className="muted">Never type your portal password into the assistant itself.</p>
            </>
          )}
        </section>

        {data !== null ? (
          <section className="card" aria-labelledby="agents-live">
            <h2 className="page__heading" id="agents-live">Connected now</h2>
            <p className="muted">
              {live.length === 0 ? "Nothing is connected." : "These keep working after you sign out of the portal. Disconnect one to stop it."}
            </p>
            {live.length === 0 ? null : (
              <ul className="agent-list">
                {live.map((c) => (
                  <li key={c.id}>
                    <div className="agent-list__what">
                      <strong>{c.client_name}</strong>{owner(c)}
                      <p className="muted">
                        {c.access === "read" ? "Can look things up" : "Can look things up and prepare drafts"}. Goes to {c.redirect_host}.{" "}
                        {c.last_used_at === null ? "Not used yet" : `Last used ${whenText(c.last_used_at)}`}. Ends {dayText(c.expires_at)}.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn--retire"
                      disabled={busy}
                      aria-label={`${asking === c.id ? "Confirm: disconnect" : "Disconnect"} ${c.client_name}${owner(c)}`}
                      onClick={() => (asking === c.id ? void disconnect(c) : setAsking(c.id))}
                    >
                      {asking === c.id ? "Confirm disconnect" : "Disconnect"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {data !== null && data.changes.length > 0 ? (
          <section className="card" aria-labelledby="agents-did">
            <h2 className="page__heading" id="agents-did">What they changed</h2>
            <ul className="agent-list">
              {data.changes.map((c, i) => (
                <li key={`${c.created_at}:${i}`}>
                  <div className="agent-list__what">
                    {changeText(c)}
                    <p className="muted">
                      {nameOf.get(c.connection_id)?.client_name ?? "An earlier connection"}{owner(nameOf.get(c.connection_id))}, {whenText(c.created_at)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {ended.length > 0 ? (
          <section className="card" aria-labelledby="agents-ended">
            <h2 className="page__heading" id="agents-ended">Ended</h2>
            <ul className="agent-list">
              {ended.map((c) => (
                <li key={c.id}>
                  <div className="agent-list__what">
                    <strong>{c.client_name}</strong>{owner(c)}
                    <p className="muted">{endedText(c.ended ?? "")}. Connected {whenText(c.created_at)}.</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </PageShell>
  );
}
