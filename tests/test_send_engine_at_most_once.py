"""At-most-once delivery for the shared send engine (all five send lanes).

The property: one approved review row reaches its recipient AT MOST ONCE, even when
Graph accepts the message and the response is lost on the way back.

History
-------
Found 2026-12-17 (agent-loop brief, Task 0). `safety_reports/weekly_send.send_one_row`
writes the SENDING write-ahead marker, sends, and used to mark the row FAILED on ANY
`GraphError`. FAILED is a dispatch status in every lane, so a send whose 202 was lost (a
read timeout, a connection closed mid-request) went out again next cycle: measured 2
deliveries for one lost reply and 3 (= MAX_SEND_RETRIES) when every reply was lost, on
both the inline and the upload-session transport. Production logs held one send ever and
no transport errors, so it had not happened there; the fix closes it before it can.

Fix (operator decision D5, option a): `shared/graph_client` types a failure AFTER the
connection was made as `GraphResponseLostError` (`GraphReadTimeoutError` for a read
timeout), and the engine leaves such a row in SENDING with a CRITICAL for a human to
confirm, instead of marking it FAILED. A failure BEFORE the connection existed (refused,
DNS, connect timeout) and an HTTP error status Graph actually returned keep the ordinary
FAILED-and-retry path — nothing was sent.

How the tests are built
-----------------------
tests/test_weekly_send.py patches each client call with a per-call MagicMock, so no row
state survives between two `send_one_row` calls. These fakes keep state — a review-row
store and a Graph outbox — so two or more poll cycles can be observed end to end, driving
the REAL candidate filter (`weekly_send_poll._filter_dispatch_candidates`) and the REAL
engine.

Two depths of fault injection:
  * Engine boundary — `graph_client.send_mail` / `send_mail_large_attachment` are faked
    and raise the typed error `graph_client` raises for that transport event. (The
    original reproducer raised `GraphTimeoutError` / plain `GraphError` here; after the
    fix those types mean "never connected" / "Graph answered", which cannot follow an
    acceptance, so the faults now name the lost-response types. The assertions are the
    reproducer's, unchanged.)
  * Real transport — only `requests.request` is faked, and the exceptions it raises are
    CAPTURED FROM REAL LOOPBACK SOCKETS (a refused port; a server that reads the request
    and closes; a server that reads and goes silent). The real `graph_client._request`
    classifies them, so these tests fail if the classifier, or the shape requests/urllib3
    give those failures, ever changes.
"""
from __future__ import annotations

import socket
import threading
from types import SimpleNamespace

import pytest
import requests

from safety_reports import weekly_send, weekly_send_poll, wsr_review
from shared import graph_client
from shared.graph_client import (
    GraphError,
    GraphReadTimeoutError,
    GraphResponseLostError,
    GraphTimeoutError,
)
from shared.redact import redact
from shared.smartsheet_client import SmartsheetError

ROW_ID = 50


class RowStore:
    """In-memory WSR_human_review row with get_row / update_rows semantics."""

    def __init__(self) -> None:
        self.row = {
            "_row_id": ROW_ID,
            wsr_review.COL_JOB_PROJECT: "Bradley 1",
            wsr_review.COL_JOB_ID: "JOB-1",
            wsr_review.COL_WEEK_OF: "2026-05-30",
            wsr_review.COL_COMPILED_PDF: "https://app.box.com/file/77",
            wsr_review.COL_EMAIL_BODY: "Packet attached.",
            wsr_review.COL_SEND_STATUS: wsr_review.STATUS_PENDING,
            wsr_review.COL_NOTES: "",
            wsr_review.COL_WORKSTREAM: "safety",
            wsr_review.COL_SEND_NOW: True,
        }
        self.history: list[str] = [wsr_review.STATUS_PENDING]
        self.fail_sent_stamp = False
        self.fail_outcome_unknown_write = False
        self.fail_every_write = False  # set mid-send to fail the outcome-unknown writes too

    def get_row(self, sheet_id, row_id, *args, **kwargs):
        assert row_id == ROW_ID
        return dict(self.row)

    def update_rows(self, sheet_id, updates, *args, **kwargs):
        for update in updates:
            assert update["_row_id"] == ROW_ID
            new_status = update.get(wsr_review.COL_SEND_STATUS)
            if self.fail_every_write:
                raise SmartsheetError("injected: Smartsheet unreachable")
            if self.fail_sent_stamp and new_status == wsr_review.STATUS_SENT:
                raise SmartsheetError("injected: SENT-stamp write failed")
            if (self.fail_outcome_unknown_write and wsr_review.COL_NOTES in update
                    and new_status == wsr_review.STATUS_SENDING):
                raise SmartsheetError("injected: outcome-unknown Notes write failed")
            for key, value in update.items():
                if key != "_row_id":
                    self.row[key] = value
            if new_status is not None:
                self.history.append(new_status)


