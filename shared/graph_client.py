"""Microsoft Graph client — Mail operations for ITS workstreams.

Auth: MSAL client-credentials flow against an Entra ID app registration.
Credentials live in macOS Keychain (ITS_MS_TENANT_ID / ITS_MS_CLIENT_ID /
ITS_MS_CLIENT_SECRET). The proven sandbox path is in scripts/smoke_test_graph.py.

Capabilities exposed:
    list_inbox, get_message, list_attachments, download_attachment,
    mark_read, move_message, send_mail, send_mail_large_attachment

Error model:
    Every failure raises a typed exception under GraphError. Callers decide
    whether to log, quarantine, or retry — this module does not swallow.

    One distinction matters for the two SEND functions: whether Graph could
    have acted on the request. `GraphResponseLostError` (and its read-timeout
    subclass `GraphReadTimeoutError`) means the connection was made and the
    request may have been delivered, but no response came back — so a send's
    outcome is UNKNOWN and a blind retry can deliver the same email twice.
    Every other GraphError means either the connection was never made (nothing
    was sent) or Graph answered with an error status. An error status is
    treated as not-sent, with one known exception: a gateway 5xx (504 above
    all) can arrive after Exchange accepted the message — tracked in
    docs/tech_debt.md, not handled here. See `_request`.

External Send Gate (Foundation Mission v11, Invariant 1):
    This module *exposes* send_mail() and send_mail_large_attachment() as
    capabilities — both are external SENDS. The architectural gate that prevents
    AI-generated content from being sent externally lives at the workflow level:
    generation scripts must not import this module (enforced by
    tests/test_capability_gating.py). This module's job is to make sending
    possible when authorized — not to gate it.

Untrusted-content boundary (Invariant 2):
    Inbound message bodies, subjects, and attachment metadata returned by this
    module are raw Graph dicts — potentially adversarial. Callers that feed
    this data into an AI prompt are responsible for wrapping it with
    shared.untrusted_content.wrap(). This module does not auto-wrap because
    not every caller is an AI consumer (e.g., human-review queues).

Token cache:
    In-memory, module-level. Fine for single-process scripts launched by
    launchd. Multi-process workers (parallel send fan-out, etc.) need their
    own cache — each process will hold its own token, which is correct but
    pays the auth round-trip per process.
"""
from __future__ import annotations

import base64
import time
from datetime import UTC, datetime
from typing import Any, Literal

import msal  # type: ignore[import-untyped]
import requests  # type: ignore[import-untyped]

# urllib3 is requests' own transport (requests>=2.32 requires urllib3<3), so it is
# always installed with it. Imported for the ONE type `_request_never_left` needs to
# prove a connection was never made; tests/test_send_engine_at_most_once.py pins the
# real shape against loopback sockets, so a urllib3/requests change that moves it
# fails CI.
from urllib3.exceptions import MaxRetryError, NewConnectionError

from . import keychain

GRAPH_BASE = "https://graph.microsoft.com/v1.0"
DEFAULT_SCOPES = ["https://graph.microsoft.com/.default"]

# Graph tokens are issued with expires_in=3600. Refresh when within this many
# seconds of expiry — gives us a 50-min effective cache and a 10-min safety
# margin for clock skew + in-flight requests.
TOKEN_REFRESH_MARGIN_SECONDS = 600

MAX_RETRIES = 3
DEFAULT_INBOX_FIELDS = ["id", "subject", "from", "receivedDateTime", "hasAttachments"]

# Fields requested by `get_message` when `include_headers=True`. Mirrors the
# default Graph projection for a message PLUS `internetMessageHeaders` so the
# safety_reports intake Stage 2 header-forgery gate can read Authentication-
# Results / Return-Path / DKIM-Signature without a second round trip.
# `body` is explicit (Graph normally returns it by default, but $select makes
# the projection narrow) and so are the other fields intake reads.
GET_MESSAGE_WITH_HEADERS_FIELDS = [
    "id",
    "subject",
    "from",
    "receivedDateTime",
    "hasAttachments",
    "body",
    "internetMessageHeaders",
]


