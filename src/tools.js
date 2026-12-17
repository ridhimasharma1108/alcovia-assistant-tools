import {
  ToolError,
  authenticateCaller,
  getAuthorizedStudents,
  normalizeId,
  requireStudentAccess,
} from './auth.js';
import { searchFaqs } from './faqSearch.js';
import { isInWinterBreak, normalizeIsoDate, parseDateTime } from './time.js';

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const MAX_RESCHEDULES_PER_MONTH = 3;

function assertPlainObject(value, label = 'args') {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ToolError('invalid_request', `'${label}' must be a JSON object.`);
  }
}

function rejectUnknownArgs(args, allowedKeys) {
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new ToolError('invalid_request', `Unexpected argument '${key}'.`);
    }
  }
}

function formatSession(session, role, { includeInternalNote = true } = {}) {
  const out = {
    session_id: session.session_id,
    student_id: session.student_id,
    type: session.type,
    mentor_name: session.mentor_name,
    start: session.start,
    duration_min: session.duration_min,
    status: session.status,
    summary: session.summary_for_family ? session.summary_for_family : null,
  };
  if (includeInternalNote && role === 'coach') {
    out.internal_note = session.internal_note ? session.internal_note : null;
  }
  return out;
}

function sessionsOverlap(startA, durMinA, startB, durMinB) {
  const endA = startA + durMinA * 60 * 1000;
  const endB = startB + durMinB * 60 * 1000;
  return startA < endB && startB < endA;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'list_students',
    description:
      'List the students the authenticated caller is permitted to view or act for (self for teen, linked children for parent, assigned students for coach). Optionally filter by a case-insensitive substring of the student name. Always call this first when a parent with multiple children or a coach refers to a student by name instead of student_id.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Optional partial or full student name to filter by (case-insensitive, trimmed). Omit to list all accessible students.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'get_roadmap',
    description:
      "Retrieve a student's personal roadmap of goals and milestones (with statuses: done, in_progress, not_started, and due dates). Returns 'not_found' if the student exists but has no roadmap yet (do not invent milestones) and 'forbidden' if the caller is not linked to that student. Note: roadmaps include an updated_at date and may lag behind recent coach progress notes; check get_progress for newer updates.",
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The canonical student ID (e.g. "ST001"). Obtain via list_students if unknown.',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    description:
      "List mentor sessions for an authorized student, sorted earliest start time first, with all timestamps normalized to Asia/Kolkata (+05:30). Use status='upcoming' for scheduled future sessions, status='past' for sessions before the current time, or omit status to see all sessions (including cancelled ones). Confidential internal mentor notes are never returned to teens or parents (only coaches see internal_note).",
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The canonical student ID (e.g. "ST001").',
        },
        status: {
          type: 'string',
          enum: ['upcoming', 'past'],
          description:
            'Optional filter: "upcoming" (scheduled sessions at or after now), "past" (sessions before now), or omit to return all sessions.',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_progress',
    description:
      "Retrieve dated coach progress log entries for an authorized student, sorted earliest date first. Optional 'from' and 'to' dates (YYYY-MM-DD) are inclusive. Returns an empty entries list when no logs exist in the requested range.",
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The canonical student ID (e.g. "ST012").',
        },
        from: {
          type: 'string',
          description: 'Optional inclusive start date in YYYY-MM-DD format.',
        },
        to: {
          type: 'string',
          description: 'Optional inclusive end date in YYYY-MM-DD format.',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_faqs',
    description:
      'Search Alcovia program FAQs using natural-language keywords or a question. Automatically enforces caller visibility (internal staff FAQs are hidden from teens and parents) and returns only the most recent version of superseded policies. Returns an empty results list when no FAQ answers the query—never guess from unrelated entries.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Non-empty search query or question (e.g. "how long is a mentor session").',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'reschedule_session',
    description:
      'Reschedule an upcoming scheduled session to a new date and time. Enforces real scheduling rules: caller must be authorized for the student; student must not be paused; session must be scheduled and in the future with at least 12 hours notice before both the old and new start times; new_datetime cannot fall during the winter break (Dec 30 to Jan 3); each student may reschedule at most 3 times per month; and neither the student nor the mentor can be double-booked. Appends the action to actions_log.jsonl and updates future list_sessions calls.',
    parameters: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'The session ID to reschedule (e.g. "S005"). Obtain from list_sessions.',
        },
        new_datetime: {
          type: 'string',
          description:
            'New start date and time in ISO-8601 format with timezone offset (e.g. "2026-12-28T17:30:00+05:30"). Date-only strings without a time are rejected.',
        },
      },
      required: ['session_id', 'new_datetime'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_coach',
    description:
      "Create an escalation task for the student's assigned guidance coach (for example mentor changes, schedule issues, wellbeing flags, or program pauses). Caller must be authorized to act for the student. Appends the task to actions_log.jsonl.",
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The canonical student ID (e.g. "ST009").',
        },
        reason: {
          type: 'string',
          description:
            'Short category or reason slug (e.g. "mentor_change", "schedule_conflict", "pause_request", "wellbeing_concern", "program_support").',
        },
        summary: {
          type: 'string',
          description: 'Clear summary of the issue, context, and requested follow-up for the coach.',
        },
      },
      required: ['student_id', 'reason', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_feedback',
    description:
      'Record feedback or a complaint regarding an authorized student experience (such as workshop pacing, mentor fit, or app issues). Appends the entry to actions_log.jsonl.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The canonical student ID (e.g. "ST010").',
        },
        text: {
          type: 'string',
          description: 'Non-empty feedback or complaint text.',
        },
      },
      required: ['student_id', 'text'],
      additionalProperties: false,
    },
  },
];

