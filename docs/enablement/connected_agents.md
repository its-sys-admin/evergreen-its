---
type: operations
date: 2026-12-28
status: active
related_prs: []
workstream: safety_portal
tags: [enablement, a8, portal, connected-agents, ai-assistant, office-admin]
---

# Enablement — Connecting Your AI Assistant to the Portal · Op Stds §6/A8

**Audience:** office staff with an **admin** account who already use an AI assistant such as Claude or
ChatGPT. You do not need to know any code. If something goes wrong, the operator's companion is
[the connected agents runbook](../runbooks/agent_access.md).

## What it is

You can connect your own AI assistant to the portal. Then you can ask it things like "Which jobs have
materials still to come?" or "Start a purchase order for the rails on this job". It works **as you**. It
sees what you can see and nothing more, and everything it saves has your name on it.

If there is no **Connected agents** card on your home page, your account does not have this permission,
or the feature is not switched on. Ask the office.

## What it can and cannot do

| It can | It cannot |
|---|---|
| Look up jobs, schedules, materials, hours, people, equipment, tasks, filed forms, vendors, and purchase orders, RFQs and subcontracts with their prices | Generate a document |
| Save a **draft** purchase order, RFQ or subcontract, if you allow it | Approve anything, or send anything to anyone |
| Add a task, hand it to someone, or mark it done or open, if you allow it | Sign or submit a form |
| Change a draft that **you** started | Change a draft that somebody else started, or one that has been generated |
| | Change a vendor or a contact |
| | See payments, vendor estimates or signatures |
| | Cancel or delete anything, or change accounts or settings |

A draft waits until you open it on the website, check it and press **Generate**. After that it goes
through the same approval as any other document.

**Tasks are different. There is no draft step.** When the assistant adds a task or marks one done, the
change shows on the job straight away.

## How to connect

1. In the portal, open **Connected agents** from the home page. Press **Connect an assistant**, then
   **Copy address**. The page shows how long you have: 15 minutes, for one assistant.
2. In your assistant's settings, add a **custom connector** (some apps call it an **MCP server**) and
   paste the address.
3. The assistant opens a portal page called **Connect an assistant**. Sign in to the portal if it asks
   you to.
4. Read the top of the page. It shows what the app calls itself and where the connection goes. If you
   did not just start this yourself, press **Don't connect**. **Never finish a connection from a link that
   somebody sent you.** It would connect their assistant, not yours.
5. Choose **Look things up** or **Look things up and prepare drafts**. If you are not sure, start with
   the first. You can connect again later with the other one.
6. Type your **portal** password and press **Connect**.

You have 10 minutes to answer that page. After that, start again from the assistant.

> **Never type your portal password into the assistant itself.** It belongs on the portal's own page.

If you cannot find the setting, check the assistant's own help.

## Where your information goes

**What the assistant reads goes to the company that runs it.** That can include vendor contacts and
prices. Use only an assistant that the office is happy to share that with. If you do not know which
ones those are, ask before you connect.

The assistant may also be connected to other things of yours, such as email. The portal cannot see or
control what it does there. **Do not ask an assistant to tick an approval box for you in Smartsheet.**
An approval has to be your own.

## Checking its work

- **Read every draft before you press Generate.** Check the vendor, the quantities, the prices and the
  job. An assistant can misread something and still sound sure.
- **Look at "What they changed"** on the Connected agents page now and then. "Purchase order draft 12:
  saved" is the same draft as "Draft #12" in the purchase order list. If an entry says "so check it",
  open that draft or task and look.
- If you see something you did not ask for, press **Disconnect** first, then tell the office.

## Ending a connection

On **Connected agents**, press **Disconnect** and then **Confirm disconnect**. It stops at the
assistant's next request.

A connection also ends by itself 30 days after you made it, when your portal password changes, or when
your account is turned off. It cannot be extended, so just connect again.

**Signing out of the portal does not end it.** If you lose a computer or a phone that has the assistant
on it, disconnect it from another device, or ask any admin to do it for you.

## If it says no

| It says | What to do |
|---|---|
| "Too many requests. Wait a minute." | Wait a minute. |
| "This connection has made 60 changes in the last hour…" | That is the limit. Wait. It can still look things up. |
| "That is too much to return at once." | Ask for less: one job, or one vendor. |
| "The portal isn't expecting an assistant from your account right now." | If somebody sent you the link, close the page and tell the office. If it was you, open **Connected agents**, press **Connect an assistant**, then go back and press **I've done that**. Each press is good for one assistant. |
| "The portal doesn't accept connections from that app." | The portal accepts a short list of apps. Tell the office which one you wanted. |
| "Too many wrong passwords." | Wait 15 minutes, then start again from the assistant. |

## Owner

`@solutionsmith`. Part of the §6 / A8 documentation program. The PDF is made from this file.
