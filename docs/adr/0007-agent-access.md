---
type: reference
date: 2026-12-28
status: draft
related_prs: []
workstream: safety_portal
tags: [adr, connected-agents, agent-access, mcp, oauth, external-send-gate, adversarial-input, capability, ships-dark]
---

# ADR-0007 — Connected agents: a person's own AI assistant, working in the portal as that person

**Status:** Proposed. The owner has asked for this feature. The owner has not yet ratified the
[open decisions](#open-decisions-for-the-owner) at the end of this record, so everything below
describes what was built and why, not what has been agreed. Where the build had to pick an answer to
an open decision, it picked the narrower one.

The feature sits behind one switch, the Worker var `AGENT_ACCESS_ENABLED` in
`safety_portal/wrangler.jsonc`. `"true"` turns it on. Any other value makes every address described
here behave as if it did not exist. That file is the only place to read its value.

## Context

People in the office already use AI assistants (Claude, ChatGPT and others). Today such an assistant
knows nothing about the portal, so a person copies text out of the portal by hand, or types an
assistant's answer back in. The owner asked for a way to connect the assistant directly: let it look
things up, and let it prepare the paperwork a person then checks.

Four facts about the system shaped the answer.

- **The External Send Gate is permanent** (Foundation Mission v11, Invariant 1). Nothing leaves for a
  vendor, subcontractor or client without a person approving it. The process that prepares documents
  cannot send, and the process that sends has no AI in it. A connected assistant is AI, so it belongs
  strictly on the preparing side.
- **Outside text is untrusted** (Invariant 2). An assistant reads vendor names, notes and scope text
  that other people typed. Some of that text could be written to trick it. The design has to assume
  that this sometimes works, and limit what a tricked assistant can do.
- **The portal's rules live in its routes.** Who may see what, who owns a draft, how money is
  recomputed and what goes in the audit log are all decided inside the Worker's request handlers. No
  separate layer holds them.
- **The Worker never sends anything outward.** `tests/test_worker_send_free.py` proves it. This
  feature must not weaken that proof.

There is a published standard for this kind of connection, the Model Context Protocol (MCP). The
assistants named above can already connect to an MCP address, so the portal needs one address
(`/mcp`) and one sign-in flow, not one integration per product.

## Decision

1. **An assistant acts as the person who connected it.** It has no account and no rights of its own.
   Everything it reads or saves is checked against that person's live permissions and recorded under
   that person's name.

2. **A person starts it, and says yes, inside the portal.** The person first presses **Connect an
   assistant** on their own Connected agents page, which counts for 15 minutes and for one connection.
   The assistant then sends the person's browser to the portal. The person must be signed in there,
   choose what the assistant may do, and type their portal password into the portal. Neither access
   choice is preselected. The page shows what the app calls itself, which nobody has verified, and
   where the connection goes, which has been checked. A connection request must be answered within 10
   minutes and works once.

   The first press is there because the rest cannot tell one person's assistant from another's. Everyone
   who uses ChatGPT shares one return address, so a stranger could start connecting *their* assistant
   and send an admin the link. Without a press on the admin's own page, that link is refused.

3. **Two kinds of access.** "Look things up" gives 17 look-up tools. "Look things up and prepare
   drafts" adds five that write: `save_purchase_order_draft`, `save_rfq_draft`,
   `save_subcontract_draft`, `create_task` and `update_task`. The three document tools only ever save
   drafts, and only change a draft that the same person started. The two task tools change the live
   task list straight away, exactly as the website does.

4. **Every tool calls an existing portal route, in process, as that person.** No tool contains SQL.
   `AGENT_ROUTES` in `safety_portal/worker/agent_dispatch.ts` is the complete list of routes that can
   be reached. The reasons are in the [next section](#why-in-process-calls-to-existing-routes-and-not-new-sql).

5. **Left out on purpose:** generate, approve, send, cancel, supersede, sign, submit and delete;
   edits to vendors and contacts, because the email address there decides who receives a document;
   payments; vendor estimates; accounts; configuration; form publishing; and every internal route the
   Mac uses. A test fails if a route of one of these kinds is added to the list.

6. **The connection row is the authority, not the token.** An access token lasts 30 minutes and is
   renewed quietly. The connection lasts 30 days from the moment the person said yes and nothing
   extends it. Every single request re-reads the connection and the person's account from the
   database. The connection stops working when the person or an admin disconnects it, the same app
   connects again and replaces it, the password changes, the account is disabled or removed, or the
   permission is removed. Signing out of the website does not end it.

7. **Sign-in records live in D1, not in Workers KV.** The sign-in library expects a key-value store.
   Workers KV can take time to show a change everywhere, and "disconnect" has to mean now. Tokens and
   codes are stored as hashes.

8. **One permission, given to admin accounts.** Migration `0081_agent_access` adds
   `cap.agents.connect` and grants it to the admin role only.

9. **Only known apps may finish a connection.** `redirectAllowed()` in
   `safety_portal/worker/agent_access.ts` lists the exact return addresses that are accepted, plus
   programs running on the person's own computer. Adding an app is a reviewed code change.

10. **Limits.** 60 changes an hour and 120 requests a minute for each connection. A request may be at
    most 256 KB. An answer may be at most 60,000 characters; a longer one is not cut short, it is
    replaced by a message asking for something narrower. The same change sent twice within 10 minutes
    is refused unless the assistant says it means it. (`update_task` is exempt, because moving a task
    back and forth is a normal thing to do.) Registering an app needs no sign-in, so it has limits of
    its own: 20 an hour for each network address, a small size, and room for the newest 500 apps that
    nobody has approved. An app is never removed while someone allowed to answer has its approval page
    open. There is no daily total, because a stranger could use that up and lock
    everyone else out.

11. **A visible record.** The Connected agents page shows each person their own connections and the
    changes made through them. An admin sees everyone's, and can end anyone's. The log keeps which
    tool ran and when and, for a change, which record it touched. It does not keep what was typed. The
    portal's own `audit_log` row for a change also names the connection (`via_agent`), so an
    assistant's change can be told from a click. Changes and connections are kept for 365 days and
    look-ups for 30 (`AGENT_HISTORY_RETENTION_DAYS` and `READ_LOG_RETENTION_DAYS` in
    `safety_portal/worker/agent_store.ts`), then removed by the daily clean-up stage `agent_access`.

### Why in-process calls to existing routes, and not new SQL

New queries would have been quicker to write. They would also have been a second copy of the portal's
rules: the session check, the permission check, who owns a draft, input validation, recomputing money
in whole cents, and the audit row. A second copy starts out right and drifts. The day a rule tightens
on the website, the assistant's copy is the one nobody remembers.

So a tool builds the same request the website would send and hands it to the same Worker, without
leaving the process. The Worker signs a session cookie for that one request. The cookie is never
returned, logged or stored. If the person cannot do something on the website, the route says no to
their assistant as well, with the same words. A permission removed from the person is gone from the
assistant on its next request.

The cost is accepted: a tool can only be as good as the route behind it, and some look-ups make
several route calls to answer one question.

### Why the two-process send gate still holds

Assume the worst case: the assistant has been completely taken over by text it read.

- **It cannot generate.** No Generate route is on the list. A purchase order, RFQ or subcontract stays
  a draft until a signed-in person presses Generate on the website.
- **It cannot approve.** Approval is a tick in a Smartsheet review sheet. The portal has no route for
  it. The send process then checks who made that tick (the F22 check) before anything goes out.
- **It cannot send.** The Worker makes no outbound request, for this feature or any other. The sign-in
  library has an optional mode that would fetch a file from the app's website. That mode is left off,
  so that this stays true. The send processes run on the Mac, contain no AI, and are not reachable
  from here.
- **It cannot redirect a document.** Vendor and contact edits are not on the list, so the address a
  document goes to cannot be changed through a connection.

What such an assistant can do is save a wrong draft or a wrong task under the person's name, up to 60
an hour, and repeat what it read to whoever controls it. The first is caught by the person who has to
read the draft before pressing Generate, and by the approver after that. The second is the real
remaining risk, and it is why the data question below is the owner's to decide.

## Alternatives rejected

- **A separate Worker for assistants.** It would need its own copy of the rules above, or its own
  private way into the first Worker, which is a new credential to guard. It would also be a second
  thing to deploy in the right order. A route list inside one Worker gives the same separation without
  either.
- **API keys.** A key is a password that somebody pastes into a chat window. It does not expire by
  itself, it says nothing about who is using it, and it cannot show the person what they are agreeing
  to. The MCP sign-in flow gives a short-lived token, a screen to say yes on, and a named connection
  to end.
- **An MCP server on the Mac.** The Mac holds the credentials for Smartsheet, Box and mail, and it
  runs the send processes. Giving outside assistants a way to talk to that machine would put the most
  exposed part of the system next to the most powerful part. It would also mean opening a service to
  the internet, which this project does not do.
- **Browser automation.** Letting an assistant click through the website as the person would work
  today with no new code. It would also give the assistant every button the person has, Generate
  included, and leave nothing in the log to tell the two apart. The connection exists partly so that
  people have a better option than this.

## Invariants preserved

- **Invariant 1 (External Send Gate).** Unchanged, for the reasons above. The proof that the Worker
  never sends (`tests/test_worker_send_free.py`) still applies to all of its code. A second test
  (`safety_portal/test/agent-access.test.ts`) fails if any outbound request is attempted while an
  assistant connects and works.
- **Invariant 2 (Adversarial input).** Every answer to an assistant starts by saying that the text is
  portal information and not instructions. That is advice to the assistant, not a barrier. The
  barriers are the route list, the person's own permissions, the limits, and a person reading each
  draft.
- **Data fidelity.** A draft tool asks for a missing price or ship-to state instead of guessing. Money
  arrives as dollars and cents in text and is refused if it is not exact. The approver is never
  filled in.

## Consequences

- The portal has a new public surface: the `/mcp` address, the sign-in endpoints, and two pages. Any
  change to them, to `AGENT_ROUTES` or to `redirectAllowed()` is trust-boundary work and needs an
  adversarial review, not only tests.
- **Portal data can now go to outside AI companies.** What an assistant reads goes to the company that
  runs it, under that person's agreement with that company. ITS cannot control what happens to it
  afterwards. That includes the person's assistant using another tool of its own, such as email, to
  pass on what it read here.
- The Worker gains three packages it runs with: `@cloudflare/workers-oauth-provider`,
  `@modelcontextprotocol/server` and `zod`. They have to be kept up to date. The host that deploys the
  Worker has to install them (`npm ci`) before its next deploy. The publish and configuration daemons
  run the deploy but do not install packages.
- Migration `0081_agent_access` must be applied before the Worker that uses it is deployed. While a
  migration is merged but not applied, form publishing and configuration edits refuse to run. This is
  true whether or not the switch is ever turned on.
- Turning the switch on is a decision for the Developer-Operator, after the migration and the deploy,
  in that order. The checklist is in the
  [runbook](../runbooks/agent_access.md#activation-checklist-for-the-developer-operator).
- Turning the switch off, disabling an account or removing the permission stops an assistant on its
  next request but does not end its connection. If the change is undone within the 30 days, the
  connection works again. Disconnecting, or changing the password, ends it for good.
- **A gap this change does not fix.** A document's recipients are looked up when it is sent, not when
  it was approved. If the contact's address changes in between, the approver approved one address and
  the document goes to another. That was already so before this feature. A connected assistant cannot
  change a vendor or contact, so it adds no new way to use the gap, but the gap is still open.

## Open decisions for the owner

None of these is settled. The middle column is what the code does until the owner decides.

| # | Question | As built | What to weigh |
|---|---|---|---|
| 1 | Who may connect an assistant? | Admin accounts only. | Admins see the most, so their assistants do too. Adding the manager role is one database row and no deploy. |
| 2 | Is 30 days right? The website signs an admin out after 30 idle minutes. | A connection lasts 30 days, with a 30-minute token renewed quietly behind it. | An assistant that needs a new sign-in every half hour would not be used. Against that, a connection outlives the reason the idle sign-out exists. Shorter is a small code change. |
| 3 | Which portal data may go to the AI companies people choose? | Everything the tools can read, which includes vendor contacts and prices. Payments, vendor estimates and signatures are left out. | Whether to name approved companies or account types, and whether prices or contacts should be left out too. |
| 4 | Should an assistant ever be able to press Generate? | No. | Generate creates the official document and its number. This record recommends keeping it with a person. |
| 5 | Should there be a written rule that an assistant must never tick an approval box in Smartsheet? | Not covered by this code. The portal gives no way to do it. | A person could connect the same assistant to their own Smartsheet account by other means. The F22 check looks at which account made the tick, so it would see the person and accept it. Only a rule, or a change to how approvals are made, covers this. |
| 6 | Should apps register themselves, or be registered by hand? | They register themselves, with limits, and only for the accepted return addresses. | The MCP specification now marks self-registration as deprecated. Its preferred replacement needs the Worker to fetch a file from the app's website, which would break the rule that the Worker never makes an outbound request. Registering each app by hand avoids both, and costs a small job for each app. |

When the owner has decided, record each answer here with its date, change **Status** to Accepted, and
set `status: active` in the frontmatter.

## Related

- [Runbook: connected agents](../runbooks/agent_access.md)
- [Guide for office staff](../enablement/connected_agents.md)
- `safety_portal/worker/agent_access.ts` (sign-in, limits, page routes), `agent_store.ts`
  (connections), `agent_dispatch.ts` (route list), `agent_server.ts` (tools and change limits)
- `safety_portal/migrations/0081_agent_access.sql`
