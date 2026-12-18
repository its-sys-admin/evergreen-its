"""The five manual send commands (`python -m <lane>_send <row_id>`) enforce the poller's gate.

With every send gate OFF (operator decision 2026-12-17: nothing sends automatically) the
manual command is the ONLY way ITS sends anything. Before 2026-12-18 it called the lane's
`send_one_row` directly — no approval check (an un-ticked row sent), no F22, no refusal of
a SENDING row (one that may already have reached the recipient), no lane lock. These tests
pin `send_poll_core.manual_send` and prove each lane's CLI goes through it with the lane's
OWN poller config.
"""
from __future__ import annotations

import dataclasses
import fcntl
import json
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from po_materials import po_review, po_send, po_send_poll, rfq_review, rfq_send, rfq_send_poll
from progress_reports import progress_send, progress_send_poll, wpr_review
from safety_reports import send_poll_core, weekly_send, weekly_send_poll, wsr_review
from safety_reports.send_poll_core import DaemonConfig
from safety_reports.weekly_send import SendResult
from shared.approval_verification import ApprovalVerdict, VerdictReason
from shared.error_log import Severity
from subcontracts import subcontract_review, subcontract_send, subcontract_send_poll

ROW = 4242

# (send module, its poller module, its review module) — every lane.
LANES = [
    (weekly_send, weekly_send_poll, wsr_review),
    (progress_send, progress_send_poll, wpr_review),
    (po_send, po_send_poll, po_review),
    (rfq_send, rfq_send_poll, rfq_review),
    (subcontract_send, subcontract_send_poll, subcontract_review),
]
LANE_IDS = [lane[0].__name__ for lane in LANES]


def _cfg(tmp_path: Path, sent: list[int], **overrides: Any) -> DaemonConfig:
    base: dict[str, Any] = dict(
        script_name="test.manual_send",
        config_workstream="test_ws",
        daemon_name="test.manual_send",
        lock_path=tmp_path / "lane.lock",
        watchdog_marker_dir=tmp_path / "wd",
        watchdog_job_slug="test_slug",
        cfg_polling_enabled="test.polling_enabled",
        default_polling_enabled=False,
        cfg_scheduled_send_local="test.scheduled_send_local",
        default_scheduled_send_local="MON 07:00",
        send_tz="America/Los_Angeles",
        poll_sheet_id=9999,
        f22_workspace_id=8888,
        col_send_now="Send Now",
        col_approve_scheduled="Approve for Scheduled Send",
        col_send_status="Send Status",
        col_notes="Notes",
        col_approved_by="Approved By",
        col_approved_at="Approved At",
        dispatch_statuses=frozenset({"PENDING", "FAILED"}),
        status_pending="PENDING",
        status_failed="FAILED",
        max_send_retries=3,
        parse_retry_count=lambda n: 0,
        to_datetime=lambda d: "2026-12-18T00:00:00",
        wake_reasons=frozenset({VerdictReason.UNAUTHORIZED_ACTOR, VerdictReason.EMPTY_ALLOWLIST}),
        send_fn=_recording_sender(sent),
    )
    base.update(overrides)
    return DaemonConfig(**base)


def _recording_sender(sent: list[int]):
    def send(row_id: int) -> SendResult:
        sent.append(row_id)
        return SendResult(status="sent", row_id=row_id)

    return send


def _row(status: str | None = "PENDING", send_now: bool = False, scheduled: bool = False) -> dict:
    return {
        "_row_id": ROW,
        "Send Status": status,
        "Send Now": send_now,
        "Approve for Scheduled Send": scheduled,
    }


@pytest.fixture
def seams(mocker):
    """Every external surface manual_send touches, mocked. verify_approval verifies by default."""
    return {
        "get_row": mocker.patch(
            "safety_reports.send_poll_core.smartsheet_client.get_row", return_value=_row()
        ),
        "shares": mocker.patch(
            "safety_reports.send_poll_core.smartsheet_client.list_workspace_share_emails",
            return_value=frozenset({"approver@example.com"}),
        ),
        "verify": mocker.patch(
            "safety_reports.send_poll_core.approval_verification.verify_approval",
            return_value=ApprovalVerdict(
                verified=True, reason=VerdictReason.AUTHORIZED, actor="approver@example.com",
                modified_at="2026-12-18T00:00:00Z",
            ),
        ),
        "update_rows": mocker.patch(
            "safety_reports.send_poll_core.smartsheet_client.update_rows"
        ),
        "log": mocker.patch("safety_reports.send_poll_core.error_log.log"),
    }


