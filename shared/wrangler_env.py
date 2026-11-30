"""Environment for UNATTENDED `npx wrangler` subprocesses — pins the Cloudflare account.

WHY THIS EXISTS (2026-11-30). Every privileged Mac daemon that touches Cloudflare shells out
to wrangler with no TTY: publish_daemon + config_actuator (`d1 migrations list --remote`, then
`npm run deploy`), the operator dashboard's `wrangler secret put`, and verify_cutover VC-08.
When the logged-in OAuth identity can see MORE THAN ONE Cloudflare account, non-interactive
wrangler cannot prompt, so it exits 1 with "More than one account available but unable to
select one in non-interactive mode". A routine `wrangler login` on the production Mac
(2026-11-24) signed in as such an identity, and every form publish halted fail-closed
(`publish_daemon.migration_check_failed`) for six days.

WHY THE wrangler.jsonc PIN ALONE IS NOT ENOUGH. Wrangler resolves the account as
config `account_id` → `CLOUDFLARE_ACCOUNT_ID` → its cached selection. Config-aware commands
(`deploy`, `secret put`, `deployments list`) honour the `account_id` pinned in
safety_portal/wrangler.jsonc — but `d1 migrations list` calls `requireAuth({})` with an
EMPTY config (wrangler 4.105.0, verified in the bundled cli.js and live on the production
Mac), so for it only the environment variable works. That is exactly the command the
publish daemon's + config_actuator's migration gates and verify_cutover VC-08 run. (`d1
migrations apply` and `d1 execute` pass the real config and DO honour the pin.) The env var
is exported to every call site anyway, so a future wrangler that drops the config path for
another command is covered too.

SINGLE SOURCE OF TRUTH. The account id lives ONLY in wrangler.jsonc; this module reads it at
call time (never import time — the long-running dashboard must see an edited file) and
exports it as `CLOUDFLARE_ACCOUNT_ID`, OVERRIDING any inherited value so every wrangler
command in one process agrees with `deploy` (which would use the config pin regardless).

FAIL-OPEN, LOUDLY. If the pin cannot be read the caller gets the inherited environment
unchanged plus a stdlib-logging WARNING (no ITS handler is attached, so it reaches stderr — for
a launchd daemon, its `logs/launchd/<name>.err.log`) — wrangler then behaves exactly as it did before this
module (fine on a single-account login; the original loud wrangler error on a multi-account
one). It never raises: a broken pin must not mask the real wrangler error. The pin's presence
and shape are enforced at CI by tests/test_wrangler_config.py.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Mapping
from pathlib import Path

log = logging.getLogger(__name__)

WRANGLER_CONFIG_PATH = Path(__file__).resolve().parent.parent / "safety_portal" / "wrangler.jsonc"
ACCOUNT_ENV_VAR = "CLOUDFLARE_ACCOUNT_ID"

# Cloudflare account ids are 32 lowercase hex characters.
ACCOUNT_ID_RE = re.compile(r"^[0-9a-f]{32}$")


def strip_jsonc(text: str) -> str:
    """Remove // and /* */ comments plus trailing commas, respecting string literals.

    A plain regex would eat the `//` inside a quoted URL; this walks the text once and drops
    only comment bytes that sit OUTSIDE a JSON string.
    """
    out: list[str] = []
    i, n = 0, len(text)
    in_string = False
    while i < n:
        ch = text[i]
        if in_string:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if text.startswith("//", i):
            nl = text.find("\n", i)
            i = n if nl == -1 else nl
            continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        out.append(ch)
        i += 1
    # Trailing commas before a closing bracket/brace are legal JSONC, illegal JSON.
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def load_wrangler_config(path: Path | None = None) -> dict:
    """Parse wrangler.jsonc into a dict. Raises on a missing/unparseable file."""
    # Read the module global INSIDE the function (not as a default arg) so tests can patch it.
    target = WRANGLER_CONFIG_PATH if path is None else path
    parsed = json.loads(strip_jsonc(target.read_text(encoding="utf-8")))
    if not isinstance(parsed, dict):
        raise ValueError(f"{target} is not a JSON object")
    return parsed


def pinned_account_id(path: Path | None = None) -> str | None:
    """The top-level `account_id` pinned in wrangler.jsonc, or None (with a WARN) when the
    file is unreadable or the pin is missing/malformed."""
    target = WRANGLER_CONFIG_PATH if path is None else path
    try:
        account_id = load_wrangler_config(target).get("account_id")
    except Exception as exc:  # noqa: BLE001 — fail-open by design (see module docstring)
        log.warning("wrangler account pin unreadable (%s: %s) — wrangler will pick the "
                    "account itself", target, exc)
        return None
    if not isinstance(account_id, str) or not ACCOUNT_ID_RE.match(account_id):
        log.warning("wrangler account pin missing or malformed in %s (account_id=%r) — "
                    "wrangler will pick the account itself", target, account_id)
        return None
    return account_id


def wrangler_env(base: Mapping[str, str] | None = None) -> dict[str, str]:
    """A COPY of `base` (default: os.environ) with CLOUDFLARE_ACCOUNT_ID set to the pin.

    Pass it as `env=` to every unattended wrangler subprocess (`npx wrangler …` and
    `npm run deploy`, whose child wrangler inherits it). The caller's environment is never
    mutated.
    """
    env = dict(os.environ if base is None else base)
    account_id = pinned_account_id()
    if account_id is not None:
        env[ACCOUNT_ENV_VAR] = account_id
    return env
