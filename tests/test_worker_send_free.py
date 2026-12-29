"""Send-free invariant for the Safety Portal Cloudflare Worker (Invariant 1, P6 DoD).

The Worker is the send-free TypeScript boundary: it queues submissions in D1 and serves reads,
but performs ZERO external transmission — no email, no outbound HTTP. The one legitimate `fetch(`
is `c.env.ASSETS.fetch(...)`, the STATIC-ASSET binding that serves the built SPA (a local
binding call, not network egress).

Agent access (ADR-0007) adds four more that are not network calls either: the OAuth and MCP
libraries expose their request handlers as `.fetch(request)`, and the Worker hands them a request it
has already received. Each is allowed by file AND by the exact object it is called on, so a new
`.fetch(` in those files still fails. That nothing goes out at runtime is proved separately, in
`safety_portal/test/agent-access.test.ts`, by making the real `fetch` throw.

This test greps every `safety_portal/worker/**/*.ts` for a `fetch(` call and FAILS on any hit
that is not `ASSETS.fetch(`. It codifies the invariant that P6's read-only rollup route upholds:
an outbound `fetch(` (or a `.fetch(` on any other binding) added to the Worker — the classic way
a "read-only" route quietly becomes an exfiltration/send path — fails at CI time, before it ships.

Run with: pytest -q tests/test_worker_send_free.py
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKER_DIR = REPO_ROOT / "safety_portal" / "worker"

# `fetch(` as a call, NOT preceded by an identifier char (so `refetch(` / `prefetch(` don't match).
_FETCH_RE = re.compile(r"(?<![A-Za-z0-9_])fetch\s*\(")
# The ONE allowed form: the static-asset binding `ASSETS.fetch(` (SPA serving; a local binding).
_ALLOWED_RE = re.compile(r"ASSETS\.fetch\s*\(")
# In-process request handlers that happen to be called `fetch`: file -> the exact call.
_IN_PROCESS_RE = {
    "agent_access.ts": re.compile(r"doorsFor\(originOf\(c\)\)\.(?:mcp|signIn)\.fetch\(c\.req\.raw,"),
    "agent_server.ts": re.compile(r"(?<![\w.])mcp\.fetch\(request,"),
}


def _violations(name: str, text: str) -> list[str]:
    out: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        # Strip the allowed forms, then flag any remaining fetch( on the line.
        residual = _ALLOWED_RE.sub("", line)
        if name in _IN_PROCESS_RE:
            residual = _IN_PROCESS_RE[name].sub("", residual)
        if _FETCH_RE.search(residual):
            out.append(f"  safety_portal/worker/{name}:{lineno}: {line.strip()}")
    return out


@pytest.mark.parametrize(
    ("name", "line"),
    [
        ("agent_access.ts", 'await fetch("https://example.com", { body });'),
        ("agent_access.ts", "doorsFor(originOf(c)).other.fetch(c.req.raw, env);"),
        ("agent_access.ts", 'doorsFor(originOf(c)).mcp.fetch("https://example.com");'),
        ("agent_server.ts", "env.mcp.fetch(request, {});"),
        ("po.ts", "return mcp.fetch(request, {});"),
        ("agent_server.ts", 'mcp.fetch(request, {}); fetch("https://example.com");'),
    ],
)
def test_the_exemption_is_only_for_the_named_calls(name: str, line: str) -> None:
    assert _violations(name, line)


def test_worker_has_no_outbound_fetch() -> None:
    assert WORKER_DIR.is_dir(), f"missing worker dir: {WORKER_DIR}"
    violations = [
        v
        for path in sorted(WORKER_DIR.rglob("*.ts"))
        for v in _violations(path.relative_to(WORKER_DIR).as_posix(), path.read_text())
    ]

    assert not violations, (
        "Send-free invariant violation (Invariant 1): the Safety Portal Worker must make NO "
        "outbound fetch — the only allowed `fetch(` calls are `c.env.ASSETS.fetch(...)` (static-asset "
        "serving) and the in-process handlers named in _IN_PROCESS_RE. Found:\n" + "\n".join(violations)
        + "\n\nRoute any Mac-side control-plane call through the audited shared/portal_client.py "
        "on the daemon; the Worker itself never transmits."
    )
