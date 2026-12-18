"""The five send gates stay OFF unless a person turns one on.

Operator decision 2026-12-17: ITS sends nothing automatically, so every
``*.polling_enabled`` send gate is kept ``false``. Three surfaces pushed the other way, and
this file pins each one:

1. A SEEDER that writes a send gate ``true``. ``seed_daemon_gate_config.py`` seeded the
   progress send gate ``true`` (and turned a blanked row back to ``true``), so a tenant
   rebuild silently re-armed automatic progress sending. Every send-gate seed in every
   script must be ``false``.
2. A CUTOVER CHECK that demands ``true``. VC-03 required the safety + progress send gates to
   read ``true``, so ``verify_cutover`` — and watchdog Check Y, which runs VC-03 daily —
   reported the decision as a fault. Every send gate is enrolled ``non_empty`` (the row must
   exist), never ``true``.
3. A WATCHDOG that calls a deliberately-off poller dead. The gated-off path wrote no Check C
   marker, so all five pollers read "stale" every hour. The gated-off path now touches the
   marker — and does nothing else.

The send-gate keys are DERIVED from the bound pollers' ``DaemonConfig``, never typed here,
so a renamed gate is covered automatically. The poller list itself is hand-written, but
``test_send_pollers_is_every_daemon_config_binding`` fails the moment a sixth module binds a
``DaemonConfig`` without being added to it. Switching a gate on is a FIXED
high-capability-class External Send Gate decision for Seth (§44).
"""
from __future__ import annotations

import ast
import dataclasses
import sys
from pathlib import Path

import pytest

from po_materials import po_send_poll, rfq_send_poll
from progress_reports import progress_send_poll
from safety_reports import send_poll_core, weekly_send_poll
from shared.approval_verification import ApprovalVerdict, VerdictReason
from subcontracts import subcontract_send_poll

REPO = Path(__file__).resolve().parents[1]
_SCRIPTS = REPO / "scripts"
if str(_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS))
import verify_cutover as vc  # noqa: E402 — sys.path-driven import (scripts/ is not a package)

SEND_POLLERS = (
    weekly_send_poll,
    progress_send_poll,
    po_send_poll,
    rfq_send_poll,
    subcontract_send_poll,
)

#: (Setting, Workstream) of every send gate, read from the pollers themselves.
SEND_GATES: frozenset[tuple[str, str]] = frozenset(
    (m.CONFIG.cfg_polling_enabled, m.CONFIG.config_workstream) for m in SEND_POLLERS
)


def test_the_send_gate_set_is_derived_and_complete():
    """Guards the derivation: five lanes, five distinct gates, every one fails SAFE."""
    assert len(SEND_GATES) == 5
    for module in SEND_POLLERS:
        assert module.CONFIG.default_polling_enabled is False, module.__name__


_PRODUCTION_PACKAGES = (
    "safety_reports", "progress_reports", "po_materials", "subcontracts", "field_ops",
    "shared", "operator_dashboard", "docs_pdf",
)


def _daemon_config_binders() -> set[str]:
    """Every production module that calls ``DaemonConfig(...)`` — i.e. binds a send poller."""
    binders: set[str] = set()
    for package in _PRODUCTION_PACKAGES:
        for path in sorted((REPO / package).rglob("*.py")):
            tree = ast.parse(path.read_text(), filename=str(path))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                fn = node.func
                name = fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", None)
                if name == "DaemonConfig":
                    binders.add(".".join(path.relative_to(REPO).with_suffix("").parts))
    return binders


def test_send_pollers_is_every_daemon_config_binding():
    """A new send lane binds a DaemonConfig. If it is not in SEND_POLLERS it gets no
    seed-false scan, no VC-03 enrolment check and no gated-off marker test — so its
    absence here must fail, not pass quietly."""
    assert _daemon_config_binders() == {m.__name__ for m in SEND_POLLERS}


def test_vc04_send_poller_map_matches_the_pollers():
    """VC-04 declares daemon -> gate rather than importing send modules; it must agree
    with each poller's own DaemonConfig, or VC-04 reads the wrong gate for a row."""
    derived = {
        m.CONFIG.daemon_name: (m.CONFIG.cfg_polling_enabled, m.CONFIG.config_workstream)
        for m in SEND_POLLERS
    }
    assert vc.SEND_POLLER_GATES == derived


# ---- 1. seeders -------------------------------------------------------------


