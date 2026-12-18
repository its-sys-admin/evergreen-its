---
type: session_log
date: 2026-12-18
status: closed
related_prs: [211, 212, 213]
workstream: infrastructure
tags: [external-send-gate, send-gates-off, manual-send, verify-cutover, watchdog-check-c, stale-live-state, production-pull]
---

# Session log — 2026-12-17 → 2026-12-18 · All send gates off: making "off" stick, guarding the hand-send commands, and rewriting the docs that said otherwise

The session opened on a verify-before-fix of the 2026-12-17 agent-loop brief and produced PR #210,
the send engine's at-most-once fix. It is still open: it is a send-gate change and Seth's to merge.
The operator then said every send gate had been turned **off** on purpose, because "we do not want
automatic send". An audit of what "off" actually means found three gaps.

- **"Off" did not stick.** A seeder, the cutover check and the watchdog would each push a send
  gate back on or treat it as broken.
- **The hand-send commands bypassed the gate.** `python -m <lane>_send <row_id>` called the
  sender directly: no approval check, no F22, no refusal of a SENDING row and no lane lock. With
  the pollers off, that command is the only way anything is sent.
- **About 90 places in the docs** said a send lane was live, or that approving a row sends it.

The operator asked for those three fixes to be merged, then for main to be pulled onto the
production Mac and checked. All three landed, four-part clean. Production runs `3b72c04` with
nothing newly failing. Two pre-existing production faults found while checking are filed in
`docs/tech_debt.md` by this PR.

## Commits landed

| PR | Merge commit | Purpose |
|---|---|---|
| #211 | `7056bc1` | **Make "off" stick.** The seeder's `progress_send` gate row seeds `false`. VC-03 enrols the five send gates `non_empty`, never `true`. A gated-off send poller writes its Check-C marker before returning, so the watchdog stops calling a deliberately idle daemon dead. VC-04 skips the age check on a send poller whose gate reads off (`SEND_POLLER_GATES`; an unreadable gate counts as ON). `tests/test_send_gate_posture.py` pins every surface, including an AST scan proving the five-poller list is exactly the `DaemonConfig(` bindings. |
| #212 | `c75361d` | **The hand-send commands enforce the poller's gate.** New `send_poll_core.manual_send` / `manual_send_cli`. In order, it refuses an unconfigured lane, takes the lane lock, requires the row to exist, refuses SENDING (its own refusal code, and the only status `--allow-sending-row` can pass), requires an exact PENDING or FAILED status, and requires a ticked box whose ticker F22 verifies. The five lane `main()`s route through it. It does not read `polling_enabled`. Seth-only overrides `--allow-unapproved` / `--allow-sending-row`. Exit codes: 0 sent, 2 refused, 3 kill switch, 1 otherwise. Watchdog Check N no longer says "set PENDING to re-send". The stamp-failure CRITICAL now says to check Sent Items and pick SENT. Runbook section "Sending a row by hand"; tree node `manual_send_refused`. |
| #213 | `3b72c04` | **Docs stop asserting a live send posture.** A finder/verifier workflow over four areas found 92 candidate claims. 2 were dropped as accurate, 90 kept, and 89 rewritten across 36 files, including CLAUDE.md, the READMEs, enablement guides, operations docs, references, runbooks, `tree.yaml`, dashboard registry and brief text, review-sheet column descriptions and seeder Descriptions. The 90th had already been rewritten by #212. Ten enablement sha pins were re-recorded and the guide regenerated. |

Each PR got an adversarial review before merge, and every review finding was fixed on the same
branch (see Decisions). Every control was proven to bite by mutation. Each mutant was injected,
confirmed RED and restored byte-identical:

- **#211:** seeder back to `true`; VC-03 back to `true`; no marker write; marker written before
  the gate check; VC-04 ignoring the map; unreadable-as-off; a wrong map entry; an
  attribute-`'true'` seed; a sixth binder; a gate bypass that reaches `send`.
- **#212:** the pre-review code, run against the post-review tests.

## CI runs — four-part verify (quoted verbatim from `pr-landed-verifier`)