class GraphError(Exception):
    """Base exception for all Microsoft Graph failures."""


class GraphAuthError(GraphError):
    """Token acquisition failed, or Graph returned 401."""


class GraphPermissionError(GraphError):
    """Graph returned 403 — typically an Application Access Policy denial."""


class GraphNotFoundError(GraphError):
    """Graph returned 404 — mailbox, message, attachment, or folder missing."""


class GraphRateLimitError(GraphError):
    """Graph returned 429 after the retry budget was exhausted."""


class GraphTimeoutError(GraphError):
    """A Graph request (or the MSAL token call) exceeded its connect/read
    timeout. A distinct subclass so a *hang* is grep-distinguishable in
    ITS_Errors from a rate-limit / auth / not-found failure, and so callers
    that already catch GraphError soft-fail it on the normal path."""


class GraphResponseLostError(GraphError):
    """The request may have reached Graph, but no response came back.

    Raised when the connection WAS made and the exchange then failed before a
    response arrived: a read timeout, a connection closed or reset mid-request,
    a response that broke off. Graph may already have acted on the request.

    For a read this is just another transient failure. For a SEND it means the
    outcome is UNKNOWN: Graph returns 202 for an accepted message, and a lost
    202 looks exactly like a failure that sent nothing. Retrying it can deliver
    the same email twice, so the send engine (safety_reports/weekly_send.py)
    does NOT retry it — it leaves the row in SENDING for a human to confirm.
    Still a GraphError, so every caller that only catches GraphError is
    unaffected."""


class GraphReadTimeoutError(GraphTimeoutError, GraphResponseLostError):
    """A read timeout: connected, then no reply within the read timeout.

    Both a GraphTimeoutError (it is a hang, as before) and a
    GraphResponseLostError (the request may have been delivered). A CONNECT
    timeout stays a plain GraphTimeoutError — Graph never saw that request.

    Deliberately conservative: urllib3 also reports a TLS-handshake stall as a
    read timeout, although no request byte had been sent yet. That case lands
    here too and costs a human check of Sent Items; telling it apart would
    need hooks below requests, and the wrong direction would be a double send."""


class GraphAttachmentTooLargeError(GraphError):
    """An attachment exceeds the Graph upload-session hard ceiling
    (UPLOAD_SESSION_MAX_BYTES, 150 MB). Distinct so a caller can render this as
    an operator-actionable HELD ("this packet can never be emailed") rather than
    a transient FAILED-with-retry. It is a GraphError subclass, so a caller that
    only catches GraphError still fails toward not-sending."""


# Request timeout — (connect, read) tuple passed to every requests.request call.
#
# §42 rationale (2026-06-02): the Mail wrappers funnel through `_request`, which
# called `requests.request` with NO `timeout=`. A stalled TCP connection
# therefore hung the whole daemon cycle *indefinitely* — an `intake_poll` cycle
# hung ~88 min holding the fcntl lock, starving every later launchd interval
# (the daemon silently stopped while launchd believed it was running). The F08
# Smartsheet circuit breaker can't catch this: it guards Smartsheet, and a call
# that never *returns* never trips the failure counter. A connect/read timeout
# converts that indefinite hang into a finite `requests.Timeout`, translated
# below to `GraphTimeoutError` so it lands in callers' existing `except
# GraphError` fence (e.g. intake.process_message) and the per-cycle fence
# releases the lock. See docs/tech_debt.md (Graph-call timeout) +
# docs/runbooks/... 30s read matches the smartsheet_client REST-helper literal.
#
# requests' read timeout is an *inactivity* timeout (max seconds between bytes
# from the server), not a total-transfer cap. download_attachment buffers the
# whole body (response.content, no stream=True), but the read timeout still
# applies per socket read during that buffering — a large $value attachment
# that keeps arriving will NOT trip it; only a server that goes silent for 30s
# does. That is exactly the hang we want to catch, so download_attachment needs
# no special-casing.
CONNECT_TIMEOUT_SECONDS = 10.0
READ_TIMEOUT_SECONDS = 30.0
REQUEST_TIMEOUT = (CONNECT_TIMEOUT_SECONDS, READ_TIMEOUT_SECONDS)

