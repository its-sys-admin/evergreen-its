"""Guards on the Cloudflare account pin that unattended wrangler depends on.

Every privileged Mac daemon that touches Cloudflare shells out to wrangler with no TTY. When
the logged-in OAuth identity can see more than one Cloudflare account, non-interactive
wrangler refuses to pick one and exits 1 — that halted every form publish 2026-11-24 → 11-30
(`publish_daemon.migration_check_failed`). The fix has two halves, both guarded here:

1. safety_portal/wrangler.jsonc pins a top-level `account_id` (config-aware commands —
   `deploy`, `secret put` — read it directly);
2. `shared.wrangler_env.wrangler_env()` exports that pin as CLOUDFLARE_ACCOUNT_ID, because
   `d1 migrations list` calls wrangler's `requireAuth({})` with an EMPTY config and so only
   sees the environment variable (wrangler 4.105.0; `apply`/`execute` do honour the pin) —
   and every wrangler call site passes `env=` from it.

The SHAPE of the pin is asserted, never its value (HOUSE_REFLEXES §5 — a customer fork sets
its own account id, exactly as it sets its own database_id).
"""

from __future__ import annotations

import ast
import json
import logging
from pathlib import Path

import pytest

from shared import wrangler_env as we

REPO_ROOT = Path(__file__).resolve().parent.parent


# ── the parser must not be the thing that passes vacuously ─────────────────────────────


def test_strip_jsonc_keeps_slashes_inside_strings() -> None:
    raw = '{\n  // c\n  "u": "https://x/y", /* b */ "a": [1,],\n  "q": "say \\"//hi\\"",\n}'
    assert json.loads(we.strip_jsonc(raw)) == {"u": "https://x/y", "a": [1], "q": 'say "//hi"'}


# ── half 1: the pin in wrangler.jsonc ──────────────────────────────────────────────────


def test_wrangler_config_parses() -> None:
    assert we.load_wrangler_config().get("name") == "its-safety-portal"


def test_account_id_is_pinned_at_top_level() -> None:
    account_id = we.load_wrangler_config().get("account_id")
    assert isinstance(account_id, str) and we.ACCOUNT_ID_RE.match(account_id), (
        "safety_portal/wrangler.jsonc must pin a top-level `account_id` (32 lowercase hex). "
        "Without it, unattended wrangler on a host whose login can see more than one "
        "Cloudflare account exits 1 ('More than one account available but unable to select "
        "one in non-interactive mode') and every publish / config deploy fails closed."
    )


def test_no_environment_block_drops_the_account_pin() -> None:
    # A named env block that sets its own valid account_id is fine; an empty/invalid one
    # would silently re-open the ambiguity for that environment.
    for name, block in (we.load_wrangler_config().get("env") or {}).items():
        if isinstance(block, dict) and "account_id" in block:
            assert we.ACCOUNT_ID_RE.match(str(block["account_id"])), (
                f"wrangler env {name!r} overrides account_id with an invalid value"
            )


# ── half 2: the environment every unattended wrangler call receives ────────────────────


def test_wrangler_env_exports_the_pin() -> None:
    env = we.wrangler_env({"PATH": "/x"})
    assert env["CLOUDFLARE_ACCOUNT_ID"] == we.load_wrangler_config()["account_id"]
    assert env["PATH"] == "/x"


def test_wrangler_env_overrides_an_inherited_account_and_never_mutates_the_base() -> None:
    base = {"CLOUDFLARE_ACCOUNT_ID": "f" * 32}
    env = we.wrangler_env(base)
    assert env["CLOUDFLARE_ACCOUNT_ID"] == we.load_wrangler_config()["account_id"]
    assert base == {"CLOUDFLARE_ACCOUNT_ID": "f" * 32}


def test_wrangler_env_defaults_to_os_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ITS_WRANGLER_ENV_PROBE", "1")
    assert we.wrangler_env()["ITS_WRANGLER_ENV_PROBE"] == "1"