```
PR #211 — four-part verify clean
- state: MERGED
- mergedAt: 2026-12-18T13:59:54Z
- mergeCommit: 7056bc18ed08c27c3e208389ce73c19463de39e4
- main CI on merge commit: SUCCESS (run 50310424238, workflow: ci, event: push)
  - test: success
  - portal: success
  - secrets: success
  - https://github.com/its-sys-admin/evergreen-its/actions/runs/50310424238
```

```
PR #212 — four-part verify clean
- state: MERGED
- mergedAt: 2026-12-18T14:10:43Z
- mergeCommit: c75361d57d98e06152843aa7e6f23c6bae412fde
- main CI on merge commit: SUCCESS (run 50312390783, workflow: ci, event: push)
  - test: success
  - portal: success
  - secrets: success
  - https://github.com/its-sys-admin/evergreen-its/actions/runs/50312390783
```

```
PR #213 — four-part verify clean
- state: MERGED
- mergedAt: 2026-12-18T14:24:35Z
- mergeCommit: 3b72c041e622ea8ee1528461e351e330661d81e9
- main CI on merge commit: SUCCESS (run 50314915332, workflow: ci, event: push)
  - test: success
  - portal: success
  - secrets: success
  - https://github.com/its-sys-admin/evergreen-its/actions/runs/50314915332
```

Local CI-equivalent gate on each PR's final tree, run in its own worktree with a fresh venv. The
same run also passed the quality ratchet, `check_doctrine_drift --strict`, the doc-index,
docs-PDF, runbook-xref, troubleshooting-guide and config-dictionary `--check`s.

| PR | pytest | mypy | ruff |
|---|---|---|---|
| #211 | 5999 passed / 5 skipped / 58 deselected | 0 errors / 515 source files | clean |
| #212 | 6101 passed / 5 skipped / 58 deselected | 0 errors / 516 source files | clean |
| #213 | 6101 passed / 5 skipped / 58 deselected | 0 errors / 516 source files | clean |

Session-log line convention, for the last PR:

- pytest: 6101 passed / 5 skipped / 58 deselected
- mypy: 0 errors / 516 source files
- ruff: clean
- main-branch CI on merge commit: SUCCESS

## Production pull and health check

The production Mac (`itsmacbook@100.68.170.105`, over Tailscale) ran `git pull --ff-only origin
main` from `2f5b5fb` to `3b72c04`. The tree was clean and `pyproject.toml` unchanged, so no venv
refresh was needed. Checks after the pull, all read-only:

- **Daemons.** Every `org.solutionsmith.its.*` job's last exit was 0, except two pre-existing ones.
  `picklist-audit` exits 1 (filed below). The dashboard shows -15 and is still the 2026-08-15
  process, which serves HTTP 200.
- **Send gates.** All five pollers logged `polling_enabled … =False(ITS_Config)` and "polling
  disabled via ITS_Config; exiting cycle" on their first post-pull cycle. All five markers
  refreshed between 06:33 and 06:47 PST; before the pull they had been stuck at Aug 17.
- **Watchdog Check C** was evaluated directly on production rather than waiting for the hourly
  sweep. `_check_scheduled_jobs` was first read and confirmed to have no write or alert side
  effect. Result: `INFO | All 20 tracked scheduled job(s) fresh`. Before the pull it was WARN, 5 of
  20 stale, and the five were exactly the send pollers.
- **Hand-send commands.** All five `python -m <lane>_send --help` exit 0 on production and list the
  new flags.
- **Log errors since the pull.** Only `fieldops_sync`'s material-incidents HTTP 500, which predates
  the pull by a month (filed below).
- **Re-checked at close (13:38 PST, seven hours after the pull).** Still at `3b72c04` with a clean
  tree, and the same two pre-existing launchd exits. The 13:37 hourly watchdog sweep's only WARNs
  are the standing Check A and Check B (Check C fresh, Check N reports no row stuck in SENDING).
  All five send markers are fresh, 13:27–13:36. The only ERROR or CRITICAL lines since the pull
  are 104 `fieldops_sync` ERRORs.

## Decisions made during session

- **A gated-off send poller writes its Check-C marker. It stays in `TRACKED_JOBS`.** The
  alternative was to drop the five from `TRACKED_JOBS` or mark them exempt. That was rejected:
  an unloaded or crashed send daemon would then be invisible. The marker proves the daemon still
  wakes and reads its gate. An *unloaded* send daemon is treated as dark posture and escalates to
  Seth (troubleshooting-tree carve-out).