def _codes(log_mock) -> list[tuple[Any, str]]:
    return [(c.args[0], c.kwargs.get("error_code", "")) for c in log_mock.call_args_list]


# ---- refusals: nothing is sent and nothing is written to the row --------------


@pytest.mark.parametrize("status", ["SENDING", "sending", " SENDING "])
def test_a_sending_row_is_refused(tmp_path, seams, status):
    """The one state that may already have reached the recipient is never re-sent by default
    — even when an approval box is ticked and would verify."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(status, send_now=True)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "refused_sending" and out.refused
    assert "Sent Items" in out.detail and "--allow-sending-row" in out.detail
    assert sent == []
    seams["verify"].assert_not_called()
    seams["update_rows"].assert_not_called()


@pytest.mark.parametrize(
    "status",
    ["SENT", "HELD", "Sent", "sent", "SENT ", " SENT", "Held", "held", "PENDING ", "pending",
     "held_oversized_packet", "garbage"],
)
@pytest.mark.parametrize("flags", [{}, {"allow_sending_row": True}, {"allow_unapproved": True}],
                         ids=["no-flag", "allow-sending-row", "allow-unapproved"])
def test_a_status_the_poller_would_not_dispatch_is_refused(tmp_path, seams, status, flags):
    """The poller sends only an EXACT PENDING / FAILED. The engine's SENT/HELD skip is also an
    exact match, so a hand-typed 'Sent' or 'SENT ' would get past it and re-send a row that has
    already gone. The manual path refuses every such status, and no override unlocks one."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(status, send_now=True)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, **flags)
    assert out.status == "refused_status" and out.refused
    assert repr(status) in out.detail and "dropdown" in out.detail
    assert sent == []
    seams["verify"].assert_not_called()
    seams["update_rows"].assert_not_called()
    assert not [c for c in _codes(seams["log"]) if c[0] == Severity.WARN]


@pytest.mark.parametrize("status", ["PENDING", "FAILED", None, ""])
def test_a_dispatchable_status_passes_the_status_check(tmp_path, seams, status):
    """Blank reads as PENDING, exactly as the poller reads it."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(status, send_now=True)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "sent" and sent == [ROW]


def test_an_unapproved_row_is_refused(tmp_path, seams):
    """The 2026-12-17 audit's repro: an un-ticked PENDING row used to send."""
    sent: list[int] = []
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "refused_not_approved"
    assert sent == []
    seams["verify"].assert_not_called()
    seams["update_rows"].assert_not_called()


@pytest.mark.parametrize(
    "reason, severity",
    [
        (VerdictReason.UNAUTHORIZED_ACTOR, Severity.CRITICAL),
        (VerdictReason.NOT_CURRENTLY_APPROVED, Severity.WARN),
        (VerdictReason.HISTORY_READ_FAILED, Severity.ERROR),
    ],
)
def test_a_tick_that_does_not_verify_is_refused_and_recorded(tmp_path, seams, reason, severity):
    """F22 runs exactly as in the poller: an unverified tick refuses, and the poller's
    _handle_unverified records it — so an unauthorized tick still pages."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(send_now=True)
    seams["verify"].return_value = ApprovalVerdict(
        verified=False, reason=reason, actor="intruder@example.com"
    )
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "refused_unverified"
    assert reason.value in out.detail
    assert sent == []
    seams["update_rows"].assert_not_called()  # no approval stamp
    assert (severity, "approval_unverified") in _codes(seams["log"])


def test_the_lane_lock_held_refuses_before_reading_the_row(tmp_path, seams, mocker):
    """A poll cycle (or a second manual send) on the same lane holds the lock → refuse."""
    sent: list[int] = []

    @contextmanager
    def held(_path: Path) -> Iterator[bool]:
        yield False

    mocker.patch("safety_reports.send_poll_core._file_lock", held)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "refused_locked"
    assert sent == []
    seams["get_row"].assert_not_called()


def test_a_missing_row_is_refused(tmp_path, seams):
    sent: list[int] = []
    seams["get_row"].side_effect = send_poll_core.smartsheet_client.SmartsheetNotFoundError("x")
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "refused_row_not_found"
    assert sent == []


def test_a_placeholder_sheet_is_refused(tmp_path, seams):
    sent: list[int] = []
    cfg = _cfg(tmp_path, sent, poll_sheet_id=0, allow_placeholder_sheet=True)
    out = send_poll_core.manual_send(cfg, ROW)
    assert out.status == "refused_not_configured"
    seams["get_row"].assert_not_called()
    assert sent == []


def test_an_approver_read_failure_propagates_and_sends_nothing(tmp_path, seams):
    """Fail-CLOSED, like the poller: a broken F22 read is loud, never a send."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(send_now=True)
    seams["shares"].side_effect = send_poll_core.smartsheet_client.SmartsheetError("503")
    with pytest.raises(send_poll_core.smartsheet_client.SmartsheetError):
        send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert sent == []