const HANDLERS = {
  list_students(store, caller, args) {
    rejectUnknownArgs(args, new Set(['name']));
    let students = getAuthorizedStudents(store, caller);

    if (args.name !== undefined && args.name !== null) {
      if (typeof args.name !== 'string') {
        throw new ToolError('invalid_request', "Argument 'name' must be a string.");
      }
      const needle = args.name.trim().toLowerCase();
      if (needle.length > 0) {
        students = students.filter((s) => s.name.toLowerCase().includes(needle));
      }
    }

    students.sort((a, b) => a.student_id.localeCompare(b.student_id));
    return {
      students: students.map((s) => ({
        student_id: s.student_id,
        name: s.name,
        grade: s.grade,
        coach_id: s.coach_id,
        status: s.status,
      })),
    };
  },

  get_roadmap(store, caller, args) {
    rejectUnknownArgs(args, new Set(['student_id']));
    const student = requireStudentAccess(store, caller, args.student_id);
    const roadmap = store.roadmapsByStudentId.get(student.student_id);
    if (!roadmap) {
      throw new ToolError(
        'not_found',
        `No roadmap found for student '${student.student_id}'. Their roadmap may not have been created yet.`
      );
    }
    return {
      student_id: roadmap.student_id,
      updated_at: roadmap.updated_at,
      goals: roadmap.goals,
    };
  },

  list_sessions(store, caller, args) {
    rejectUnknownArgs(args, new Set(['student_id', 'status']));
    const student = requireStudentAccess(store, caller, args.student_id);

    let filterStatus = null;
    if (args.status !== undefined && args.status !== null) {
      if (args.status !== 'upcoming' && args.status !== 'past') {
        throw new ToolError(
          'invalid_request',
          "Argument 'status' must be 'upcoming', 'past', or omitted."
        );
      }
      filterStatus = args.status;
    }

    let list = [...store.sessionsById.values()].filter(
      (s) => s.student_id === student.student_id
    );

    if (filterStatus === 'upcoming') {
      list = list.filter((s) => s.status === 'scheduled' && s.startMs >= store.nowMs);
    } else if (filterStatus === 'past') {
      list = list.filter((s) => s.startMs < store.nowMs);
    }

    list.sort((a, b) => a.startMs - b.startMs);
    return {
      sessions: list.map((s) => formatSession(s, caller.role)),
    };
  },

  get_progress(store, caller, args) {
    rejectUnknownArgs(args, new Set(['student_id', 'from', 'to']));
    const student = requireStudentAccess(store, caller, args.student_id);

    let fromDate = null;
    let toDate = null;

    if (args.from !== undefined && args.from !== null) {
      fromDate = normalizeIsoDate(args.from);
      if (!fromDate) {
        throw new ToolError(
          'invalid_request',
          "Argument 'from' must be a valid calendar date in YYYY-MM-DD format."
        );
      }
    }
    if (args.to !== undefined && args.to !== null) {
      toDate = normalizeIsoDate(args.to);
      if (!toDate) {
        throw new ToolError(
          'invalid_request',
          "Argument 'to' must be a valid calendar date in YYYY-MM-DD format."
        );
      }
    }
    if (fromDate && toDate && fromDate > toDate) {
      throw new ToolError('invalid_request', "Argument 'from' cannot be after 'to'.");
    }

    let entries = store.progressLogs.filter((l) => l.student_id === student.student_id);
    if (fromDate) entries = entries.filter((l) => l.date >= fromDate);
    if (toDate) entries = entries.filter((l) => l.date <= toDate);

    entries.sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.log_id.localeCompare(b.log_id);
    });

    return {
      entries: entries.map((e) => ({
        log_id: e.log_id,
        student_id: e.student_id,
        date: e.date,
        text: e.text,
      })),
    };
  },

  search_faqs(store, caller, args) {
    rejectUnknownArgs(args, new Set(['query']));
    if (typeof args.query !== 'string' || !args.query.trim()) {
      throw new ToolError('invalid_request', "Argument 'query' must be a non-empty string.");
    }
    const results = searchFaqs(store.faqs, caller.role, args.query);
    return { results };
  },

  reschedule_session(store, caller, args) {
    rejectUnknownArgs(args, new Set(['session_id', 'new_datetime']));

    if (typeof args.session_id !== 'string' || !args.session_id.trim()) {
      throw new ToolError('invalid_request', "Argument 'session_id' is required.");
    }
    const sessionId = normalizeId(args.session_id);
    const session = store.sessionsById.get(sessionId);
    if (!session) {
      throw new ToolError('not_found', `Session '${sessionId}' was not found.`);
    }

    // Authorize caller against the session's student before checking state or leaking details
    const student = requireStudentAccess(store, caller, session.student_id);

    if (typeof args.new_datetime !== 'string' || !args.new_datetime.trim()) {
      throw new ToolError(
        'needs_clarification',
        "Argument 'new_datetime' is required (e.g. '2026-12-28T17:30:00+05:30')."
      );
    }

    const parsedNew = parseDateTime(args.new_datetime);
    if (parsedNew.errorKind === 'missing_time') {
      throw new ToolError(
        'needs_clarification',
        'Please provide both a date and a specific time for new_datetime (e.g. 2026-12-28T17:30:00+05:30).'
      );
    }
    if (parsedNew.errorKind) {
      throw new ToolError(
        'invalid_request',
        "Argument 'new_datetime' must be a valid ISO-8601 datetime (e.g. '2026-12-28T17:30:00+05:30')."
      );
    }

    if (student.status === 'paused') {
      throw new ToolError(
        'invalid_request',
        `Cannot reschedule session '${sessionId}' while student '${student.student_id}' has programme status 'paused'.`
      );
    }

    if (session.status !== 'scheduled') {
      throw new ToolError(
        'invalid_request',
        `Only 'scheduled' sessions can be rescheduled; session '${sessionId}' is '${session.status}'.`
      );
    }

    if (session.startMs <= store.nowMs) {
      throw new ToolError(
        'invalid_request',
        `Session '${sessionId}' is in the past and cannot be rescheduled.`
      );
    }

    if (session.startMs - store.nowMs < TWELVE_HOURS_MS) {
      throw new ToolError(
        'invalid_request',
        `Session '${sessionId}' starts in less than 12 hours; rescheduling requires at least 12 hours' notice.`
      );
    }

    if (parsedNew.epochMs <= store.nowMs) {
      throw new ToolError(
        'invalid_request',
        'Cannot reschedule a session to a time in the past.'
      );
    }

    if (parsedNew.epochMs - store.nowMs < TWELVE_HOURS_MS) {
      throw new ToolError(
        'invalid_request',
        'New session time must be at least 12 hours from now.'
      );
    }

    if (parsedNew.epochMs === session.startMs) {
      throw new ToolError(
        'invalid_request',
        'New session time is identical to the current scheduled time.'
      );
    }

    if (isInWinterBreak(parsedNew.dateIst)) {
      throw new ToolError(
        'invalid_request',
        'No sessions can be scheduled during the winter break (30 December to 3 January).'
      );
    }

    const usedReschedules = store.getMonthlyRescheduleCount(
      student.student_id,
      store.nowYearMonth
    );
    if (usedReschedules >= MAX_RESCHEDULES_PER_MONTH) {
      throw new ToolError(
        'invalid_request',
        `Student '${student.student_id}' has already reached the monthly limit of ${MAX_RESCHEDULES_PER_MONTH} rescheduled sessions.`
      );
    }

    // Check student and mentor scheduling conflicts without leaking other students' identities
    for (const other of store.sessionsById.values()) {
      if (other.session_id === session.session_id || other.status !== 'scheduled') continue;
      if (
        !sessionsOverlap(
          parsedNew.epochMs,
          session.duration_min,
          other.startMs,
          other.duration_min
        )
      ) {
        continue;
      }
      if (other.student_id === session.student_id) {
        throw new ToolError(
          'invalid_request',
          `Student '${student.student_id}' already has a scheduled session overlapping that time.`
        );
      }
      if (other.mentor_id === session.mentor_id) {
        throw new ToolError(
          'invalid_request',
          `Mentor ${session.mentor_name} is unavailable at that time due to another scheduled session.`
        );
      }
    }

    const oldStart = session.start;
    session.start = parsedNew.isoIst;
    session.startMs = parsedNew.epochMs;
    store.incrementMonthlyRescheduleCount(student.student_id, store.nowYearMonth);

    store.appendActionLog({
      tool: 'reschedule_session',
      caller_id: caller.callerId,
      role: caller.role,
      session_id: session.session_id,
      student_id: session.student_id,
      old_start: oldStart,
      new_start: session.start,
    });

    return {
      session: formatSession(session, caller.role, { includeInternalNote: false }),
    };
  },

  escalate_to_coach(store, caller, args) {
    rejectUnknownArgs(args, new Set(['student_id', 'reason', 'summary']));
    const student = requireStudentAccess(store, caller, args.student_id);

    if (typeof args.reason !== 'string' || !args.reason.trim()) {
      throw new ToolError('invalid_request', "Argument 'reason' must be a non-empty string.");
    }
    if (typeof args.summary !== 'string' || !args.summary.trim()) {
      throw new ToolError('invalid_request', "Argument 'summary' must be a non-empty string.");
    }

    const reason = args.reason.trim();
    const summary = args.summary.trim();
    const taskId = store.nextTaskId();

    store.appendActionLog({
      tool: 'escalate_to_coach',
      caller_id: caller.callerId,
      role: caller.role,
      task_id: taskId,
      student_id: student.student_id,
      coach_id: student.coach_id,
      reason,
      summary,
    });

    return {
      task: {
        task_id: taskId,
        student_id: student.student_id,
        coach_id: student.coach_id,
        reason,
      },
    };
  },

  log_feedback(store, caller, args) {
    rejectUnknownArgs(args, new Set(['student_id', 'text']));
    const student = requireStudentAccess(store, caller, args.student_id);

    if (typeof args.text !== 'string' || !args.text.trim()) {
      throw new ToolError('invalid_request', "Argument 'text' must be a non-empty string.");
    }

    const text = args.text.trim();
    const feedbackId = store.nextFeedbackId();

    store.appendActionLog({
      tool: 'log_feedback',
      caller_id: caller.callerId,
      role: caller.role,
      feedback_id: feedbackId,
      student_id: student.student_id,
      text,
    });

    return {
      feedback: {
        feedback_id: feedbackId,
        student_id: student.student_id,
      },
    };
  },
};

export function executeTool(store, toolName, body) {
  const handler = HANDLERS[toolName];
  if (!handler) {
    throw new ToolError('not_found', `Unknown tool '${toolName}'.`);
  }

  assertPlainObject(body, 'request body');
  const caller = authenticateCaller(store, body.caller_id, body.role);

  const rawArgs = body.args === undefined || body.args === null ? {} : body.args;
  assertPlainObject(rawArgs, 'args');

  return handler(store, caller, rawArgs);
}
