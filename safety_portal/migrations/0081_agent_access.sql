-- 0081 — AGENT ACCESS: let a person connect their own AI assistant to the portal (ADR-0007).
--
-- WHAT IT ADDS. Four tables and one capability behind the portal's MCP endpoint (`/mcp`,
-- worker/agent_access.ts). A connected assistant acts AS THE PERSON who connected it: every tool
-- call runs through the same routes, gates and audit rows the website uses, so nothing here grants
-- new reach over portal data. These tables only record WHO connected WHAT, and what it did.
--
-- ORDER DEPENDENCY (activation): apply this to the live D1 BEFORE the Worker that references
-- cap.agents.connect deploys (the 0044 / 0051 / 0058 rule). The feature additionally ships behind
-- AGENT_ACCESS_ENABLED in wrangler.jsonc: while that is not "true" every one of these addresses
-- behaves as if the feature did not exist, and connections made earlier are refused but not ended.
-- The daily prune uses these tables either way.
--
-- No existing table is touched and no existing row changes.

-- ── Sign-in library storage ──────────────────────────────────────────────────────────────────────
-- The OAuth library (@cloudflare/workers-oauth-provider) keeps its records in a key/value store it
-- calls OAUTH_KV. Workers KV is EVENTUALLY consistent: a disconnect could take up to a minute to
-- reach another location, during which a revoked assistant still works. D1 is strongly consistent
-- on the primary, so the same five operations are served from this table instead
-- (worker/agent_store.ts). Tokens and codes are stored by the library as HASHES, and each grant's
-- private data is encrypted with a key only the token holder has.
CREATE TABLE IF NOT EXISTS agent_oauth_kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  metadata   TEXT,                       -- JSON, or NULL
  expires_at INTEGER                     -- epoch seconds; NULL = no expiry. Expired = absent to every read.
);
CREATE INDEX IF NOT EXISTS idx_agent_oauth_kv_expires ON agent_oauth_kv(expires_at);

-- ── Connections ──────────────────────────────────────────────────────────────────────────────────
-- One row per "yes" a person gave on the consent page. This row, not the token, is the authority:
-- every call re-reads it (and the live user row) and is refused once it is disconnected or expired,
-- or once the account is disabled, has its password changed, or loses cap.agents.connect.
CREATE TABLE IF NOT EXISTS agent_connections (
  id             TEXT PRIMARY KEY,       -- uuid minted at consent; rides inside the token's private data
  user_id        INTEGER NOT NULL,       -- users.id. The id, not the username: a username can be renamed.
  client_id      TEXT NOT NULL,
  client_name    TEXT NOT NULL,          -- what the assistant CALLS ITSELF. Never verified; display only.
  redirect_host  TEXT NOT NULL,          -- where the sign-in was sent, the one fact about it that IS checked
  access         TEXT NOT NULL CHECK (access IN ('read', 'read_write')),
  credential_tag TEXT NOT NULL,          -- SHA-256 over the password hash at consent; a password change breaks it
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,       -- absolute. Refreshing a token never moves it.
  last_used_at   INTEGER,
  ended_at       INTEGER,                -- NULL = live
  ended_by       TEXT,                   -- acting username, or '(system)'
  ended_reason   TEXT                    -- 'disconnected' | 'replaced' | 'password_changed' | …
);
CREATE INDEX IF NOT EXISTS idx_agent_connections_user ON agent_connections(user_id, created_at);

-- ── Calls ────────────────────────────────────────────────────────────────────────────────────────
-- What each connection did. The portal's own audit_log still carries the row the route itself
-- writes, under the person's name, as if they had clicked the button, with this connection's id in
-- its detail (`via_agent`). Changes are written ahead (outcome 'started') so a crash mid-call is
-- visible. Arguments are never stored, only a hash, because they can hold prices and personal
-- contact details. Look-ups are kept 30 days, changes 365.
CREATE TABLE IF NOT EXISTS agent_calls (
  id            TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  user_id       INTEGER NOT NULL,
  tool          TEXT NOT NULL,
  changes_data  INTEGER NOT NULL,        -- 1 = a tool that saves something
  args_hash     TEXT NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('started', 'ok', 'refused', 'failed')),
  result_ref    TEXT,                    -- e.g. 'purchase_order:41'
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_calls_connection ON agent_calls(connection_id, created_at);
-- The repeat guard's lookup: same connection, same tool, same arguments, recently.
CREATE INDEX IF NOT EXISTS idx_agent_calls_repeat ON agent_calls(connection_id, tool, args_hash, created_at);

-- ── Counters ─────────────────────────────────────────────────────────────────────────────────────
-- Fixed-window counters for the endpoints a stranger can reach (registration, token, authorize),
-- for password attempts on the consent page, and per connection. `bucket` never holds a raw IP
-- address: it is hashed with the session signing key first (an IPv6 one by its /64).
CREATE TABLE IF NOT EXISTS agent_rate (
  bucket       TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits         INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS idx_agent_rate_window ON agent_rate(window_start);

-- ── Capability ───────────────────────────────────────────────────────────────────────────────────
-- Granted to admin (the Office tier) only. Enumerated explicitly, never `SELECT … FROM
-- capabilities`, and it must be explicit: 0013's admin grant was a seed-time catch-all that does
-- not pick up capabilities added after it.
--
-- TO WIDEN to crew-lead managers (an operator decision):
--   INSERT INTO role_capabilities (role_key, capability_key) VALUES ('manager', 'cap.agents.connect');
-- TO TURN OFF for a role (ends its connections on their next call):
--   DELETE FROM role_capabilities WHERE role_key = '<role>' AND capability_key = 'cap.agents.connect';
INSERT OR IGNORE INTO capabilities (key, label, description) VALUES
  ('cap.agents.connect', 'Connect an AI assistant',
   'Connect a personal AI assistant to the portal, and manage your own connections. The assistant can only do what the person could already do on the website, less everything that approves, generates or sends.');

INSERT OR IGNORE INTO role_capabilities (role_key, capability_key) VALUES
  ('admin', 'cap.agents.connect');