def _str_const(node: ast.AST | None, names: dict[str, str] | None = None) -> str | None:
    """A string literal, or a bare Name bound to one at module level (the procurement
    seeders write ``"Workstream": WORKSTREAM``)."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name) and names is not None:
        return names.get(node.id)
    return None


def _module_str_constants(tree: ast.Module) -> dict[str, str]:
    out: dict[str, str] = {}
    for stmt in tree.body:
        if (
            isinstance(stmt, ast.Assign)
            and len(stmt.targets) == 1
            and isinstance(stmt.targets[0], ast.Name)
            and isinstance(stmt.value, ast.Constant)
            and isinstance(stmt.value.value, str)
        ):
            out[stmt.targets[0].id] = stmt.value.value
    return out


def _send_gate_seed_literals() -> list[tuple[str, int, str, str, ast.AST | None]]:
    """Every dict literal under scripts/ that names a send gate in its "Setting" key.

    Returns (path, line, setting, workstream, value-node). A dict that names a send-gate
    Setting with NO Workstream key is reported with workstream "" so it cannot slip past.
    """
    keys = {setting for setting, _ in SEND_GATES}
    found: list[tuple[str, int, str, str, ast.AST | None]] = []
    for path in sorted(_SCRIPTS.rglob("*.py")):
        tree = ast.parse(path.read_text(), filename=str(path))
        names = _module_str_constants(tree)
        for node in ast.walk(tree):
            if not isinstance(node, ast.Dict):
                continue
            fields = {
                _str_const(k): v for k, v in zip(node.keys, node.values, strict=True)
                if _str_const(k) is not None
            }
            setting = _str_const(fields.get("Setting"), names)
            if setting not in keys:
                continue
            workstream = _str_const(fields.get("Workstream"), names) or ""
            found.append((
                str(path.relative_to(REPO)), node.lineno, setting, workstream,
                fields.get("Value"),
            ))
    return found


#: Config-seed dicts whose Setting is computed, so the scan cannot read it. Each is
#: listed with the reason it can never be a send gate. Anything else unresolvable FAILS.
_UNRESOLVABLE_SETTING_ALLOWED: dict[tuple[str, str], str] = {
    ("scripts/migrations/seed_safety_recipients_config.py",
     "f'safety_reports.recipients.{slug}'"): "per-recipient rows; never a polling gate",
    ("scripts/migrations/standup.py", "setting"):
        "loops over BOX_ROOT_CONFIG_ROWS (Box root folder ids only)",
}


def test_every_config_seed_setting_is_resolvable():
    """The seed scan above only sees a Setting it can READ. A seeder that names a send
    gate through an attribute, an f-string or dict(Setting=...) would slip past it, so
    every unreadable Setting must be explicitly allow-listed with a reason."""
    unresolved: list[str] = []
    for path in sorted(_SCRIPTS.rglob("*.py")):
        rel = str(path.relative_to(REPO))
        tree = ast.parse(path.read_text(), filename=str(path))
        names = _module_str_constants(tree)
        for node in ast.walk(tree):
            setting_node: ast.AST | None = None
            if isinstance(node, ast.Dict):
                fields = {
                    _str_const(k): v for k, v in zip(node.keys, node.values, strict=True)
                    if _str_const(k) is not None
                }
                if "Setting" in fields:
                    setting_node = fields["Setting"]
            elif isinstance(node, ast.Call) and getattr(node.func, "id", None) == "dict":
                for kw in node.keywords:
                    if kw.arg == "Setting":
                        setting_node = kw.value
            if setting_node is None or _str_const(setting_node, names) is not None:
                continue
            expr = ast.unparse(setting_node)
            if (rel, expr) not in _UNRESOLVABLE_SETTING_ALLOWED:
                unresolved.append(f"{rel}:{node.lineno} Setting={expr}")
    assert not unresolved, (
        "config seed with a Setting the send-gate scan cannot read — use a literal, or "
        "allow-list it with the reason it is never a send gate:\n" + "\n".join(unresolved)
    )


def test_every_send_gate_is_seeded_somewhere():
    """A send gate with no seeder has no switch to flip — the phantom-switch class
    (HOUSE_REFLEXES §5). Each must be seeded, under its own Workstream."""
    seeded = {(setting, ws) for _, _, setting, ws, _ in _send_gate_seed_literals()}
    missing = sorted(SEND_GATES - seeded)
    assert not missing, f"send gate(s) with no seeder row: {missing}"


def test_every_send_gate_seed_is_false():
    """No script may seed a send gate ON. A seeder runs during a tenant stand-up, where a
    'true' quietly re-arms automatic sending — the 2026-12-17 failure this file exists for."""
    bad = [
        f"{path}:{line} {setting} = {ast.unparse(value) if value is not None else '<no Value>'}"
        for path, line, setting, _, value in _send_gate_seed_literals()
        if _str_const(value) != "false"  # a literal 'false' only — no indirection
    ]
    assert not bad, "send gate seeded to something other than 'false':\n" + "\n".join(bad)


def test_the_progress_send_gate_seed_is_false():
    """The specific regression: this row seeded 'true' until 2026-12-18. The blank-value
    repair writes the same Value, so it now repairs a blank row to 'false'."""
    migrations = _SCRIPTS / "migrations"
    if str(migrations) not in sys.path:
        sys.path.insert(0, str(migrations))
    import seed_daemon_gate_config as seeder  # noqa: PLC0415

    row = next(
        r for r in seeder.CONFIG_ROWS
        if r["Setting"] == progress_send_poll.CFG_POLLING_ENABLED
    )
    assert row["Workstream"] == progress_send_poll.CONFIG.config_workstream
    assert row["Value"] == "false"


# ---- 2. verify_cutover VC-03 (and watchdog Check Y, which runs it) ------------


def test_no_send_gate_is_forced_true():
    """Every send gate is enrolled in VC-03 as PRESENT (`non_empty`) — a missing or blank
    gate is an invisible off-switch and still fails — and none demands 'true'."""
    enrolled = {(r.key, r.workstream): r.requirement for r in vc.CONFIG_ROWS}
    for gate in sorted(SEND_GATES):
        assert gate in enrolled, f"{gate} is not enrolled in VC-03"
        assert enrolled[gate] == "non_empty", (
            f"{gate} is enrolled {enrolled[gate]!r}; a send gate must be 'non_empty'. "
            "Demanding 'true' makes a cutover check (and Check Y, daily) report the "
            "operator's no-automatic-send decision as a fault."
        )


@pytest.mark.parametrize("value", ["false", "true"])
def test_vc03_passes_with_a_send_gate_either_way(monkeypatch, value):
    """The behaviour, not just the table: VC-03's verdict on the send gates does not depend
    on whether automatic sending is on or off. Every other row is fed a passing value."""

    def fake(key: str, *, workstream: str) -> str:
        if (key, workstream) in SEND_GATES:
            return value
        row = next(r for r in vc.CONFIG_ROWS if r.key == key and r.workstream == workstream)
        return "true" if row.requirement == "true" else "https://portal.example.com"

    monkeypatch.setattr(vc.smartsheet_client, "get_setting", fake)
    outcome = vc._check_config(vc.Options())
    assert outcome.passed, outcome.details


# ---- 3. watchdog Check C — the gated-off path ---------------------------------


@pytest.mark.parametrize("module", SEND_POLLERS, ids=lambda m: m.__name__)
def test_a_gated_off_poller_touches_its_marker_and_does_nothing_else(mocker, module):
    """Gated off: the Check C marker is written exactly once and NOTHING past the gate runs
    — no lock, no review-sheet read, no approver read, no approval check, no send.

    Every seam below is primed so that a bypassed gate WOULD send: an approved PENDING row,
    a non-empty approver set, a verified verdict and an acquired lock. That is what makes
    ``send.assert_not_called()`` a real assertion rather than an unreachable one."""
    cfg0 = module.CONFIG
    mocker.patch(
        "safety_reports.send_poll_core.smartsheet_client.get_setting", return_value="false"
    )
    mocker.patch("safety_reports.send_poll_core.error_log.log")
    get_rows = mocker.patch(
        "safety_reports.send_poll_core.smartsheet_client.get_rows",
        return_value=[{
            "_row_id": 101, cfg0.col_send_now: True, cfg0.col_approve_scheduled: False,
            cfg0.col_send_status: cfg0.status_pending,
        }],
    )
    shares = mocker.patch(
        "safety_reports.send_poll_core.smartsheet_client.list_workspace_share_emails",
        return_value=frozenset({"approver@example.com"}),
    )
    verify = mocker.patch(
        "safety_reports.send_poll_core.approval_verification.verify_approval",
        return_value=ApprovalVerdict(
            verified=True, reason=VerdictReason.AUTHORIZED, actor="approver@example.com"
        ),
    )
    lock = mocker.patch("safety_reports.send_poll_core._file_lock")
    lock.return_value.__enter__.return_value = True
    marker = mocker.Mock()
    liveness = mocker.Mock()
    row = mocker.Mock()
    stamp = mocker.Mock()
    send = mocker.Mock()
    send.return_value = mocker.Mock(status="sent")
    cfg = dataclasses.replace(module.CONFIG, send_fn=send)  # frozen: copy with a spy sender

    stats = send_poll_core.poll_once(
        cfg,
        write_liveness=liveness,
        write_row=row,
        write_watchdog_marker=marker,
        stamp_approval=stamp,
        is_scheduled_window=lambda now, spec: True,
    )

    send.assert_not_called()  # first: the External Send Gate property itself
    assert stats.skipped_disabled is True
    marker.assert_called_once_with()
    for untouched in (get_rows, shares, verify, lock, liveness, row, stamp, send):
        untouched.assert_not_called()
    assert stats.dispatched == 0 and stats.sent == 0


def test_a_gated_on_poller_still_writes_the_marker_only_after_its_cycle(mocker):
    """The enabled path is unchanged: the marker is written by the cycle body, not by the
    gate check, so a cycle that crashes before finishing still goes stale."""
    mocker.patch(
        "safety_reports.send_poll_core.smartsheet_client.get_setting", return_value="true"
    )
    mocker.patch("safety_reports.send_poll_core.error_log.log")
    inside = mocker.patch(
        "safety_reports.send_poll_core.poll_inside_lock",
        side_effect=RuntimeError("cycle body crashed"),
    )
    mocker.patch("safety_reports.send_poll_core._file_lock").return_value.__enter__.return_value = True
    marker = mocker.Mock()

    with pytest.raises(RuntimeError):
        send_poll_core.poll_once(
            weekly_send_poll.CONFIG,
            write_liveness=mocker.Mock(),
            write_row=mocker.Mock(),
            write_watchdog_marker=marker,
            stamp_approval=mocker.Mock(),
            is_scheduled_window=lambda now, spec: True,
        )
    inside.assert_called_once()
    marker.assert_not_called()