# The MSAL token-acquisition path uses MSAL's OWN internal HTTP client (a
# separate requests.Session), so REQUEST_TIMEOUT above does NOT cover it.
# ConfidentialClientApplication accepts a top-level timeout= kwarg (msal 1.36).
TOKEN_TIMEOUT_SECONDS = 30.0


# ---- Large-attachment / upload-session sizing ----------------------------
#
# Graph offers two ways to attach a file to an Outlook message (verified against
# learn.microsoft.com/graph/outlook-large-attachments, doc rev 2024-11-07):
#   * < 3 MB  → a single /sendMail with the bytes base64-inline (send_mail above).
#   * 3–150 MB → an UPLOAD SESSION: create a draft message, open a per-attachment
#     upload session, PUT the bytes in ranges honoring nextExpectedRanges, then
#     POST .../send. send_mail_large_attachment below implements this.
# Above 150 MB Graph rejects the attachment outright — no transport exists.
#
# INLINE_ATTACHMENT_MAX_BYTES documents the inline ceiling; the *caller*
# (safety_reports.weekly_send) owns the switch threshold (it switches BELOW this,
# at 2.5 MB, to leave headroom for the base64 + message envelope overhead that
# pushes a 3 MB raw file over the wire limit).
INLINE_ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024  # 3,145,728

# Graph's hard upload-session ceiling. A file larger than this cannot be attached
# by any Graph path → GraphAttachmentTooLargeError.
UPLOAD_SESSION_MAX_BYTES = 150 * 1024 * 1024  # 157,286,400

# Per-PUT chunk size for the upload session. Graph requires each range be < 4 MiB
# ("keep each byte range less than 4 MB"). 3.125 MiB is comfortably under that and
# is a 320-KiB multiple (the alignment OneDrive-style upload sessions expect), so
# it is safe for both. The final chunk is whatever remainder is left. Tests
# monkeypatch this smaller to force multi-chunk paths without large fixtures.
UPLOAD_CHUNK_SIZE = 320 * 1024 * 10  # 3,276,800 (3.125 MiB)


_token: str | None = None
_token_expires_at: float = 0.0


def _get_token() -> str:
    """Acquire an app-only access token via MSAL, caching within TTL.

    Returns the cached token until it is within TOKEN_REFRESH_MARGIN_SECONDS
    of expiry, then re-acquires from Entra.

    Raises:
        GraphAuthError: MSAL returned an error response. The MSAL
            error_description is preserved in the exception message.
    """
    global _token, _token_expires_at

    now = time.time()
    if _token is not None and now < _token_expires_at - TOKEN_REFRESH_MARGIN_SECONDS:
        return _token

    tenant_id = keychain.get_secret("ITS_MS_TENANT_ID")
    client_id = keychain.get_secret("ITS_MS_CLIENT_ID")
    client_secret = keychain.get_secret("ITS_MS_CLIENT_SECRET")

    # timeout= covers MSAL's internal HTTP (instance discovery + token call);
    # wrap construction AND acquisition so a transport stall becomes a finite
    # GraphTimeoutError instead of hanging the daemon (the A2 token surface,
    # distinct from the requests.request surface in _request).
    try:
        app = msal.ConfidentialClientApplication(
            client_id,
            authority=f"https://login.microsoftonline.com/{tenant_id}",
            client_credential=client_secret,
            timeout=TOKEN_TIMEOUT_SECONDS,
        )
        result = app.acquire_token_for_client(scopes=DEFAULT_SCOPES)
    except requests.Timeout as exc:
        raise GraphTimeoutError(
            f"MSAL token acquisition timed out after {TOKEN_TIMEOUT_SECONDS}s: {exc!r}"
        ) from exc
    except requests.RequestException as exc:
        raise GraphAuthError(f"MSAL token acquisition transport error: {exc!r}") from exc

    if "access_token" not in result:
        err = result.get("error", "unknown")
        desc = result.get("error_description", "no description")
        raise GraphAuthError(f"MSAL token acquisition failed ({err}): {desc}")

    _token = result["access_token"]
    _token_expires_at = now + float(result.get("expires_in", 3600))
    return _token


