"""Tests for shared/graph_client.py.

All MSAL and HTTP interactions are mocked — these tests never hit the network
and never read the real Keychain. The module-level token cache is reset
between tests via the autouse `reset_graph_state` fixture.

Run with: pytest -q tests/test_graph_client.py
"""
from __future__ import annotations

import base64
from unittest.mock import MagicMock

import pytest
import requests
from urllib3.exceptions import ProtocolError
from urllib3.exceptions import SSLError as Urllib3SSLError

from shared import graph_client
from shared.graph_client import (
    GraphAuthError,
    GraphError,
    GraphNotFoundError,
    GraphPermissionError,
    GraphRateLimitError,
    GraphTimeoutError,
)

# ---- Fixtures + helpers ---------------------------------------------------


@pytest.fixture(autouse=True)
def reset_graph_state(mocker):
    """Reset the module's token cache and stub keychain reads for every test."""
    mocker.patch.object(graph_client, "_token", None)
    mocker.patch.object(graph_client, "_token_expires_at", 0.0)
    mocker.patch(
        "shared.graph_client.keychain.get_secret",
        side_effect=lambda key, *a, **kw: f"fake-{key}",
    )


def _mock_msal(mocker, *, expires_in: int = 3600, access_token: str = "test-token"):
    """Patch msal.ConfidentialClientApplication; return the patch object."""
    app = MagicMock()
    app.acquire_token_for_client.return_value = {
        "access_token": access_token,
        "expires_in": expires_in,
    }
    return mocker.patch(
        "shared.graph_client.msal.ConfidentialClientApplication",
        return_value=app,
    )


def _mock_response(
    *,
    status: int = 200,
    json_body: dict | None = None,
    headers: dict | None = None,
    content: bytes = b"",
    text: str = "",
):
    response = MagicMock()
    response.status_code = status
    response.json.return_value = json_body if json_body is not None else {}
    response.headers = headers or {}
    response.content = content
    response.text = text
    return response


# ---- Token caching --------------------------------------------------------


def test_get_token_caches_within_ttl(mocker):
    msal_patch = _mock_msal(mocker, expires_in=3600)

    assert graph_client._get_token() == "test-token"
    # Second call within TTL must return the cached token without re-acquiring.
    assert graph_client._get_token() == "test-token"

    assert msal_patch.return_value.acquire_token_for_client.call_count == 1


def test_get_token_refreshes_after_ttl(mocker):
    msal_patch = _mock_msal(mocker, expires_in=3600)
    fake_time = mocker.patch("shared.graph_client.time.time")

    # Acquire at t=1000 → cache valid until 1000 + 3600 - 600 = 4000.
    fake_time.return_value = 1000.0
    graph_client._get_token()

    # Jump past refresh margin → must re-acquire.
    fake_time.return_value = 4100.0
    graph_client._get_token()

    assert msal_patch.return_value.acquire_token_for_client.call_count == 2


# ---- HTTP error mapping ---------------------------------------------------


def test_list_inbox_unauthorized_raises_permission_error(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=403,
            json_body={"error": {"message": "Access policy denied"}},
        ),
    )

    with pytest.raises(GraphPermissionError, match="Access policy denied"):
        graph_client.list_inbox("blocked@example.com")


def test_list_inbox_not_found_raises_not_found_error(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=404,
            json_body={"error": {"message": "Mailbox not found"}},
        ),
    )

    with pytest.raises(GraphNotFoundError, match="Mailbox not found"):
        graph_client.list_inbox("ghost@example.com")


# ---- get_message include_headers extension --------------------------------


def test_get_message_default_does_not_pass_select(mocker):
    """include_headers=False (default) preserves the pre-refactor surface."""
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=200, json_body={"id": "x"}),
    )
    graph_client.get_message("u@x.com", "mid-1")
    call_kwargs = req.call_args.kwargs
    # No $select param when headers aren't requested — Graph returns the
    # default field projection.
    assert call_kwargs["params"] is None


def test_get_message_include_headers_projects_internet_message_headers(mocker):
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=200, json_body={"id": "x"}),
    )
    graph_client.get_message("u@x.com", "mid-1", include_headers=True)
    params = req.call_args.kwargs["params"]
    assert params is not None
    select = params["$select"]
    # Must include internetMessageHeaders and the other intake-read fields.
    for field in (
        "id", "subject", "from", "receivedDateTime",
        "hasAttachments", "body", "internetMessageHeaders",
    ):
        assert field in select


# ---- send_mail payload ----------------------------------------------------


