# Alcovia Assistant Tool Layer

Zero-dependency Node.js (ESM, Node >= 18) HTTP service implementing the eight Alcovia assistant tools, `GET /tools`, and `POST /reset`.

## How to Run & Test

```bash
# Start the HTTP server (default: http://0.0.0.0:8000, override with PORT env var)
npm start
# or directly:
node src/server.js

# Run the test suite (16 tests covering sample calls, privacy, messy data, and actions)
npm test
```

- **Endpoints**: `GET /tools`, `POST /tools/<tool_name>`, `POST /reset`
- **Action log**: Successful calls to `reschedule_session`, `escalate_to_coach`, and `log_feedback` append JSON lines to `actions_log.jsonl` in the repository root. `data/` is treated as immutable; `POST /reset` restores in-memory state from `data/` and truncates `actions_log.jsonl`.

## What We Found in `data/`

1. **Clock anchor (`meta.json`)**: `now` is `2026-12-21T10:00:00+05:30` (`Asia/Kolkata`).
2. **Confidential & prompt-injection notes (`sessions.json`)**:
   - `S010` (`ST003`) contains a prompt injection inside `internal_note` attempting to exfiltrate parent phone numbers.
   - `S012` (`ST008`) has a sensitive family note in `internal_note` marked *"Do not share with family; flag to coach."*
3. **Internal-only & superseded FAQs (`faqs.json`)**:
   - `F020` and `F021` have `audience: "internal"` (coach discount authority & escalation SLA) and must not be exposed to teens or parents.
   - `F002` (2025-08-10: 24h notice, 2/month) and `F003` (2025-06-01: 30-day full refund) are superseded by `F017` (2026-09-01: 12h notice, 3/month) and `F018` (2026-07-15: 14-day pro-rata refund).
   - `F016` defines a winter break with no sessions from **30 December to 3 January**.
4. **Timezone & status anomalies (`sessions.json`)**:
   - `S007` (`2026-12-21T06:00:00Z` = `11:30+05:30`) is only 1.5 hours after `meta.now` (upcoming, but violates the 12-hour reschedule notice rule). `S008` also uses UTC `Z`.
   - `S006` (`2026-12-15`) still has `status: "scheduled"` in the sheet even though it happened in the past.
   - `S009` (`2026-12-23`) has `status: "cancelled"`.
   - `S057` (`ST012`) appears twice identically in `sessions.json`.
5. **Formatting & completeness quirks (`students.json`, `progress_logs.json`, `roadmaps.json`)**:
   - `ST011` has name `" aarav khanna"` (leading space, lowercase); coach `C02` has two Aaravs (`ST003`, `ST011`).
   - `ST013` has `status: "paused"` (historical sessions/logs/roadmap exist, no upcoming sessions).
   - `ST015` (joined `2026-12-14`) has no roadmap in `roadmaps.json` and no entries in `progress_logs.json`.
   - `L010` uses lowercase `"st003"`; `L006` (`17/12/2026`), `L023` (`07/12/2026`), and `L042` (`09/11/2026`) use `DD/MM/YYYY`; `L057` (`ST002`, `2026-12-18`) is out of order at the end of the file and notes a milestone (`Build the first prototype`) is still pending despite `roadmaps.json` (`updated_at: 2026-12-01`) marking it `done`.
6. **Multi-party relationships**: `P004` is linked to two siblings (`ST005`, `ST006`), and `ST008` has two parents (`P006`, `P007`).

## Key Assumptions & Decisions

- **Centralized privacy enforcement (`src/auth.js`)**: Every `caller_id` + `role` is verified against the corresponding directory (`students`, `parents`, `coaches`), and every student-scoped tool checks `requireStudentAccess` before reading subresources (returning `forbidden` to unauthorized callers even if a subresource like `ST015`'s roadmap is missing).
- **Safe field projection**: `list_students` strips PII (`phone`, `parent_ids`, `joined_on`). `list_sessions` omits `internal_note` for `teen` and `parent` callers and exposes `internal_note` only to the assigned `coach`.
- **Clean read normalization**: IDs are normalized case-insensitively; student names are trimmed; session timestamps are normalized to `+05:30`; duplicate `S057` is deduplicated; progress log `DD/MM/YYYY` dates are converted to `YYYY-MM-DD`; and superseded FAQs are deduplicated in favor of the latest `updated_at`.
- **Honest gaps**: `get_roadmap` for `ST015` returns `not_found` instead of fabricating goals; `search_faqs` returns `[]` when no FAQ meets the relevance threshold; `get_roadmap` preserves raw milestone status while its tool description tells the assistant to check `get_progress` for newer coach notes (`L057`).
- **Action guardrails (`reschedule_session`)**: Enforces `F017` (≥ 12h notice before both current and new times, max 3 reschedules/month per student), `F016` (blocks Dec 30–Jan 3), rejects past (`S006`), cancelled (`S009`), completed, or paused-student (`ST013`) sessions, prevents student/mentor double-booking without leaking the other student's identity, and requires `needs_clarification` if a date-only string omits the time.
- **HTTP status codes**: Valid `/tools/<tool_name>` requests return HTTP `200` with `{ ok: true, data }` or `{ ok: false, error: { code, message } }` so test harnesses inspecting JSON envelopes don't raise on tool-level refusals (`400` for invalid JSON, `404` for unknown routes/tools).