def _extract_error_message(response: requests.Response) -> str:
    """Pull the human-readable error message out of a Graph error response."""
    try:
        body = response.json()
        return body.get("error", {}).get("message") or response.text[:200]
    except ValueError:
        return response.text[:200]


def _parse_retry_after(value: str | None) -> float | None:
    """Parse a Retry-After header value as seconds. None on unparseable input."""
    if value is None:
        return None
    try:
        return float(value)
    except ValueError:
        # Graph normally returns seconds. HTTP-date form is technically legal
        # but Graph does not emit it; fall back to backoff in that case.
        return None


def _check_response(response: requests.Response) -> requests.Response:
    code = response.status_code
    if 200 <= code < 300:
        return response

    msg = _extract_error_message(response)
    if code == 401:
        raise GraphAuthError(f"HTTP 401: {msg}")
    if code == 403:
        raise GraphPermissionError(f"HTTP 403: {msg}")
    if code == 404:
        raise GraphNotFoundError(f"HTTP 404: {msg}")
    if code == 429:
        raise GraphRateLimitError(f"HTTP 429: {msg}")
    raise GraphError(f"HTTP {code}: {msg}")


def _request_never_left(exc: requests.RequestException) -> bool:
    """True only when the TCP connection was never established — Graph cannot have
    seen the request.

    requests reports a refused connection or a DNS failure as
    ConnectionError(MaxRetryError(reason=NewConnectionError)) — the socket connect
    itself failed, before any byte of the request was written. (urllib3 2.x's
    NameResolutionError subclasses NewConnectionError.) Every other transport
    failure — a ProtocolError from a connection closed or reset after the request
    went out, an SSL error (including a certificate failure that in fact
    happened during the handshake), a broken-off response — returns False, so
    the caller treats it as possibly delivered. Deliberately narrow: a wrong
    False costs a human check of the Sent Items; a wrong True can send the same
    email twice.
    """
    if not isinstance(exc, requests.ConnectionError) or not exc.args:
        return False
    cause = exc.args[0]
    if isinstance(cause, MaxRetryError):
        cause = cause.reason
    return isinstance(cause, NewConnectionError)


def _request(
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
) -> requests.Response:
    """Execute a Graph request with retry on 429/503 (exponential backoff)."""
    headers = {"Authorization": f"Bearer {_get_token()}"}
    if json_body is not None:
        headers["Content-Type"] = "application/json"

    response: requests.Response | None = None
    for attempt in range(MAX_RETRIES):
        try:
            response = requests.request(
                method,
                url,
                params=params,
                json=json_body,
                headers=headers,
                timeout=REQUEST_TIMEOUT,
            )
        # Fail fast on every transport failure — do NOT consume retries on a hang. A hung
        # host rarely un-hangs within the same cycle, and retrying would re-create the
        # very lock-starvation (up to MAX_RETRIES × read timeout) this guard exists to
        # prevent. The launchd interval + watchdog are the recovery net. Every branch is
        # typed under GraphError so it lands in callers' `except GraphError`.
        #
        # §42 (2026-12-17, at-most-once send): the three branches below split transport
        # failures by WHETHER GRAPH COULD HAVE ACTED, because for a send that is the
        # difference between "retry" and "maybe already delivered". A failure that
        # provably happened before the connection existed keeps its old type; anything
        # after the connection was made is GraphResponseLostError. When unsure, this
        # classifies as LOST — the send engine then asks a human instead of re-sending.
        except requests.ConnectTimeout as exc:
            # Never connected → Graph never saw the request. ConnectTimeout is ALSO a
            # requests.Timeout and a ConnectionError, so it must be caught first.
            raise GraphTimeoutError(
                f"Graph request {method} {url} timed out: {exc!r}"
            ) from exc
        except requests.Timeout as exc:
            # A read timeout: connected and sent, then silence — Graph may have acted.
            raise GraphReadTimeoutError(
                f"Graph request {method} {url} timed out: {exc!r}"
            ) from exc
        except requests.RequestException as exc:
            # Connection reset / DNS failure / etc. — a finite, typed failure
            # rather than a raw requests exception escaping the GraphError
            # hierarchy (mirrors smartsheet_client's RequestException→typed wrap).
            if _request_never_left(exc):
                raise GraphError(
                    f"Graph request {method} {url} failed: {exc!r}"
                ) from exc
            raise GraphResponseLostError(
                f"Graph request {method} {url} failed: {exc!r}"
            ) from exc
        if response.status_code not in (429, 503):
            break
        if attempt == MAX_RETRIES - 1:
            break
        delay = _parse_retry_after(response.headers.get("Retry-After"))
        if delay is None:
            delay = float(2**attempt)
        time.sleep(delay)

    # Loop always runs at least once, so response is never None here.
    assert response is not None
    return _check_response(response)