def test_send_mail_payload_structure(mocker):
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=202),
    )

    graph_client.send_mail(
        from_mailbox="safety@example.com",
        to=["a@example.com", "b@example.com"],
        subject="Test",
        body="hello",
        cc=["c@example.com"],
    )

    method, url = req.call_args.args
    assert method == "POST"
    assert url == "https://graph.microsoft.com/v1.0/users/safety@example.com/sendMail"

    payload = req.call_args.kwargs["json"]
    assert payload["saveToSentItems"] is True
    msg = payload["message"]
    assert msg["subject"] == "Test"
    assert msg["body"] == {"contentType": "Text", "content": "hello"}
    assert msg["toRecipients"] == [
        {"emailAddress": {"address": "a@example.com"}},
        {"emailAddress": {"address": "b@example.com"}},
    ]
    assert msg["ccRecipients"] == [{"emailAddress": {"address": "c@example.com"}}]
    # bcc + attachments omitted when not supplied — Graph rejects empty arrays
    # on some endpoints, so the cleanest contract is "absent key".
    assert "bccRecipients" not in msg
    assert "attachments" not in msg


def test_send_mail_with_attachments_base64_encodes(mocker):
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=202),
    )

    raw_bytes = b"PDF\x00binary\x01payload"
    graph_client.send_mail(
        from_mailbox="safety@example.com",
        to=["x@example.com"],
        subject="With attachment",
        body="see attached",
        attachments=[
            {
                "name": "report.pdf",
                "contentType": "application/pdf",
                "contentBytes": raw_bytes,
            }
        ],
    )

    payload = req.call_args.kwargs["json"]
    att = payload["message"]["attachments"][0]
    assert att["@odata.type"] == "#microsoft.graph.fileAttachment"
    assert att["name"] == "report.pdf"
    assert att["contentType"] == "application/pdf"
    # Graph requires base64-encoded contentBytes, and it must round-trip.
    assert base64.b64decode(att["contentBytes"]) == raw_bytes


# ---- 429 retry behavior ---------------------------------------------------


def test_retry_on_429_succeeds_on_second_attempt(mocker):
    _mock_msal(mocker)
    sleep = mocker.patch("shared.graph_client.time.sleep")
    req = mocker.patch(
        "shared.graph_client.requests.request",
        side_effect=[
            _mock_response(status=429, headers={"Retry-After": "1"}),
            _mock_response(status=200, json_body={"value": [{"id": "msg-1"}]}),
        ],
    )

    result = graph_client.list_inbox("safety@example.com")

    assert result == [{"id": "msg-1"}]
    assert req.call_count == 2
    # Retry-After header was honored (1s, not exponential).
    sleep.assert_called_once_with(1.0)


def test_retry_on_429_gives_up_after_max_attempts(mocker):
    _mock_msal(mocker)
    mocker.patch("shared.graph_client.time.sleep")
    throttled = _mock_response(
        status=429,
        json_body={"error": {"message": "throttled"}},
        headers={"Retry-After": "1"},
    )
    req = mocker.patch(
        "shared.graph_client.requests.request",
        side_effect=[throttled, throttled, throttled],
    )

    with pytest.raises(GraphRateLimitError, match="throttled"):
        graph_client.list_inbox("safety@example.com")

    assert req.call_count == 3


# ---- Timeouts (A2: indefinite hang → finite typed error) ------------------


def test_request_passes_timeout_kwarg(mocker):
    """Every Graph request carries the (connect, read) timeout tuple."""
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=200, json_body={"value": []}),
    )
    graph_client.list_inbox("safety@example.com")
    assert req.call_args.kwargs["timeout"] == graph_client.REQUEST_TIMEOUT


def test_request_timeout_raises_graph_timeout_error_fail_fast(mocker):
    """A stalled request becomes a catchable GraphTimeoutError, and does NOT
    consume retries (no multiplied wall time re-creating lock starvation)."""
    _mock_msal(mocker)
    sleep = mocker.patch("shared.graph_client.time.sleep")
    req = mocker.patch(
        "shared.graph_client.requests.request",
        side_effect=requests.Timeout("slow"),
    )
    with pytest.raises(GraphTimeoutError):
        graph_client.list_inbox("safety@example.com")
    assert req.call_count == 1  # fail-fast, no retry on a hang
    sleep.assert_not_called()


def test_request_connection_error_raises_graph_error(mocker):
    """Non-timeout transport errors also land inside the GraphError hierarchy."""
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        side_effect=requests.ConnectionError("reset"),
    )
    with pytest.raises(GraphError):
        graph_client.list_inbox("safety@example.com")


def test_msal_constructor_receives_timeout(mocker):
    """The MSAL token path (separate HTTP client) carries its own timeout."""
    patched = _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=200, json_body={"value": []}),
    )
    graph_client.list_inbox("safety@example.com")
    assert patched.call_args.kwargs["timeout"] == graph_client.TOKEN_TIMEOUT_SECONDS