def test_a_row_read_failure_propagates_and_sends_nothing(tmp_path, seams):
    sent: list[int] = []
    seams["get_row"].side_effect = send_poll_core.smartsheet_client.SmartsheetError("503")
    with pytest.raises(send_poll_core.smartsheet_client.SmartsheetError):
        send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert sent == []


# ---- sends: an approved row goes, stamped ------------------------------------


@pytest.mark.parametrize(
    "send_now, scheduled, column",
    [
        (True, False, "Send Now"),
        (False, True, "Approve for Scheduled Send"),
        (True, True, "Send Now"),
    ],
)
@pytest.mark.parametrize("status", ["PENDING", "FAILED", None])
def test_an_approved_row_is_verified_stamped_and_sent(
    tmp_path, seams, send_now, scheduled, column, status
):
    """Either box counts (no scheduled window: the person is choosing to send now). F22
    runs on the ticked column, the verified approver is stamped, then the lane sends."""
    sent: list[int] = []
    seams["get_row"].return_value = _row(status, send_now=send_now, scheduled=scheduled)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert out.status == "sent" and not out.refused
    assert sent == [ROW]
    assert seams["verify"].call_args.args == (9999, ROW, column)
    assert seams["verify"].call_args.kwargs["authorized_actors"] == frozenset({"approver@example.com"})
    stamp = seams["update_rows"].call_args.args[1][0]
    assert stamp["Approved By"] == "approver@example.com"
    assert (Severity.INFO, "manual_send.dispatched") in _codes(seams["log"])


def test_the_senders_own_outcome_passes_through(tmp_path, seams):
    """The lane sender keeps its own guards (SENT / HELD / workstream); its status is
    reported unchanged."""
    seams["get_row"].return_value = _row(send_now=True)
    cfg = _cfg(
        tmp_path, [],
        send_fn=lambda rid: SendResult(status="held_no_recipient", row_id=rid, error="no TO"),
    )
    out = send_poll_core.manual_send(cfg, ROW)
    assert out.status == "held_no_recipient" and not out.refused
    assert out.as_dict()["error"] == "no TO"


def test_the_gate_is_not_read(tmp_path, seams, mocker):
    """`polling_enabled` governs AUTOMATIC sending. The manual path must not read it —
    turning automatic sending off must not also remove the human path."""
    gate = mocker.patch("safety_reports.send_poll_core._polling_enabled")
    sent: list[int] = []
    seams["get_row"].return_value = _row(send_now=True)
    send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    gate.assert_not_called()
    assert sent == [ROW]


# ---- overrides: explicit, separate, and on the record -------------------------


def test_allow_unapproved_sends_skips_f22_and_records_a_warn(tmp_path, seams):
    sent: list[int] = []
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, allow_unapproved=True)
    assert out.status == "sent" and sent == [ROW]
    seams["verify"].assert_not_called()
    seams["shares"].assert_not_called()
    assert (Severity.WARN, "manual_send.approval_overridden") in _codes(seams["log"])


def test_allow_unapproved_does_not_unlock_a_sending_row(tmp_path, seams):
    """Neither flag implies the other."""
    sent: list[int] = []
    seams["get_row"].return_value = _row("SENDING")
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, allow_unapproved=True)
    assert out.status == "refused_sending" and sent == []


def test_allow_sending_row_does_not_waive_approval(tmp_path, seams):
    sent: list[int] = []
    seams["get_row"].return_value = _row("SENDING")
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, allow_sending_row=True)
    assert out.status == "refused_not_approved" and sent == []


@pytest.mark.parametrize(
    "row, flags, verified, expected",
    [
        (_row("SENDING"), {"allow_sending_row": True}, True, "refused_not_approved"),
        (_row("SENDING", send_now=True), {"allow_sending_row": True}, False, "refused_unverified"),
        (_row("SENT"), {"allow_unapproved": True}, True, "refused_status"),
        (_row("SENDING"), {"allow_unapproved": True}, True, "refused_sending"),
    ],
    ids=["sending-override-but-unapproved", "sending-override-but-unverified",
         "approval-override-but-sent", "approval-override-but-sending"],
)
def test_a_refused_command_leaves_no_override_record(tmp_path, seams, row, flags, verified,
                                                     expected):
    """An override WARN is the audit record that a SENDING or unapproved row was sent by hand.
    It must never exist for a command that was refused and sent nothing."""
    sent: list[int] = []
    seams["get_row"].return_value = row
    seams["verify"].return_value = ApprovalVerdict(
        verified=verified,
        reason=VerdictReason.AUTHORIZED if verified else VerdictReason.UNAUTHORIZED_ACTOR,
        actor="approver@example.com",
    )
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, **flags)
    assert out.status == expected and sent == []
    codes = [code for _, code in _codes(seams["log"])]
    assert not [c for c in codes if c.startswith("manual_send.") and "overrid" in c], codes
    assert "manual_send.override_result" not in codes