# ---- Read ----------------------------------------------------------------


def list_inbox(
    mailbox: str,
    *,
    since: str | None = None,
    top: int = 50,
    fields: list[str] | None = None,
) -> list[dict[str, Any]]:
    """List messages in a mailbox's Inbox folder.

    Args:
        mailbox: Mailbox address (e.g., "safety@evergreenmirror.com").
        since: ISO-8601 datetime. If provided, filters to
            receivedDateTime >= since.
        top: Max messages to return. Graph caps at 1000; default 50.
        fields: $select fields. Defaults to DEFAULT_INBOX_FIELDS.

    Returns:
        List of raw Graph message dicts (untrusted — see module docstring).
    """
    fields = fields or DEFAULT_INBOX_FIELDS
    params: dict[str, Any] = {
        "$select": ",".join(fields),
        "$top": str(top),
    }
    if since is not None:
        params["$filter"] = f"receivedDateTime ge {since}"

    url = f"{GRAPH_BASE}/users/{mailbox}/mailFolders/Inbox/messages"
    response = _request("GET", url, params=params)
    return response.json().get("value", [])


def fetch_latest_inbound_timestamp(mailbox: str) -> datetime | None:
    """Return UTC timestamp of the most recent message in `mailbox`'s Inbox.

    Returns None if the inbox has never received a message (empty `value`
    list — distinct from an error). PRESERVED for the future Email Triage
    workstream's mailbox-silence check; the original consumer (watchdog
    Check F) was RETIRED 2026-06-05 with the safety email-intake retirement
    (see decision_phase5-portal-transport).

    Raises:
        GraphError: any auth / network / policy / not-found failure
            propagates as the typed exception from `_check_response`.
    """
    url = f"{GRAPH_BASE}/users/{mailbox}/mailFolders/Inbox/messages"
    params: dict[str, Any] = {
        "$select": "receivedDateTime",
        "$top": "1",
        "$orderby": "receivedDateTime desc",
    }
    response = _request("GET", url, params=params)
    messages = response.json().get("value", [])
    if not messages:
        return None
    raw = messages[0].get("receivedDateTime")
    if not isinstance(raw, str):
        return None
    # Graph emits ISO 8601 with a trailing 'Z'; fromisoformat in 3.11+
    # accepts that natively. Normalize to UTC-aware datetime regardless.
    parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def get_message(
    mailbox: str,
    message_id: str,
    *,
    include_headers: bool = False,
) -> dict[str, Any]:
    """Fetch a single message including body.

    `include_headers=True` projects `internetMessageHeaders` (plus the rest
    of the fields the intake pipeline reads) via `$select`. Headers are NOT
    in Graph's default response shape, so the opt-in is required for the
    Stage 2 SPF/DKIM/DMARC parser.
    """
    url = f"{GRAPH_BASE}/users/{mailbox}/messages/{message_id}"
    params: dict[str, Any] | None = None
    if include_headers:
        params = {"$select": ",".join(GET_MESSAGE_WITH_HEADERS_FIELDS)}
    response = _request("GET", url, params=params)
    return response.json()