@pytest.mark.parametrize(
    "content",
    [
        '{"name": "x"}',  # pin missing
        '{"name": "x", "account_id": "NOT-HEX"}',  # pin malformed
        "{ this is not json",  # unparseable
    ],
)
def test_unreadable_pin_fails_open_with_a_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture,
    content: str,
) -> None:
    cfg = tmp_path / "wrangler.jsonc"
    cfg.write_text(content, encoding="utf-8")
    monkeypatch.setattr(we, "WRANGLER_CONFIG_PATH", cfg)
    with caplog.at_level(logging.WARNING, logger=we.__name__):
        env = we.wrangler_env({"CLOUDFLARE_ACCOUNT_ID": "a" * 32, "PATH": "/x"})
    # Inherited environment passes through unchanged; the failure is logged, never raised.
    assert env == {"CLOUDFLARE_ACCOUNT_ID": "a" * 32, "PATH": "/x"}
    assert "wrangler account pin" in caplog.text


def test_missing_config_file_fails_open(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(we, "WRANGLER_CONFIG_PATH", tmp_path / "absent.jsonc")
    assert we.wrangler_env({"PATH": "/x"}) == {"PATH": "/x"}


# ── fan-out: every unattended wrangler call site must pass env=wrangler_env() ──────────

# Every production module that shells out to wrangler (directly, or via `npm run deploy`,
# whose child wrangler inherits the environment). A NEW call site must be added here.
WRANGLER_CALL_SITES = [
    "safety_reports/publish_daemon.py",
    "po_materials/config_actuator.py",
    "operator_dashboard/act/secret_rotate.py",
    "scripts/verify_cutover.py",
]


def _is_wrangler_argv(node: ast.expr) -> bool:
    if not isinstance(node, ast.List) or not node.elts:
        return False
    words = [e.value for e in node.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)]
    return "wrangler" in words or words[:3] == ["npm", "run", "deploy"]


def _wrangler_subprocess_calls(path: Path) -> list[ast.Call]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    calls = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in {"run", "Popen", "check_output", "check_call"}
            and node.args
            and _is_wrangler_argv(node.args[0])
        ):
            calls.append(node)
    return calls


def _passes_wrangler_env(call: ast.Call) -> bool:
    for kw in call.keywords:
        if kw.arg == "env" and isinstance(kw.value, ast.Call):
            func = kw.value.func
            name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
            if name == "wrangler_env":
                return True
    return False


@pytest.mark.parametrize("rel", WRANGLER_CALL_SITES)
def test_every_wrangler_subprocess_passes_the_pinned_env(rel: str) -> None:
    path = REPO_ROOT / rel
    calls = _wrangler_subprocess_calls(path)
    assert calls, f"{rel}: expected at least one wrangler subprocess call (list stale?)"
    bad = [c.lineno for c in calls if not _passes_wrangler_env(c)]
    assert not bad, (
        f"{rel}: wrangler subprocess call(s) at line(s) {bad} lack env=wrangler_env(). "
        "`d1 migrations list` ignores wrangler.jsonc's account_id, so without the env var "
        "a multi-account login fails every unattended migration check."
    )


def test_no_unlisted_production_module_shells_out_to_wrangler() -> None:
    # Discovery half of the fan-out guard: a new wrangler call site in the production
    # packages must be enrolled in WRANGLER_CALL_SITES (and so get the env check). LIMIT: it
    # recognises only a subprocess.<run|Popen|check_*> call whose argv is an inline LIST
    # literal — an argv built in a variable, a shell string, or os.system is not detected.
    # Keep wrangler calls in the inline-list shape so this guard can see them.
    roots = [
        "shared", "safety_reports", "po_materials", "progress_reports", "field_ops",
        "subcontracts", "operator_dashboard", "docs_pdf", "scripts",
    ]
    found = set()
    for root in roots:
        for path in (REPO_ROOT / root).rglob("*.py"):
            if _wrangler_subprocess_calls(path):
                found.add(path.relative_to(REPO_ROOT).as_posix())
    unlisted = sorted(found - set(WRANGLER_CALL_SITES))
    assert not unlisted, f"unenrolled wrangler subprocess call sites: {unlisted}"