def test_an_override_is_recorded_before_the_send_and_its_result_after(tmp_path, seams):
    """Order matters: the WARN goes on the record BEFORE the send (so a crash mid-send still
    leaves it), and the sender's actual result follows."""
    events: list[str] = []
    seams["log"].side_effect = lambda sev, script, msg, **kw: events.append(kw["error_code"])

    def send(row_id: int) -> SendResult:
        events.append("SEND")
        return SendResult(status="sent", row_id=row_id)

    seams["get_row"].return_value = _row("SENDING")
    cfg = _cfg(tmp_path, [], send_fn=send)
    out = send_poll_core.manual_send(cfg, ROW, allow_sending_row=True, allow_unapproved=True)
    assert out.status == "sent"
    assert events == [
        "manual_send.sending_overridden",
        "manual_send.approval_overridden",
        "manual_send.dispatched",
        "SEND",
        "manual_send.override_result",
    ]


def test_a_send_without_overrides_writes_no_warn(tmp_path, seams):
    sent: list[int] = []
    seams["get_row"].return_value = _row(send_now=True)
    send_poll_core.manual_send(_cfg(tmp_path, sent), ROW)
    assert not [c for c in _codes(seams["log"]) if c[0] == Severity.WARN]


# ---- the lane lock, with a REAL flock -----------------------------------------


def test_a_real_lock_held_on_the_lane_path_refuses(tmp_path, seams):
    """No mock: another process holding flock on the lane's lock file blocks the send."""
    sent: list[int] = []
    cfg = _cfg(tmp_path, sent)
    cfg.lock_path.parent.mkdir(parents=True, exist_ok=True)
    with cfg.lock_path.open("w") as other:
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        seams["get_row"].return_value = _row(send_now=True)
        out = send_poll_core.manual_send(cfg, ROW)
        fcntl.flock(other, fcntl.LOCK_UN)
    assert out.status == "refused_locked" and sent == []
    seams["get_row"].assert_not_called()


def test_the_lane_lock_is_held_while_the_sender_runs(tmp_path, seams):
    """The lock must cover the send itself, not just the checks — otherwise a poll cycle could
    start between the approval check and the send."""
    held: list[bool] = []

    def send(row_id: int) -> SendResult:
        with cfg.lock_path.open("w") as probe:
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held.append(False)
                fcntl.flock(probe, fcntl.LOCK_UN)
            except BlockingIOError:
                held.append(True)
        return SendResult(status="sent", row_id=row_id)

    cfg = _cfg(tmp_path, [], send_fn=send)
    seams["get_row"].return_value = _row(send_now=True)
    assert send_poll_core.manual_send(cfg, ROW).status == "sent"
    assert held == [True]


def test_allow_sending_row_with_approval_sends_and_records_a_warn(tmp_path, seams):
    sent: list[int] = []
    seams["get_row"].return_value = _row("SENDING", send_now=True)
    out = send_poll_core.manual_send(_cfg(tmp_path, sent), ROW, allow_sending_row=True)
    assert out.status == "sent" and sent == [ROW]
    assert (Severity.WARN, "manual_send.sending_overridden") in _codes(seams["log"])


# ---- every lane's command goes through the guard with its OWN poller config ----


def test_every_lane_marks_sending_the_same_way():
    """manual_send keys the SENDING refusal on the literal 'SENDING'; every review module
    must use it (they all re-export wsr_review's constant today)."""
    for _, _, review in LANES:
        assert review.STATUS_SENDING == "SENDING", review.__name__


@pytest.fixture
def no_real_lock(mocker):
    """The real lane configs lock under ~/its/state, which unit tests must not touch. Records
    which path each lane asked to lock, so the lane-path test below can check it."""
    paths: list[Path] = []

    @contextmanager
    def free(path: Path) -> Iterator[bool]:
        paths.append(path)
        yield True

    mocker.patch("safety_reports.send_poll_core._file_lock", free)
    return paths