def test_token_acquisition_timeout_raises_graph_timeout_error(mocker):
    """A token-call timeout (MSAL's internal HTTP) surfaces as GraphTimeoutError."""
    app = MagicMock()
    app.acquire_token_for_client.side_effect = requests.Timeout("slow token")
    mocker.patch(
        "shared.graph_client.msal.ConfidentialClientApplication", return_value=app
    )
    with pytest.raises(GraphTimeoutError):
        graph_client.list_inbox("safety@example.com")


def test_token_acquisition_transport_error_raises_auth_error(mocker):
    """A non-timeout token transport error stays in the existing auth failure mode."""
    app = MagicMock()
    app.acquire_token_for_client.side_effect = requests.ConnectionError("dns")
    mocker.patch(
        "shared.graph_client.msal.ConfidentialClientApplication", return_value=app
    )
    with pytest.raises(GraphAuthError):
        graph_client.list_inbox("safety@example.com")


# ---- fetch_latest_inbound_timestamp ---------------------------------------


def test_fetch_latest_inbound_timestamp_parses_iso_z(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=200,
            json_body={"value": [{"receivedDateTime": "2026-05-20T13:45:30Z"}]},
        ),
    )
    ts = graph_client.fetch_latest_inbound_timestamp("safety@example.com")
    assert ts is not None
    assert ts.year == 2026 and ts.month == 5 and ts.day == 20
    assert ts.hour == 13 and ts.minute == 45
    assert ts.tzinfo is not None  # UTC-aware


def test_fetch_latest_inbound_timestamp_returns_none_on_empty_mailbox(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(status=200, json_body={"value": []}),
    )
    assert graph_client.fetch_latest_inbound_timestamp("empty@example.com") is None


def test_fetch_latest_inbound_timestamp_sends_top1_orderby(mocker):
    """Query string must request only the most recent message (no over-fetching)."""
    _mock_msal(mocker)
    req = mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=200,
            json_body={"value": [{"receivedDateTime": "2026-05-20T13:45:30Z"}]},
        ),
    )
    graph_client.fetch_latest_inbound_timestamp("safety@example.com")

    call = req.call_args
    params = call.kwargs["params"]
    assert params["$top"] == "1"
    assert params["$orderby"] == "receivedDateTime desc"
    assert params["$select"] == "receivedDateTime"


def test_fetch_latest_inbound_timestamp_403_propagates_as_permission_error(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=403,
            json_body={"error": {"message": "ApplicationAccessPolicy denied"}},
        ),
    )
    with pytest.raises(GraphPermissionError, match="denied"):
        graph_client.fetch_latest_inbound_timestamp("forbidden@example.com")


def test_fetch_latest_inbound_timestamp_404_propagates_as_not_found(mocker):
    _mock_msal(mocker)
    mocker.patch(
        "shared.graph_client.requests.request",
        return_value=_mock_response(
            status=404,
            json_body={"error": {"message": "user not found"}},
        ),
    )
    with pytest.raises(GraphNotFoundError, match="not found"):
        graph_client.fetch_latest_inbound_timestamp("ghost@example.com")


# ---- transport-failure classification (at-most-once send, 2026-12-17) -----------------
# A send whose response is lost may already have been delivered, so `_request` types a
# failure AFTER the connection was made as GraphResponseLostError and keeps the old types
# for a failure BEFORE it (and for HTTP statuses Graph returned). The loopback-socket
# proofs of the refused / closed / read-timeout shapes are in
# tests/test_send_engine_at_most_once.py; these cover what a loopback cannot produce.


def _wrapped(cls: type[requests.RequestException], reason: Exception) -> requests.RequestException:
    """requests' real shape for a failure urllib3 gave up on: cls(MaxRetryError(reason=…))."""
    from urllib3.connectionpool import HTTPConnectionPool
    from urllib3.exceptions import MaxRetryError

    pool = HTTPConnectionPool("graph.microsoft.com")
    return cls(MaxRetryError(pool, "/sendMail", reason=reason))


def _never_connected() -> requests.ConnectionError:
    """The shape requests gives a refused connection (constructing these opens no socket)."""
    from urllib3.connection import HTTPConnection
    from urllib3.connectionpool import HTTPConnectionPool
    from urllib3.exceptions import MaxRetryError, NewConnectionError

    host = "graph.microsoft.com"
    reason = NewConnectionError(HTTPConnection(host), "refused")
    return requests.ConnectionError(MaxRetryError(HTTPConnectionPool(host), "/sendMail", reason=reason))