class GraphOutbox:
    """Records every message Graph ACCEPTED, then optionally loses the response."""

    def __init__(self, faults: list[type[Exception] | None]) -> None:
        self.accepted: list[dict] = []
        self._faults = list(faults)

    def send_mail(self, **kwargs):
        self.accepted.append({"to": kwargs["to"], "subject": kwargs["subject"]})  # 202 Accepted
        fault = self._faults.pop(0) if self._faults else None
        if fault is not None:
            raise fault("injected: response lost after Graph accepted the message")


def _job() -> SimpleNamespace:
    return SimpleNamespace(
        project_name="Bradley 1", job_id="JOB-1",
        safety_reports_contact_email="pm@evergreenmirror.com",
        safety_reports_contact_name="Dana", cc_emails=("cc1@x.com",),
        is_active=True, active_status="Active",
    )


def _wire(mocker, store: RowStore, outbox: GraphOutbox):
    mocker.patch.object(weekly_send.smartsheet_client, "get_row", side_effect=store.get_row)
    mocker.patch.object(weekly_send.smartsheet_client, "update_rows", side_effect=store.update_rows)
    mocker.patch.object(weekly_send.active_jobs, "get_job", return_value=_job())
    mocker.patch.object(weekly_send.box_client, "download_file", return_value=b"%PDF-packet")
    mocker.patch.object(weekly_send.graph_client, "send_mail", side_effect=outbox.send_mail)
    mocker.patch.object(weekly_send, "_read_str_setting", return_value="safety@evergreenmirror.com")
    log = mocker.patch.object(weekly_send.error_log, "log")
    mocker.patch.object(weekly_send.recipient_health, "report_unhealthy_recipient")
    return log


def _poll_cycle(store: RowStore) -> str | None:
    """One poller pass: dispatch only if the REAL candidate filter selects the row."""
    if not weekly_send_poll._filter_dispatch_candidates([dict(store.row)]):
        return None
    return weekly_send.send_one_row(ROW_ID, weekly_send.CONFIG).status


def _codes(log, severity=None) -> list[str]:
    return [
        c.kwargs.get("error_code") for c in log.call_args_list
        if severity is None or c.args[0] == severity
    ]


# ---- the reproducer (engine boundary) -------------------------------------------------


@pytest.mark.parametrize("fault", [GraphReadTimeoutError, GraphResponseLostError])
def test_accepted_then_lost_response_is_not_resent(mocker, fault):
    """INVARIANT (at-most-once): one approved row reaches the recipient at most once."""
    store, outbox = RowStore(), GraphOutbox(faults=[fault])
    _wire(mocker, store, outbox)

    _poll_cycle(store)
    _poll_cycle(store)

    assert len(outbox.accepted) <= 1, (
        f"row {ROW_ID} was accepted by Graph {len(outbox.accepted)} times; "
        f"status history {store.history}"
    )


def test_every_response_lost_sends_at_most_once(mocker):
    """Worst case: every send is accepted and every response is lost."""
    store, outbox = RowStore(), GraphOutbox(faults=[GraphReadTimeoutError] * 10)
    _wire(mocker, store, outbox)

    for _ in range(6):
        _poll_cycle(store)

    assert len(outbox.accepted) <= 1, (
        f"row {ROW_ID} was accepted by Graph {len(outbox.accepted)} times "
        f"(MAX_SEND_RETRIES={weekly_send.MAX_SEND_RETRIES}); status history {store.history}"
    )


def test_control_stamp_failure_is_not_resent(mocker):
    """CONTROL — the edge the write-ahead marker always covered (post-send stamp fails)."""
    store, outbox = RowStore(), GraphOutbox(faults=[None])
    store.fail_sent_stamp = True
    _wire(mocker, store, outbox)

    first = _poll_cycle(store)
    second = _poll_cycle(store)

    assert first == "sent"
    assert second is None  # SENDING is not a dispatch candidate
    assert len(outbox.accepted) == 1
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING


# ---- what the engine does with an unknown outcome -------------------------------------


def test_lost_response_leaves_row_sending_with_critical_and_note(mocker):
    store, outbox = RowStore(), GraphOutbox(faults=[GraphReadTimeoutError])
    store.row[wsr_review.COL_NOTES] = "[SEND_RETRY_COUNT: 1]"  # one earlier, honest failure
    log = _wire(mocker, store, outbox)

    result = weekly_send.send_one_row(ROW_ID, weekly_send.CONFIG)

    assert result.status == "send_outcome_unknown"
    assert result.retry_count == 1  # not bumped: no retry is scheduled
    assert wsr_review.STATUS_FAILED not in store.history
    assert store.history[-1] == wsr_review.STATUS_SENDING
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING
    assert "weekly_send.send_outcome_unknown" in _codes(log, weekly_send.Severity.CRITICAL)
    assert "weekly_send.graph_error" not in _codes(log)  # never took the retry branch
    notes = store.row[wsr_review.COL_NOTES]
    assert "[SEND_OUTCOME_UNKNOWN:" in notes
    assert "[SEND_RETRY_COUNT: 1]" in notes  # unchanged — no retry was scheduled
    # The operator needs mailbox, subject AND recipient to find THIS row's message in
    # Sent Items — subjects repeat across rows (every vendor row of one RFQ shares one).
    # Assert on what the operator can READ: §54 redaction rewrites every address in the
    # CRITICAL's ITS_Errors / Resend / Sentry copies, so the addresses live in Notes.
    assert "from safety@evergreenmirror.com to pm@evergreenmirror.com" in notes
    crit = next(c for c in log.call_args_list
                if c.kwargs.get("error_code") == "weekly_send.send_outcome_unknown")
    seen_by_operator = redact(crit.args[2])
    assert "Weekly Safety Report — Bradley 1 — week of 2026-05-30" in seen_by_operator
    assert "Notes" in seen_by_operator


def test_notes_write_failure_still_leaves_row_sending(mocker):
    store, outbox = RowStore(), GraphOutbox(faults=[GraphResponseLostError])
    store.fail_outcome_unknown_write = True
    log = _wire(mocker, store, outbox)

    assert _poll_cycle(store) == "send_outcome_unknown"
    assert _poll_cycle(store) is None
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING
    assert len(outbox.accepted) == 1
    assert "weekly_send.outcome_unknown_note_failed" in _codes(log, weekly_send.Severity.WARN)
    assert "weekly_send.outcome_unknown_reassert_failed" not in _codes(log)


def _lost_while_a_person_sets_pending(store: RowStore, delivered: list[int], *,
                                      then_smartsheet_fails: bool = False):
    def send(**kwargs):
        delivered.append(1)  # Graph accepted the message...
        store.row[wsr_review.COL_SEND_STATUS] = wsr_review.STATUS_PENDING  # ...meanwhile
        store.fail_every_write = then_smartsheet_fails
        raise GraphReadTimeoutError("injected: reply lost")
    return send


def test_notes_write_failure_still_reasserts_sending(mocker):
    """The combined SENDING+Notes write fails in the same race: the status-only second
    attempt must still put the row back to SENDING."""
    store = RowStore()
    store.fail_outcome_unknown_write = True
    log = _wire(mocker, store, GraphOutbox(faults=[]))
    delivered: list[int] = []
    mocker.patch.object(weekly_send.graph_client, "send_mail",
                        side_effect=_lost_while_a_person_sets_pending(store, delivered))

    assert _poll_cycle(store) == "send_outcome_unknown"
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING
    assert _poll_cycle(store) is None
    assert delivered == [1]
    assert "weekly_send.outcome_unknown_note_failed" in _codes(log, weekly_send.Severity.WARN)


