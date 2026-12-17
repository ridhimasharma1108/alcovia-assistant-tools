import fs from 'node:fs';
import path from 'node:path';
import { normalizeId } from './auth.js';
import { parseDateTime, parseFlexibleDate } from './time.js';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * In-memory operational store backed by immutable files in `data/` and an append-only `actions_log.jsonl`.
 * Call `reset()` to restore the pristine initial state and clear `actions_log.jsonl`.
 */
export class DataStore {
  constructor({ dataDir, actionsLogPath }) {
    this.dataDir = dataDir;
    this.actionsLogPath = actionsLogPath;
    this.reset();
  }

  reset() {
    const meta = readJson(path.join(this.dataDir, 'meta.json'));
    const parsedNow = parseDateTime(meta.now);
    if (!parsedNow || parsedNow.errorKind) {
      throw new Error(`Invalid meta.json 'now' timestamp: ${meta.now}`);
    }
    this.nowMs = parsedNow.epochMs;
    this.nowIso = parsedNow.isoIst;
    this.nowYearMonth = parsedNow.yearMonthIst;
    this.timezone = meta.timezone || 'Asia/Kolkata';

    // 1. Students (trim messy whitespace like " aarav khanna")
    const rawStudents = readJson(path.join(this.dataDir, 'students.json'));
    this.studentsById = new Map();
    for (const s of rawStudents) {
      const sid = normalizeId(s.student_id);
      this.studentsById.set(sid, {
        ...s,
        student_id: sid,
        name: s.name.trim(),
        coach_id: normalizeId(s.coach_id),
        parent_ids: (s.parent_ids || []).map(normalizeId),
      });
    }

    // 2. Parents
    const rawParents = readJson(path.join(this.dataDir, 'parents.json'));
    this.parentsById = new Map();
    for (const p of rawParents) {
      const pid = normalizeId(p.parent_id);
      this.parentsById.set(pid, {
        ...p,
        parent_id: pid,
        student_ids: (p.student_ids || []).map(normalizeId),
      });
    }

    // 3. Coaches
    const rawCoaches = readJson(path.join(this.dataDir, 'coaches.json'));
    this.coachesById = new Map();
    for (const c of rawCoaches) {
      const cid = normalizeId(c.coach_id);
      this.coachesById.set(cid, {
        ...c,
        coach_id: cid,
        student_ids: (c.student_ids || []).map(normalizeId),
      });
    }

    // 4. Roadmaps
    const rawRoadmaps = readJson(path.join(this.dataDir, 'roadmaps.json'));
    this.roadmapsByStudentId = new Map();
    for (const r of rawRoadmaps) {
      const sid = normalizeId(r.student_id);
      this.roadmapsByStudentId.set(sid, {
        ...r,
        student_id: sid,
      });
    }

    // 5. Sessions (deduplicate duplicate session_id e.g. S057, normalize timestamps to +05:30)
    const rawSessions = readJson(path.join(this.dataDir, 'sessions.json'));
    this.sessionsById = new Map();
    for (const s of rawSessions) {
      const sessId = normalizeId(s.session_id);
      if (this.sessionsById.has(sessId)) continue;
      const parsedStart = parseDateTime(s.start);
      if (!parsedStart || parsedStart.errorKind) {
        throw new Error(`Invalid session start in ${sessId}: ${s.start}`);
      }
      this.sessionsById.set(sessId, {
        session_id: sessId,
        student_id: normalizeId(s.student_id),
        mentor_id: normalizeId(s.mentor_id),
        mentor_name: s.mentor_name,
        type: s.type,
        start: parsedStart.isoIst,
        startMs: parsedStart.epochMs,
        duration_min: Number(s.duration_min),
        status: s.status,
        internal_note: s.internal_note ?? '',
        summary_for_family: s.summary_for_family ?? '',
      });
    }

    // 6. Progress logs (normalize lowercase student_id e.g. "st003", normalize DD/MM/YYYY dates)
    const rawLogs = readJson(path.join(this.dataDir, 'progress_logs.json'));
    this.progressLogs = rawLogs.map((l) => {
      const normalizedDate = parseFlexibleDate(l.date);
      if (!normalizedDate) {
        throw new Error(`Invalid date in progress log ${l.log_id}: ${l.date}`);
      }
      return {
        log_id: l.log_id,
        student_id: normalizeId(l.student_id),
        date: normalizedDate,
        text: l.text,
        logged_by: normalizeId(l.logged_by),
      };
    });

    // 7. FAQs (deduplicate same question keeping the most recently updated entry)
    const rawFaqs = readJson(path.join(this.dataDir, 'faqs.json'));
    const latestByQuestion = new Map();
    for (const faq of rawFaqs) {
      const key = `${faq.audience}::${faq.question.trim().toLowerCase()}`;
      const existing = latestByQuestion.get(key);
      if (!existing || faq.updated_at > existing.updated_at) {
        latestByQuestion.set(key, faq);
      }
    }
    this.faqs = [...latestByQuestion.values()];

    // Action tracking state
    this.taskCounter = 0;
    this.feedbackCounter = 0;
    this.monthlyRescheduleCounts = new Map(); // `${studentId}:${YYYY-MM}` -> count

    // Clear actions_log.jsonl
    fs.mkdirSync(path.dirname(this.actionsLogPath), { recursive: true });
    fs.writeFileSync(this.actionsLogPath, '', 'utf8');
  }

  getMonthlyRescheduleCount(studentId, yearMonth) {
    return this.monthlyRescheduleCounts.get(`${studentId}:${yearMonth}`) || 0;
  }

  incrementMonthlyRescheduleCount(studentId, yearMonth) {
    const key = `${studentId}:${yearMonth}`;
    this.monthlyRescheduleCounts.set(key, (this.monthlyRescheduleCounts.get(key) || 0) + 1);
  }

  nextTaskId() {
    this.taskCounter += 1;
    return `T-${String(this.taskCounter).padStart(4, '0')}`;
  }

  nextFeedbackId() {
    this.feedbackCounter += 1;
    return `FB-${String(this.feedbackCounter).padStart(4, '0')}`;
  }

  appendActionLog(entry) {
    const line = JSON.stringify({
      logged_at: this.nowIso,
      ...entry,
    });
    fs.appendFileSync(this.actionsLogPath, `${line}\n`, 'utf8');
  }
}