def list_attachments(mailbox: str, message_id: str) -> list[dict[str, Any]]:
    """List attachment metadata for a message (does not download content)."""
    url = f"{GRAPH_BASE}/users/{mailbox}/messages/{message_id}/attachments"
    response = _request("GET", url)
    return response.json().get("value", [])


def download_attachment(mailbox: str, message_id: str, attachment_id: str) -> bytes:
    """Download a file attachment's raw bytes via the $value endpoint."""
    url = (
        f"{GRAPH_BASE}/users/{mailbox}/messages/{message_id}"
        f"/attachments/{attachment_id}/$value"
    )
    response = _request("GET", url)
    return response.content


def mark_read(mailbox: str, message_id: str) -> None:
    """Set isRead=True on a message."""
    url = f"{GRAPH_BASE}/users/{mailbox}/messages/{message_id}"
    _request("PATCH", url, json_body={"isRead": True})


def move_message(mailbox: str, message_id: str, destination_folder_id: str) -> None:
    """Move a message into another mail folder by folder ID."""
    url = f"{GRAPH_BASE}/users/{mailbox}/messages/{message_id}/move"
    _request("POST", url, json_body={"destinationId": destination_folder_id})


# ---- Send ----------------------------------------------------------------


def send_mail(
    *,
    from_mailbox: str,
    to: list[str],
    subject: str,
    body: str,
    content_type: Literal["Text", "HTML"] = "Text",
    cc: list[str] | None = None,
    bcc: list[str] | None = None,
    attachments: list[dict[str, Any]] | None = None,
) -> None:
    """Send a message from `from_mailbox` via Graph /sendMail.

    Args:
        from_mailbox: Sending mailbox (must be covered by the app's
            Application Access Policy).
        to / cc / bcc: Recipient address lists.
        subject: Message subject.
        body: Message body content.
        content_type: "Text" (default) or "HTML".
        attachments: Optional list of dicts shaped as
            {"name": str, "contentType": str, "contentBytes": bytes}.
            Bytes are base64-encoded internally — pass raw bytes.

    Returns nothing on success (Graph returns 202 Accepted).
    Raises a GraphError subclass on failure. GraphResponseLostError means the
    outcome is unknown — the message may have been sent (see the module docstring).
    """
    message: dict[str, Any] = {
        "subject": subject,
        "body": {"contentType": content_type, "content": body},
        "toRecipients": [{"emailAddress": {"address": addr}} for addr in to],
    }
    if cc:
        message["ccRecipients"] = [{"emailAddress": {"address": addr}} for addr in cc]
    if bcc:
        message["bccRecipients"] = [{"emailAddress": {"address": addr}} for addr in bcc]
    if attachments:
        message["attachments"] = [
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "name": a["name"],
                "contentType": a["contentType"],
                "contentBytes": base64.b64encode(a["contentBytes"]).decode("ascii"),
            }
            for a in attachments
        ]

    payload = {"message": message, "saveToSentItems": True}
    url = f"{GRAPH_BASE}/users/{from_mailbox}/sendMail"
    _request("POST", url, json_body=payload)


# ---- Send: large attachment via upload session ---------------------------


def _parse_next_expected_start(response: requests.Response, fallback: int) -> int:
    """Read the next byte offset to upload from a chunk-PUT response.

    Graph returns `nextExpectedRanges` like `["2097152"]` or `["2097152-3483321"]`
    (the server may also report several gap ranges on a resumed transfer); we honor
    the FIRST range's start. `fallback` (normally `previous_end + 1`) is used when
    the body is missing/empty/unparseable — the loop still terminates on the final
    chunk's HTTP 201, so a malformed 200 body just advances linearly.
    """
    try:
        body = response.json()
    except ValueError:
        return fallback
    ranges = body.get("nextExpectedRanges")
    if not ranges:
        return fallback
    first = str(ranges[0])
    start_str = first.split("-", 1)[0]
    try:
        return int(start_str)
    except ValueError:
        return fallback