@pytest.mark.parametrize(
    ("raised", "expected", "lost"),
    [
        (requests.ConnectTimeout("connect"), GraphTimeoutError, False),
        (requests.ReadTimeout("read"), graph_client.GraphReadTimeoutError, True),
        (requests.Timeout("bare"), graph_client.GraphReadTimeoutError, True),
        (_never_connected(), GraphError, False),
        (requests.ConnectionError("reset"), graph_client.GraphResponseLostError, True),
        (requests.exceptions.SSLError("eof"), graph_client.GraphResponseLostError, True),
        (requests.exceptions.ChunkedEncodingError("cut"), graph_client.GraphResponseLostError, True),
        # MaxRetryError-wrapped failures whose reason is NOT NewConnectionError must read as
        # "lost". The SSL one is the real urllib3 shape of a TLS failure after the request
        # went out; the ProtocolError one is defensive — a real mid-request close arrives
        # unwrapped, ConnectionError(ProtocolError), pinned by the loopback test in
        # tests/test_send_engine_at_most_once.py.
        (
            _wrapped(requests.exceptions.SSLError, Urllib3SSLError("eof")),
            graph_client.GraphResponseLostError, True,
        ),
        (
            _wrapped(requests.ConnectionError, ProtocolError("x")),
            graph_client.GraphResponseLostError, True,
        ),
    ],
    ids=["connect-timeout", "read-timeout", "bare-timeout", "refused", "reset", "ssl",
         "broken-body", "ssl-after-send", "closed-mid-request"],
)
def test_transport_failure_is_typed_by_whether_graph_could_have_acted(
    mocker, raised, expected, lost
):
    _mock_msal(mocker)
    mocker.patch("shared.graph_client.requests.request", side_effect=raised)
    with pytest.raises(expected) as exc_info:
        graph_client.send_mail(
            from_mailbox="safety@example.com", to=["pm@example.com"], subject="s", body="b",
        )
    assert isinstance(exc_info.value, graph_client.GraphResponseLostError) is lost
    assert exc_info.value.__cause__ is raised


def test_http_error_status_is_never_response_lost(mocker):
    """Graph answered, so the outcome is known: not sent."""
    _mock_msal(mocker)
    mocker.patch("shared.graph_client.time.sleep")
    for status in (400, 500, 502, 503, 504):
        mocker.patch(
            "shared.graph_client.requests.request",
            return_value=_mock_response(status=status, json_body={"error": {"message": "x"}}),
        )
        with pytest.raises(GraphError) as exc_info:
            graph_client.send_mail(
                from_mailbox="safety@example.com", to=["pm@example.com"], subject="s", body="b",
            )
        assert not isinstance(exc_info.value, graph_client.GraphResponseLostError), status


def test_token_timeout_is_never_response_lost(mocker):
    """The MSAL token call happens before any Graph request is made."""
    app = MagicMock()
    app.acquire_token_for_client.side_effect = requests.ReadTimeout("slow token")
    mocker.patch("shared.graph_client.msal.ConfidentialClientApplication", return_value=app)
    with pytest.raises(GraphTimeoutError) as exc_info:
        graph_client.send_mail(
            from_mailbox="safety@example.com", to=["pm@example.com"], subject="s", body="b",
        )
    assert not isinstance(exc_info.value, graph_client.GraphResponseLostError)


@pytest.mark.parametrize(
    ("step_url_suffix", "raised", "expected_type"),
    [
        ("/messages", requests.ReadTimeout("slow"), GraphTimeoutError),
        ("/messages", requests.ConnectionError("reset"), GraphError),
        ("/attachments/createUploadSession", requests.ReadTimeout("slow"), GraphTimeoutError),
        ("/attachments/createUploadSession", requests.ConnectionError("reset"), GraphError),
    ],
    ids=["draft-read-timeout", "draft-reset", "session-read-timeout", "session-reset"],
)
def test_upload_session_lost_reply_before_send_is_retyped_not_sent(
    mocker, step_url_suffix, raised, expected_type
):
    """Steps 1-2 only build a draft, so a lost reply there means NOTHING was sent.

    It must come back as a plain GraphTimeoutError / GraphError (the ordinary retry path),
    never as GraphResponseLostError, and a timeout must stay a timeout."""
    _mock_msal(mocker)

    def request(method, url, **kwargs):
        if url.endswith(step_url_suffix):
            raise raised
        if url.endswith("/messages"):
            return _mock_response(status=201, json_body={"id": "draft-1"})
        raise AssertionError(f"step after the failing one was reached: {method} {url}")

    mocker.patch("shared.graph_client.requests.request", side_effect=request)
    with pytest.raises(GraphError) as exc_info:
        graph_client.send_mail_large_attachment(
            from_mailbox="safety@example.com", to=["pm@example.com"], subject="s", body="b",
            attachment_name="packet.pdf", attachment_bytes=b"%PDF" * 10,
        )
    assert type(exc_info.value) is expected_type
    assert exc_info.value.__cause__.__cause__ is raised