def test_outcome_unknown_tag_cannot_add_a_notes_field(mocker):
    """The procurement lanes parse `key=value; …` out of Notes. A malformed recipient
    (`_valid_addr` accepts `;` and `=`) must not be able to add a field through the tag."""
    store, outbox = RowStore(), GraphOutbox(faults=[GraphResponseLostError])
    _wire(mocker, store, outbox)
    job = _job()
    job.safety_reports_contact_email = "a;form_box_file_id=999;[x]@y.com"
    mocker.patch.object(weekly_send.active_jobs, "get_job", return_value=job)

    assert weekly_send.send_one_row(ROW_ID, weekly_send.CONFIG).status == "send_outcome_unknown"
    assert job.safety_reports_contact_email in str(outbox.accepted[0]["to"])  # it was sent

    notes = store.row[wsr_review.COL_NOTES]
    assert "[SEND_OUTCOME_UNKNOWN:" in notes and " UTC — from " in notes
    tag = notes[notes.index("[SEND_OUTCOME_UNKNOWN:"):]
    assert ";" not in tag
    assert tag.count("[") == 1 and tag.count("]") == 1


def test_reassert_failure_raises_its_own_critical(mocker):
    """Both writes fail. The row cannot be protected from here, so the operator must be
    told — by a CRITICAL with its own error code, so the push-leg dedupe on
    send_outcome_unknown cannot swallow it."""
    store = RowStore()
    log = _wire(mocker, store, GraphOutbox(faults=[]))
    delivered: list[int] = []
    mocker.patch.object(
        weekly_send.graph_client, "send_mail",
        side_effect=_lost_while_a_person_sets_pending(store, delivered, then_smartsheet_fails=True),
    )

    result = weekly_send.send_one_row(ROW_ID, weekly_send.CONFIG)

    assert result.status == "send_outcome_unknown"
    critical = _codes(log, weekly_send.Severity.CRITICAL)
    assert "weekly_send.send_outcome_unknown" in critical
    assert "weekly_send.outcome_unknown_reassert_failed" in critical
    assert "weekly_send.outcome_unknown_note_failed" not in _codes(log)
    assert delivered == [1]


def test_status_changed_during_a_lost_send_is_put_back_to_sending(mocker):
    """A person sets PENDING while a long send is in flight, then the reply is lost.

    An upload-session send can take minutes and Check N reports SENDING with no minimum
    age, so this is reachable. Without the re-assert the row would stay PENDING and the
    next cycle would send a message that may already have been delivered."""
    store = RowStore()
    _wire(mocker, store, GraphOutbox(faults=[]))
    delivered: list[int] = []

    def accepted_while_a_person_edits_the_row(**kwargs):
        delivered.append(1)  # Graph accepted the message...
        store.row[wsr_review.COL_SEND_STATUS] = wsr_review.STATUS_PENDING  # ...meanwhile
        raise GraphReadTimeoutError("injected: reply lost")

    mocker.patch.object(
        weekly_send.graph_client, "send_mail", side_effect=accepted_while_a_person_edits_the_row,
    )

    assert _poll_cycle(store) == "send_outcome_unknown"
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING
    assert _poll_cycle(store) is None
    assert delivered == [1]