def _put_upload_chunk(
    upload_url: str, chunk: bytes, *, start: int, end: int, total: int
) -> requests.Response:
    """PUT one byte range to a pre-authenticated upload-session URL.

    The upload URL embeds its own auth token and targets the outlook.office.com
    domain, so — unlike `_request` — this carries NO Authorization header (Graph
    rejects the PUT if one is present). Retry/timeout shape mirrors `_request`:
    429/503 back off and retry; a hang fails fast as GraphTimeoutError without
    consuming the retry budget.
    """
    headers = {
        "Content-Type": "application/octet-stream",
        "Content-Length": str(len(chunk)),
        "Content-Range": f"bytes {start}-{end}/{total}",
    }
    response: requests.Response | None = None
    for attempt in range(MAX_RETRIES):
        try:
            response = requests.request(
                "PUT", upload_url, data=chunk, headers=headers, timeout=REQUEST_TIMEOUT
            )
        except requests.Timeout as exc:
            raise GraphTimeoutError(
                f"Graph upload-chunk PUT (bytes {start}-{end}) timed out: {exc!r}"
            ) from exc
        except requests.RequestException as exc:
            raise GraphError(
                f"Graph upload-chunk PUT (bytes {start}-{end}) failed: {exc!r}"
            ) from exc
        if response.status_code not in (429, 503):
            break
        if attempt == MAX_RETRIES - 1:
            break
        delay = _parse_retry_after(response.headers.get("Retry-After"))
        if delay is None:
            delay = float(2**attempt)
        time.sleep(delay)

    assert response is not None
    return _check_response(response)