- **VC-03 requires the send gates to be `non_empty`, not `false`.** Requiring `false` would turn a
  future deliberate re-enable into a cutover failure. `non_empty` still catches a missing or blank
  row, which is the invisible off-switch Check Y exists for.
- **VC-04 counts an unreadable send gate as ON.** A read error therefore makes the poller
  age-checked, never silently exempt. A not-found row counts as off, which matches the poller's own
  default.
- **Exact status allowlist (`dispatch_statuses` = PENDING / FAILED), not a denylist of SENT /
  HELD.** The adversarial review showed the original check let a hand-typed "Sent" (not picked
  from the dropdown) through to a re-send, because the engine's own SENT/HELD skip is an exact
  match. This was the most serious finding of the session.
- **The hand-send command does not read `polling_enabled`.** That gate means "send automatically".
  Refusing when it is off was rejected: with every gate off by the operator's choice, the human
  send path would have disappeared too. The scheduled window is skipped for the same reason.
- **Override records are written only after every other check passes**, immediately before the
  send, followed by a second WARN with the sender's result. Review found the first version logged
  the override WARN before later refusals, leaving records that claimed a send which never
  happened.
- **A row stuck in SENDING is never reset to PENDING.** Watchdog Check N's docstring and WARN
  summary said "set PENDING to re-send", which is exactly the double-send path #210 exists to
  close. #212 rewrote that text. It also changed the stamp-failure CRITICAL from "confirm delivery,
  then mark SENT" to "check Sent Items; if it went, pick SENT from the dropdown", added the
  runbook's "A row stuck in SENDING" paragraph and extended the tree's `send_stuck_sending`
  resolution. All four now say: check Sent Items. If the email went, pick SENT from the dropdown.
  If not, Seth re-sends with `--allow-sending-row`.