def test_graph_answered_with_error_is_still_retried(mocker):
    """Unchanged path: an HTTP error status means Graph answered and sent nothing."""
    store = RowStore()
    log = _wire(mocker, store, GraphOutbox(faults=[]))
    calls: list[int] = []

    def answered_503_then_ok(**kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise GraphError("HTTP 503: Service Unavailable")

    mocker.patch.object(weekly_send.graph_client, "send_mail", side_effect=answered_503_then_ok)

    assert _poll_cycle(store) == "send_failed"
    assert _poll_cycle(store) == "sent"
    assert store.history[-3:] == [
        wsr_review.STATUS_FAILED, wsr_review.STATUS_SENDING, wsr_review.STATUS_SENT,
    ]
    assert "weekly_send.graph_error" in _codes(log)


# ---- the upload-session transport (engine boundary) -----------------------------------
# A packet over cfg.upload_session_threshold_bytes (2.5 MB) sends via the Graph upload
# session. NOTE: patching the MODULE constant weekly_send.UPLOAD_SESSION_THRESHOLD_BYTES
# (as tests/test_weekly_send.py L311 does) does NOT lower the threshold — the engine reads
# cfg.upload_session_threshold_bytes, bound into CONFIG at import. So these use a packet one
# byte over the real threshold (2,621,441 B — under one 3,276,800 B upload chunk).
UPLOAD_PACKET = b"\x00" * (weekly_send.UPLOAD_SESSION_THRESHOLD_BYTES + 1)


@pytest.mark.parametrize("fault", [GraphReadTimeoutError, GraphResponseLostError])
def test_upload_session_accepted_then_lost_response_is_not_resent(mocker, fault):
    """Same invariant, upload-session transport, faked at the engine boundary."""
    store, inline, large = RowStore(), GraphOutbox(faults=[]), GraphOutbox(faults=[fault])
    _wire(mocker, store, inline)
    mocker.patch.object(weekly_send.box_client, "download_file", return_value=UPLOAD_PACKET)
    mocker.patch.object(
        weekly_send.graph_client, "send_mail_large_attachment", side_effect=large.send_mail,
    )

    _poll_cycle(store)
    _poll_cycle(store)

    assert inline.accepted == []  # proves the upload-session branch was the one exercised
    assert len(large.accepted) <= 1, (
        f"row {ROW_ID} was accepted by Graph {len(large.accepted)} times via the upload "
        f"session; status history {store.history}"
    )


# ---- real transport: exceptions captured from loopback sockets ------------------------


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _serve_once(mode: str) -> tuple[int, threading.Event]:
    """Accept one connection, READ the request (it has reached the server), then either
    close without answering ("close") or go silent past the client's read timeout ("hang").
    Returns the port and an Event that releases a hanging server."""
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    srv.settimeout(5)
    release = threading.Event()

    def run() -> None:
        try:
            conn, _ = srv.accept()
            conn.recv(65536)
            if mode == "hang":
                release.wait(5)
            conn.close()
        finally:
            srv.close()

    threading.Thread(target=run, daemon=True).start()
    return srv.getsockname()[1], release


def _real_transport_error(kind: str) -> requests.RequestException:
    """The exception a REAL requests call raises for this failure, against loopback.

    Uses a Session directly: these tests patch the module-level `requests.request`
    (which is how graph_client calls it), and the capture must not hit that fake."""
    release = threading.Event()
    if kind == "refused":
        port = _free_port()
    else:
        port, release = _serve_once({"closed": "close", "read_timeout": "hang"}[kind])
    # Only the hang needs a short read timeout. The "closed" server answers at once, so it
    # gets a long one: a starved scheduler must not turn a close into a read timeout.
    read_timeout = 0.3 if kind == "read_timeout" else 5
    try:
        with requests.Session() as session:
            session.request(
                "POST", f"http://127.0.0.1:{port}/sendMail", json={"m": 1},
                timeout=(2, read_timeout),
            )
    except requests.RequestException as exc:
        return exc
    finally:
        release.set()
    raise AssertionError(f"loopback {kind!r} did not fail")


class GraphWire:
    """Fakes `requests.request` UNDER the real graph_client, for both transports.

    Inline: POST .../sendMail. Upload session: step 1 POST /messages → a new draft id;
    step 2 createUploadSession → an uploadUrl; step 3 PUT → 201 (the packet fits one
    chunk); step 4 POST /messages/{id}/send. `fail` maps a step to a real transport
    exception. For "refused" the request never reached Graph and is NOT recorded; for any
    other failure Graph acted first (the message is recorded as delivered), then the
    response is lost.
    """

    def __init__(self, fail: dict[str, str]) -> None:
        self.drafts: list[str] = []
        self.sent: list[str] = []
        self._fail = dict(fail)

    def _step(self, step: str, record) -> None:
        kind = self._fail.pop(step, None)
        if kind == "refused":
            raise _real_transport_error("refused")
        record()
        if kind is not None:
            raise _real_transport_error(kind)

    def request(self, method, url, **kwargs):
        if method == "POST" and url.endswith("/sendMail"):
            self._step("sendmail", lambda: self.sent.append(f"inline-{len(self.sent) + 1}"))
            return _resp(202, None)
        if method == "POST" and url.endswith("/messages"):
            self._step("create_draft",
                       lambda: self.drafts.append(f"draft-{len(self.drafts) + 1}"))
            return _resp(201, {"id": self.drafts[-1]})
        if method == "POST" and url.endswith("/attachments/createUploadSession"):
            self._step("upload_session", lambda: None)
            return _resp(200, {"uploadUrl": "https://outlook.office.com/upload/session"})
        if method == "PUT":
            return _resp(201, {})
        if method == "POST" and url.endswith("/send"):
            mid = url.split("/messages/")[1].split("/")[0]
            self._step("send", lambda: self.sent.append(mid))
            return _resp(202, None)
        raise AssertionError(f"unexpected Graph call {method} {url}")


def _resp(status: int, body: dict | None) -> SimpleNamespace:
    return SimpleNamespace(status_code=status, headers={}, json=lambda: body)


def _wire_real(mocker, store: RowStore, wire: GraphWire, *, packet: bytes = b"%PDF-packet"):
    log = _wire(mocker, store, GraphOutbox(faults=[]))
    # Undo the engine-boundary fake: these tests run the REAL graph_client send functions.
    mocker.patch.object(weekly_send.graph_client, "send_mail", wraps=_REAL_SEND_MAIL)
    mocker.patch.object(weekly_send.box_client, "download_file", return_value=packet)
    mocker.patch.object(weekly_send.graph_client, "_get_token", return_value="token")
    mocker.patch.object(weekly_send.graph_client.requests, "request", side_effect=wire.request)
    return log


_REAL_SEND_MAIL = weekly_send.graph_client.send_mail


@pytest.mark.parametrize("kind", ["read_timeout", "closed"])
def test_real_inline_lost_response_is_not_resent(mocker, kind):
    """Through the REAL graph_client.send_mail: /sendMail delivered, its response lost."""
    store, wire = RowStore(), GraphWire(fail={"sendmail": kind})
    log = _wire_real(mocker, store, wire)

    for _ in range(4):
        _poll_cycle(store)

    assert wire.sent == ["inline-1"], f"delivered {wire.sent}; history {store.history}"
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING
    assert "weekly_send.send_outcome_unknown" in _codes(log, weekly_send.Severity.CRITICAL)


def test_real_inline_refused_connection_is_retried_and_sent_once(mocker):
    """A connection that was never made sent nothing — the ordinary retry still runs."""
    store, wire = RowStore(), GraphWire(fail={"sendmail": "refused"})
    _wire_real(mocker, store, wire)

    assert _poll_cycle(store) == "send_failed"
    assert _poll_cycle(store) == "sent"
    assert wire.sent == ["inline-1"]
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENT


@pytest.mark.parametrize("kind", ["read_timeout", "closed"])
def test_real_upload_session_send_step_lost_response_is_not_resent(mocker, kind):
    """Through the REAL upload session: step 4 (/send) delivered, its response lost."""
    store, wire = RowStore(), GraphWire(fail={"send": kind})
    _wire_real(mocker, store, wire, packet=UPLOAD_PACKET)

    for _ in range(4):
        _poll_cycle(store)

    assert len(wire.sent) <= 1, (
        f"row {ROW_ID}: Graph transmitted drafts {wire.sent} (drafts created {wire.drafts}); "
        f"status history {store.history}"
    )
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENDING


@pytest.mark.parametrize("step", ["create_draft", "upload_session"])
@pytest.mark.parametrize("kind", ["read_timeout", "closed"])
def test_real_upload_session_lost_response_before_send_is_retried(mocker, step, kind):
    """A lost response BEFORE step 4 sent nothing: retried, delivered exactly once."""
    store, wire = RowStore(), GraphWire(fail={step: kind})
    _wire_real(mocker, store, wire, packet=UPLOAD_PACKET)

    first = _poll_cycle(store)
    second = _poll_cycle(store)

    assert first == "send_failed"
    assert second == "sent"
    assert len(wire.sent) == 1
    assert len(wire.drafts) == 2  # the first draft is left inert in Drafts
    assert store.row[wsr_review.COL_SEND_STATUS] == wsr_review.STATUS_SENT


def test_loopback_failures_have_the_shapes_the_classifier_relies_on():
    """Pins the requests/urllib3 behaviour `graph_client._request_never_left` depends on."""
    refused = _real_transport_error("refused")
    closed = _real_transport_error("closed")
    hung = _real_transport_error("read_timeout")

    assert isinstance(refused, requests.ConnectionError)
    assert not isinstance(refused, requests.Timeout)
    assert isinstance(closed, requests.ConnectionError)
    assert isinstance(hung, requests.ReadTimeout)
    assert graph_client._request_never_left(refused) is True
    assert graph_client._request_never_left(closed) is False
    assert graph_client._request_never_left(hung) is False
    # GraphTimeoutError stays importable for callers; the read-timeout type is both.
    assert issubclass(GraphReadTimeoutError, GraphTimeoutError)
    assert issubclass(GraphReadTimeoutError, GraphResponseLostError)