@pytest.mark.parametrize("lane", LANES, ids=LANE_IDS)
def test_each_lane_main_routes_through_manual_send_with_its_poller_config(mocker, lane):
    send_mod, poll_mod, _ = lane
    mocker.patch.object(send_mod, "resolve_and_log")
    spy = mocker.patch(
        "safety_reports.send_poll_core.manual_send",
        return_value=send_poll_core.ManualSendOutcome(ROW, "refused_not_approved", "x"),
    )
    out = send_mod.main(ROW, allow_unapproved=True, allow_sending_row=True)
    assert spy.call_args.args == (poll_mod.CONFIG, ROW)
    assert spy.call_args.kwargs == {"allow_unapproved": True, "allow_sending_row": True}
    assert out == {"row_id": ROW, "status": "refused_not_approved", "detail": "x"}


@pytest.mark.parametrize("lane", LANES, ids=LANE_IDS)
def test_each_lane_refuses_an_unapproved_row_end_to_end(mocker, seams, no_real_lock, lane):
    """The audit repro, per lane, through the real CLI entry: an un-ticked PENDING row on the
    lane's own review sheet is refused and the lane's sender is never reached."""
    send_mod, poll_mod, _ = lane
    mocker.patch.object(send_mod, "resolve_and_log")
    engine = mocker.patch.object(weekly_send, "send_one_row")
    code = send_mod._cli([str(ROW)])
    assert code == 2
    engine.assert_not_called()
    assert seams["get_row"].call_args.args == (poll_mod.CONFIG.poll_sheet_id, ROW)


@pytest.mark.parametrize("lane", LANES, ids=LANE_IDS)
def test_each_lane_refuses_a_sending_row_end_to_end(mocker, seams, no_real_lock, lane):
    send_mod, _, _ = lane
    mocker.patch.object(send_mod, "resolve_and_log")
    engine = mocker.patch.object(weekly_send, "send_one_row")
    seams["get_row"].return_value = _row("SENDING", send_now=True)
    assert send_mod._cli([str(ROW)]) == 2
    engine.assert_not_called()


@pytest.mark.parametrize("lane", LANES, ids=LANE_IDS)
def test_each_lane_sends_a_verified_row_end_to_end(mocker, seams, no_real_lock, lane):
    """The positive path reaches the lane's real binding to the shared engine."""
    send_mod, poll_mod, _ = lane
    mocker.patch.object(send_mod, "resolve_and_log")
    engine = mocker.patch.object(
        weekly_send, "send_one_row", return_value=SendResult(status="sent", row_id=ROW)
    )
    seams["get_row"].return_value = _row(send_now=True)
    seams["get_row"].return_value[poll_mod.CONFIG.col_send_now] = True
    assert send_mod._cli([str(ROW)]) == 0
    engine.assert_called_once()
    assert engine.call_args.args[0] == ROW
    assert seams["verify"].call_args.args[2] == poll_mod.CONFIG.col_send_now
    # the lane's OWN lock, so a hand send and that lane's poll cycle exclude each other
    assert no_real_lock == [poll_mod.CONFIG.lock_path]


# ---- the CLI front end ----------------------------------------------------------


@pytest.mark.parametrize(
    "out, code",
    [
        ({"row_id": ROW, "status": "sent"}, 0),
        ({"row_id": ROW, "status": "refused_sending", "detail": "d"}, 2),
        ({"row_id": ROW, "status": "held_no_recipient"}, 1),
        ({"row_id": ROW, "status": "skipped_already_sent"}, 1),
        (None, 3),
    ],
)
def test_cli_exit_codes_and_output(capsys, out, code):
    seen: dict[str, Any] = {}

    def main(**kwargs: Any) -> dict[str, Any] | None:
        seen.update(kwargs)
        return out

    rc = send_poll_core.manual_send_cli(
        [str(ROW), "--allow-sending-row"], prog="x", sheet_name="X", main=main
    )
    assert rc == code
    assert seen == {"row_id_override": ROW, "allow_unapproved": False, "allow_sending_row": True}
    printed = json.loads(capsys.readouterr().out.strip())
    assert printed["row_id"] == ROW


def test_outcome_dict_shape():
    plain = send_poll_core.ManualSendOutcome(ROW, "refused_locked", "busy")
    assert plain.as_dict() == {"row_id": ROW, "status": "refused_locked", "detail": "busy"}
    full = send_poll_core.ManualSendOutcome(
        ROW, "sent", result=SendResult(status="sent", row_id=ROW, project_name="P", retry_count=1)
    )
    assert full.as_dict() == {
        "row_id": ROW, "status": "sent", "project_name": "P", "error": None, "retry_count": 1,
    }
    assert dataclasses.is_dataclass(full)