- **The order was step 2, then 3, then 1 (#211 → #212 → #213),** so the docs PR described code
  already on main. Once #211 landed, #212 needed main merged into its branch. The
  `progress_send.md` and `manifest.yaml` conflicts were resolved by hand, then the generated
  artifacts were rebuilt and the shas re-recorded.
- **#210 was left untouched.** The operator named steps one through three only, and #210 is a
  send-gate change whose merge belongs to Seth. It now conflicts with main in 11 files.
- **The dashboard restart was not retried over SSH.** `launchctl kickstart -k
  gui/$(id -u)/org.solutionsmith.its.dashboard` hung over plain SSH and the process did not
  change. DASH-12 or a GUI-session Terminal is the sanctioned path.

## Open items handed off

- **PR #210 (send-engine at-most-once) — Seth.** It is open and now conflicts with main in 11
  files: CLAUDE.md, `docs/enablement/manifest.yaml`, `safety_reports_guide.md`,
  `escalation_matrix.md`, `glossary.md`, `safety_weekly_send.md`, `tree.yaml`,
  `troubleshooting_guide.md`, `node_briefs.py`, `weekly_send.py` and `watchdog.py`. Update it with
  a regular merge of main into the branch, not a force push. Its SENDING guidance should then name
  `--allow-sending-row` from #212.
- **Dashboard restart — Seth or operator.** The production dashboard still runs the Aug 15
  process, so #212/#213's node-brief and registry text is not visible until it restarts. Use the
  dashboard's own restart action (DASH-12) or `launchctl kickstart -k` from a screen-shared
  Terminal. Verify with `/healthz` afterwards.
- **Material Incidents ledger dark since 2026-11-17 — Seth.** Filed in `docs/tech_debt.md`
  `[OPEN 2026-12-18, high]`. Every `fieldops_sync` cycle gets a 500 from the incidents route,
  573 of 573 cycles on 12-17, and it never escalates past ERROR. It is undiagnosed.
- **`ITS_Errors` Workstream picklist drift.** Filed in `docs/tech_debt.md`
  `[OPEN 2026-12-18, low]`. The live column lacks `field_ops` and the weekly audit has exited 1 on
  every run since at least 2026-08-16. The fix is one option-list edit.
- **Production launchd calendar jobs fire on Eastern time — Seth.** Filed in `docs/tech_debt.md`
  `[OPEN 2026-12-18, medium]`; found while fact-checking this log. The host clock is
  `America/Los_Angeles`, but it has not rebooted since 2026-07-31 (Eastern siting). The Friday
  14:00 safety compile has started at 19:00Z, which is 11:00 PST, on each of the last three
  Fridays. `progress-generate` and `picklist-audit` are offset the same way. **Do not reboot to
  "fix" it before deciding** which 14:00 is intended: a reboot moves both Friday compiles three
  hours later.
- **Standing watchdog WARNs, unchanged by this work** (13:37 PST sweep). Check A has 69
  review-queue items past 2× SLA. Check B has 85 open CRITICALs in `ITS_Errors`.
- **Blueprint, flag-only. Not edited here, because the blueprint is the planning layer's.** Three
  claims the #213 sweep found still read as a live send posture:
  - `references/claude-code-info-gap.md:1286` records `rfq_send.polling_enabled` reading `true`
    (a 2026-07-21 correction). Suggested addendum: "Superseded 2026-12-17: the operator turned all
    five send gates off ('no automatic send'). Read ITS_Config for live state."
  - `workstreams/safety-portal/brief.md:255` lists `safety_reports.weekly_send.polling_enabled`
    as default `true`. The poller's code default is `False`, and since #211 every send-gate seed is
    `false` (`test_every_send_gate_seed_is_false`).
    Suggested: describe the gate's meaning and point at ITS_Config instead of naming a value.
  - `workstreams/progress-reporting/mission.md:14` was flagged by the same sweep. Re-read it before
    editing; this log does not quote it.
- **Worktree cleanup — operator.** Force-removal is hook-blocked inside Claude Code. After this
  PR merges, remove `~/its-gates-off`, `~/its-manual-send`, `~/its-gates-docs` and
  `~/its-session-log`, then delete their branches with `git update-ref -d refs/heads/<branch>`
  once each PR reads MERGED. Keep `~/its-agent-loop`, because #210 is open. `~/its-sendfix` on the
  production Mac is from the 12-17 #210 verification and is also the operator's to remove.

## What was NOT touched

- **No send gate was flipped** and no `ITS_Config` value was written. No row was sent, approved
  or re-stamped. No live smoke, no `pytest -m integration`.
- **PR #210** was neither updated, rebased nor merged.
- **The blueprint repo:** flags above only.
- **Cloudflare:** no Worker deploy, no D1 migration, no `--remote` query. The material-incidents
  500 was diagnosed only as far as the Mac's own logs go.
- **Keychain and secrets:** none read.
- **Production:** `git pull --ff-only` plus read-only checks only. No launchd job was loaded,
  unloaded or restarted. The one restart attempted, the dashboard kickstart, did not take effect.
- **The live `~/its` tree on either Mac** got no hand edits. Production changed only by the
  fast-forward pull. All code work ran in per-task worktrees with fresh venvs.

## Incidents during the session

- **The dashboard kickstart hung over SSH** and was stopped. The dashboard stayed PID 3677 and
  kept serving.
- **SSH to production dropped for about 10–15 minutes** right afterwards. Tailscale-layer pings
  (disco, TSMP) answered while OS ping and TCP from the dev Mac failed, and the dev Mac's
  `tailscale netcheck` reported a gateway and self-IP change. It recovered without intervention.
  Production itself stayed up: its `fieldops_sync` log has no gap longer than 5 minutes between
  cycle starts anywhere in 2026-12-18.

## Lessons captured to memory

- `decision_send-gates-off-no-automatic-send.md` now records that "off" sticks (#211), that the
  hand-send command is the only send path and is guarded (#212), and that a stuck SENDING row is
  never reset to PENDING.
- `project_send-engine-at-most-once-2026-12-17.md`: #210 conflicts with main in 11 files.
  Update it by merge, never force-push, and only when Seth asks.
- `reference_dashboard-registry-restart-required.md`: `launchctl kickstart -k` on the dashboard
  hangs over plain SSH. Use DASH-12 or a GUI session.
- `project_production-host-migration-2026-07-26.md`: the 2026-12-18 transient SSH outage pattern
  (Tailscale pings up, OS path down, self-recovers), and that production was pulled by hand to
  `3b72c04`.