def send_mail_large_attachment(
    *,
    from_mailbox: str,
    to: list[str],
    subject: str,
    body: str,
    attachment_name: str,
    attachment_bytes: bytes,
    attachment_content_type: str = "application/pdf",
    content_type: Literal["Text", "HTML"] = "Text",
    cc: list[str] | None = None,
    bcc: list[str] | None = None,
) -> None:
    """Send a message carrying one LARGE file attachment via the Graph upload session.

    The large-attachment counterpart to `send_mail`. Use this when the attachment
    exceeds the inline /sendMail ceiling (INLINE_ATTACHMENT_MAX_BYTES); below that,
    `send_mail` is cheaper (one request). The *caller* picks the path by size.

    Four steps (Microsoft Graph "Attach large files to Outlook messages"):
      1. Create a DRAFT message (recipients + body, NO attachment) — POST /messages.
      2. Open an upload session for the file —
         POST /messages/{id}/attachments/createUploadSession with an AttachmentItem.
      3. PUT the bytes in <=UPLOAD_CHUNK_SIZE ranges to the session's pre-authed
         uploadUrl, honoring nextExpectedRanges, until the final PUT returns 201.
      4. Transmit the draft — POST /messages/{id}/send.

    This is a SEND (Foundation Mission Invariant 1): it lives beside `send_mail` in
    the send-capable surface and must stay out of generation scripts (enforced by
    tests/test_capability_gating.py — `send_mail` is forbidden there; this module's
    whole import is forbidden for pure-generation scripts via `graph_client`).

    Failure model — fail toward NOT-sending:
      * attachment_bytes > UPLOAD_SESSION_MAX_BYTES → GraphAttachmentTooLargeError
        BEFORE any draft is created (no orphaned draft, no send).
      * any step raising → the typed GraphError propagates and the /send (step 4)
        is never reached, so a partially-uploaded draft is left UNSENT in Drafts
        (a recompile/re-send re-creates a fresh draft; an abandoned draft is inert).
      * only step 4 can transmit, so only step 4 can raise GraphResponseLostError
        (outcome unknown). A lost response in steps 1–2 is re-raised as a plain
        GraphTimeoutError / GraphError — nothing was sent, so a retry is safe — and
        step 3's `_put_upload_chunk` never raises it.

    Returns nothing on success (the final /send returns 202 Accepted).
    """
    size = len(attachment_bytes)
    if size > UPLOAD_SESSION_MAX_BYTES:
        raise GraphAttachmentTooLargeError(
            f"attachment {attachment_name!r} is {size} bytes, over Graph's "
            f"{UPLOAD_SESSION_MAX_BYTES}-byte upload-session ceiling — cannot send"
        )
    if size == 0:
        # A 0-byte attachment would open a degenerate session (zero PUTs, then /send) —
        # refuse it. No caller produces an empty packet; this guards a future misuse.
        raise GraphError(
            f"attachment {attachment_name!r} is 0 bytes; refusing a degenerate upload session"
        )

    # Step 1 — create the draft (same envelope shape as send_mail, no attachment).
    message: dict[str, Any] = {
        "subject": subject,
        "body": {"contentType": content_type, "content": body},
        "toRecipients": [{"emailAddress": {"address": addr}} for addr in to],
    }
    if cc:
        message["ccRecipients"] = [{"emailAddress": {"address": addr}} for addr in cc]
    if bcc:
        message["bccRecipients"] = [{"emailAddress": {"address": addr}} for addr in bcc]
    try:
        draft = _request(
            "POST", f"{GRAPH_BASE}/users/{from_mailbox}/messages", json_body=message
        ).json()
    except GraphResponseLostError as exc:
        raise _not_yet_sent(exc, "create-draft") from exc
    message_id = draft.get("id")
    if not message_id:
        raise GraphError("create-draft returned no message id; cannot attach/send")

    # Step 2 — open the upload session for the file.
    try:
        session = _request(
            "POST",
            f"{GRAPH_BASE}/users/{from_mailbox}/messages/{message_id}"
            "/attachments/createUploadSession",
            json_body={
                "AttachmentItem": {
                    "attachmentType": "file",
                    "name": attachment_name,
                    "size": size,
                    "contentType": attachment_content_type,
                }
            },
        ).json()
    except GraphResponseLostError as exc:
        raise _not_yet_sent(exc, "createUploadSession") from exc
    upload_url = session.get("uploadUrl")
    if not upload_url:
        raise GraphError("createUploadSession returned no uploadUrl; cannot upload")

    # Step 3 — PUT the bytes in ranges, honoring nextExpectedRanges.
    start = 0
    while start < size:
        end = min(start + UPLOAD_CHUNK_SIZE, size) - 1
        chunk = attachment_bytes[start : end + 1]
        resp = _put_upload_chunk(
            upload_url, chunk, start=start, end=end, total=size
        )
        if resp.status_code == 201:
            break  # final range accepted (Location header carries the attachment id)
        next_start = _parse_next_expected_start(resp, fallback=end + 1)
        # Accept the server's resume offset ONLY within (start, end+1]: never stall at or
        # before the range just sent, and never JUMP PAST the linear next byte — a
        # forward-jump nextExpectedRanges would silently skip bytes and build a TRUNCATED
        # attachment. Outside that window, force linear progress.
        start = next_start if start < next_start <= end + 1 else end + 1

    # Step 4 — transmit the draft (202 Accepted on success). The ONLY step that can
    # deliver mail, so the only one whose GraphResponseLostError propagates as-is.
    _request("POST", f"{GRAPH_BASE}/users/{from_mailbox}/messages/{message_id}/send")


def _not_yet_sent(exc: GraphResponseLostError, step: str) -> GraphError:
    """Re-type a lost response from an upload-session step BEFORE /send.

    Those steps only create or fill a draft; a draft is inert until step 4 sends it,
    so "Graph may have acted" here means at most an orphan draft, never an email.
    Returning a plain GraphTimeoutError / GraphError keeps the caller's ordinary
    retry path, and the message says why. Returned (not raised) so the caller's
    `raise … from exc` keeps the original transport error as the cause."""
    msg = (
        f"{step} response lost before /send — no message was transmitted "
        f"(an unsent draft may remain in Drafts): {exc}"
    )
    if isinstance(exc, GraphTimeoutError):
        return GraphTimeoutError(msg)
    return GraphError(msg)
