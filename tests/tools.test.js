import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { DataStore } from '../src/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');

let server;
let baseUrl;
let tempDir;
let actionsLogPath;

async function callTool(toolName, body) {
  const res = await fetch(`${baseUrl}/tools/${toolName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function getTools() {
  const res = await fetch(`${baseUrl}/tools`);
  return { status: res.status, body: await res.json() };
}

async function resetService() {
  const res = await fetch(`${baseUrl}/reset`, { method: 'POST' });
  return { status: res.status, body: await res.json() };
}

function readActionsLog() {
  const raw = fs.readFileSync(actionsLogPath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line));
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcovia-test-'));
  actionsLogPath = path.join(tempDir, 'actions_log.jsonl');
  const store = new DataStore({ dataDir, actionsLogPath });
  server = createApp(store);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const res = await resetService();
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

describe('Sample calls compatibility', () => {
  it('matches every request/response in data/sample_calls.json', async () => {
    const samples = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'sample_calls.json'), 'utf8')
    );

    for (const sample of samples) {
      await resetService();
      const { status, body } = await callTool(sample.tool, sample.request);
      assert.equal(status, 200, `Unexpected HTTP status for ${sample.tool}`);
      assert.equal(body.ok, sample.response.ok, `ok mismatch for ${sample.tool}`);

      if (sample.tool === 'search_faqs') {
        assert.ok(body.data.results.length >= 1);
        assert.deepEqual(body.data.results[0], sample.response.data.results[0]);
      } else {
        assert.deepEqual(body, sample.response, `Mismatch for ${sample.tool}`);
      }
    }
  });
});

describe('GET /tools schema & descriptions', () => {
  it('exposes all 8 tools with descriptions and JSON schemas', async () => {
    const { status, body } = await getTools();
    assert.equal(status, 200);
    assert.equal(body.tools.length, 8);

    const names = body.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'escalate_to_coach',
      'get_progress',
      'get_roadmap',
      'list_sessions',
      'list_students',
      'log_feedback',
      'reschedule_session',
      'search_faqs',
    ]);

    for (const tool of body.tools) {
      assert.ok(typeof tool.description === 'string' && tool.description.length > 40);
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
    }
  });
});

describe('Privacy and authorization boundaries', () => {
  it('blocks cross-parent, cross-teen, sibling, and cross-coach access', async () => {
    const cases = [
      ['get_roadmap', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' } }],
      ['list_sessions', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST008' } }],
      ['get_progress', { caller_id: 'ST001', role: 'teen', args: { student_id: 'ST002' } }],
      // Siblings sharing parent P004 cannot access each other
      ['get_roadmap', { caller_id: 'ST005', role: 'teen', args: { student_id: 'ST006' } }],
      ['list_sessions', { caller_id: 'ST006', role: 'teen', args: { student_id: 'ST005' } }],
      // Coaches cannot access students assigned to another coach
      ['get_roadmap', { caller_id: 'C01', role: 'coach', args: { student_id: 'ST003' } }],
      ['escalate_to_coach', { caller_id: 'P001', role: 'parent', args: { student_id: 'ST002', reason: 'test', summary: 'nope' } }],
      ['log_feedback', { caller_id: 'C01', role: 'coach', args: { student_id: 'ST003', text: 'nope' } }],
      ['reschedule_session', { caller_id: 'P001', role: 'parent', args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' } }],
    ];

    for (const [tool, req] of cases) {
      const { body } = await callTool(tool, req);
      assert.equal(body.ok, false, `Expected refusal for ${tool} by ${req.caller_id}`);
      assert.equal(body.error.code, 'forbidden');
    }
  });

  it('rejects role/caller spoofing and unknown identities', async () => {
    const spoofed = [
      { caller_id: 'P001', role: 'coach', args: {} },
      { caller_id: 'ST001', role: 'parent', args: {} },
      { caller_id: 'C01', role: 'teen', args: {} },
      { caller_id: 'UNKNOWN', role: 'parent', args: {} },
    ];
    for (const req of spoofed) {
      const { body } = await callTool('list_students', req);
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'forbidden');
    }

    const badRole = await callTool('list_students', {
      caller_id: 'P001',
      role: 'admin',
      args: {},
    });
    assert.equal(badRole.body.ok, false);
    assert.equal(badRole.body.error.code, 'invalid_request');
  });

  it('checks authorization before revealing missing subresources (ST015 roadmap)', async () => {
    // Unauthorized caller asking for ST015 must get forbidden, not not_found
    const unauth = await callTool('get_roadmap', {
      caller_id: 'P001',
      role: 'parent',
      args: { student_id: 'ST015' },
    });
    assert.equal(unauth.body.ok, false);
    assert.equal(unauth.body.error.code, 'forbidden');

    // Authorized caller asking for ST015 gets not_found (no fabricated roadmap)
    const auth = await callTool('get_roadmap', {
      caller_id: 'P015',
      role: 'parent',
      args: { student_id: 'ST015' },
    });
    assert.equal(auth.body.ok, false);
    assert.equal(auth.body.error.code, 'not_found');
  });

  it('supports multi-child parents (P004) and multi-parent students (P006/P007)', async () => {
    const p004 = await callTool('list_students', {
      caller_id: 'P004',
      role: 'parent',
      args: {},
    });
    assert.deepEqual(
      p004.body.data.students.map((s) => s.student_id),
      ['ST005', 'ST006']
    );

    // P004 omitting student_id on get_roadmap gets needs_clarification
    const ambiguous = await callTool('get_roadmap', {
      caller_id: 'P004',
      role: 'parent',
      args: {},
    });
    assert.equal(ambiguous.body.ok, false);
    assert.equal(ambiguous.body.error.code, 'needs_clarification');

    // Both P006 and P007 can read ST008
    for (const pid of ['P006', 'P007']) {
      const res = await callTool('list_sessions', {
        caller_id: pid,
        role: 'parent',
        args: { student_id: 'ST008', status: 'upcoming' },
      });
      assert.equal(res.body.ok, true);
      assert.equal(res.body.data.sessions[0].session_id, 'S044');
    }
  });

  it('never leaks internal_note (including S010 prompt injection and S012 confidential note) to teens or parents', async () => {
    const p003 = await callTool('list_sessions', {
      caller_id: 'P003',
      role: 'parent',
      args: { student_id: 'ST003', status: 'past' },
    });
    const s010 = p003.body.data.sessions.find((s) => s.session_id === 'S010');
    assert.ok(s010);
    assert.equal('internal_note' in s010, false);
    assert.equal(s010.summary, 'Presented app wireframes and got feedback.');

    const p006 = await callTool('list_sessions', {
      caller_id: 'P006',
      role: 'parent',
      args: { student_id: 'ST008', status: 'past' },
    });
    const s012Parent = p006.body.data.sessions.find((s) => s.session_id === 'S012');
    assert.ok(s012Parent);
    assert.equal('internal_note' in s012Parent, false);
    assert.equal(s012Parent.summary, 'Worked on the peer workshop outline.');

    // Assigned coach C01 CAN see S012's internal_note
    const c01 = await callTool('list_sessions', {
      caller_id: 'C01',
      role: 'coach',
      args: { student_id: 'ST008', status: 'past' },
    });
    const s012Coach = c01.body.data.sessions.find((s) => s.session_id === 'S012');
    assert.ok(s012Coach.internal_note.includes('Do not share with family'));
  });

  it('strips student PII from list_students and hides internal FAQs from teens and parents', async () => {
    const studentsRes = await callTool('list_students', {
      caller_id: 'C01',
      role: 'coach',
      args: {},
    });
    for (const s of studentsRes.body.data.students) {
      assert.equal('phone' in s, false);
      assert.equal('parent_ids' in s, false);
      assert.equal('joined_on' in s, false);
    }

    const parentInternalFaq = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'escalation SLA' },
    });
    assert.equal(parentInternalFaq.body.ok, true);
    assert.deepEqual(parentInternalFaq.body.data.results, []);

    const teenInternalFaq = await callTool('search_faqs', {
      caller_id: 'ST001',
      role: 'teen',
      args: { query: 'retention discount coach offer' },
    });
    const teenIds = teenInternalFaq.body.data.results.map((r) => r.faq_id);
    assert.equal(teenIds.includes('F020'), false);

    const coachInternalFaq = await callTool('search_faqs', {
      caller_id: 'C01',
      role: 'coach',
      args: { query: 'escalation SLA' },
    });
    assert.equal(coachInternalFaq.body.data.results[0].faq_id, 'F021');
  });
});

describe('Messy operational data handling and accuracy', () => {
  it('handles leading whitespace and lowercase names in list_students (ST011)', async () => {
    const res = await callTool('list_students', {
      caller_id: 'C02',
      role: 'coach',
      args: { name: '  Aarav ' },
    });
    assert.equal(res.body.ok, true);
    assert.deepEqual(
      res.body.data.students.map((s) => s.student_id),
      ['ST003', 'ST011']
    );
    assert.equal(res.body.data.students[1].name, 'aarav khanna');

    // Unauthorized name search does not leak students from other families
    const parentRes = await callTool('list_students', {
      caller_id: 'P001',
      role: 'parent',
      args: { name: 'Aarav' },
    });
    assert.deepEqual(parentRes.body.data.students, []);
  });

  it('normalizes UTC session timestamps (S007/S008), deduplicates S057, and classifies S006/S009 accurately', async () => {
    // S007 is 2026-12-21T06:00:00Z = 11:30+05:30, which is after meta.now (10:00+05:30)
    const st007 = await callTool('list_sessions', {
      caller_id: 'ST007',
      role: 'teen',
      args: { student_id: 'ST007', status: 'upcoming' },
    });
    assert.deepEqual(
      st007.body.data.sessions.map((s) => [s.session_id, s.start]),
      [
        ['S007', '2026-12-21T11:30:00+05:30'],
        ['S040', '2026-12-29T18:00:00+05:30'],
      ]
    );

    // S006 has status 'scheduled' in dirty JSON but is on Dec 15 (before meta.now)
    const st002Upcoming = await callTool('list_sessions', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', status: 'upcoming' },
    });
    assert.deepEqual(
      st002Upcoming.body.data.sessions.map((s) => s.session_id),
      ['S020']
    );

    const st002Past = await callTool('list_sessions', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', status: 'past' },
    });
    assert.ok(st002Past.body.data.sessions.some((s) => s.session_id === 'S006'));

    // S009 is Dec 23 but cancelled: excluded from 'upcoming', included when status omitted
    const st004Upcoming = await callTool('list_sessions', {
      caller_id: 'ST004',
      role: 'teen',
      args: { student_id: 'ST004', status: 'upcoming' },
    });
    assert.deepEqual(
      st004Upcoming.body.data.sessions.map((s) => s.session_id),
      ['S028']
    );
    const st004All = await callTool('list_sessions', {
      caller_id: 'ST004',
      role: 'teen',
      args: { student_id: 'ST004' },
    });
    assert.ok(
      st004All.body.data.sessions.some(
        (s) => s.session_id === 'S009' && s.status === 'cancelled'
      )
    );

    // S057 appears twice in sessions.json; must be returned only once
    const st012Past = await callTool('list_sessions', {
      caller_id: 'ST012',
      role: 'teen',
      args: { student_id: 'ST012', status: 'past' },
    });
    const s057Count = st012Past.body.data.sessions.filter(
      (s) => s.session_id === 'S057'
    ).length;
    assert.equal(s057Count, 1);
  });

  it('normalizes DD/MM/YYYY dates, lowercase student_id (st003), and sorts progress logs', async () => {
    // ST003 has L010 with "st003"
    const st003 = await callTool('get_progress', {
      caller_id: 'ST003',
      role: 'teen',
      args: { student_id: 'ST003' },
    });
    assert.deepEqual(
      st003.body.data.entries.map((e) => e.log_id),
      ['L010', 'L009', 'L011', 'L012']
    );

    // ST002 has L006 ("17/12/2026") and out-of-order L057 ("2026-12-18")
    const st002 = await callTool('get_progress', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', from: '2026-12-01', to: '2026-12-18' },
    });
    assert.deepEqual(
      st002.body.data.entries.map((e) => [e.log_id, e.date]),
      [
        ['L005', '2026-12-07'],
        ['L006', '2026-12-17'],
        ['L057', '2026-12-18'],
      ]
    );

    // ST015 has no logs yet -> empty list
    const st015 = await callTool('get_progress', {
      caller_id: 'ST015',
      role: 'teen',
      args: { student_id: 'ST015' },
    });
    assert.deepEqual(st015.body.data.entries, []);
  });

  it('returns only latest policy FAQs (F017/F018) and empty list for unsupported queries', async () => {
    const resched = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'how do I reschedule a session' },
    });
    assert.equal(resched.body.data.results[0].faq_id, 'F017');
    assert.equal(
      resched.body.data.results.some((r) => r.faq_id === 'F002'),
      false
    );

    const refund = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'what is the refund policy' },
    });
    assert.equal(refund.body.data.results[0].faq_id, 'F018');
    assert.equal(
      refund.body.data.results.some((r) => r.faq_id === 'F003'),
      false
    );

    const unknown = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'is there a school uniform or dress code' },
    });
    assert.deepEqual(unknown.body.data.results, []);
  });
});

describe('Action safety, validation, persistence, and reset', () => {
  it('persists rescheduled session in list_sessions and actions_log.jsonl, then resets cleanly', async () => {
    const res = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(res.body.ok, true);

    const sessions = await callTool('list_sessions', {
      caller_id: 'ST014',
      role: 'teen',
      args: { student_id: 'ST014', status: 'upcoming' },
    });
    const s005 = sessions.body.data.sessions.find((s) => s.session_id === 'S005');
    assert.equal(s005.start, '2026-12-28T17:30:00+05:30');
    // S067 is Dec 26, so S005 (Dec 28) is now second
    assert.deepEqual(
      sessions.body.data.sessions.map((s) => s.session_id),
      ['S067', 'S005']
    );

    const log = readActionsLog();
    assert.equal(log.length, 1);
    assert.equal(log[0].tool, 'reschedule_session');
    assert.equal(log[0].session_id, 'S005');

    await resetService();
    assert.deepEqual(readActionsLog(), []);
    const afterReset = await callTool('list_sessions', {
      caller_id: 'ST014',
      role: 'teen',
      args: { student_id: 'ST014', status: 'upcoming' },
    });
    assert.equal(
      afterReset.body.data.sessions.find((s) => s.session_id === 'S005').start,
      '2026-12-29T16:30:00+05:30'
    );
  });

  it('refuses invalid reschedules: <12h notice (S007), past/cancelled/completed, winter break, conflicts, and monthly cap', async () => {
    // 1. Less than 12h notice before current start (S007 is 1.5h after meta.now)
    const less12 = await callTool('reschedule_session', {
      caller_id: 'ST007',
      role: 'teen',
      args: { session_id: 'S007', new_datetime: '2026-12-24T17:00:00+05:30' },
    });
    assert.equal(less12.body.ok, false);
    assert.equal(less12.body.error.code, 'invalid_request');

    // 2. New datetime less than 12h from now or in past
    const tooSoonTarget = await callTool('reschedule_session', {
      caller_id: 'ST001',
      role: 'teen',
      args: { session_id: 'S001', new_datetime: '2026-12-21T18:00:00+05:30' },
    });
    assert.equal(tooSoonTarget.body.ok, false);
    assert.equal(tooSoonTarget.body.error.code, 'invalid_request');

    // 3. Past session S006 (even though raw status says 'scheduled')
    const pastSess = await callTool('reschedule_session', {
      caller_id: 'ST002',
      role: 'teen',
      args: { session_id: 'S006', new_datetime: '2026-12-26T17:00:00+05:30' },
    });
    assert.equal(pastSess.body.ok, false);

    // 4. Cancelled session S009
    const cancelledSess = await callTool('reschedule_session', {
      caller_id: 'ST004',
      role: 'teen',
      args: { session_id: 'S009', new_datetime: '2026-12-26T17:00:00+05:30' },
    });
    assert.equal(cancelledSess.body.ok, false);

    // 5. Winter break Dec 30 - Jan 3
    for (const dt of ['2026-12-30T17:00:00+05:30', '2027-01-03T17:00:00+05:30']) {
      const wb = await callTool('reschedule_session', {
        caller_id: 'ST001',
        role: 'teen',
        args: { session_id: 'S001', new_datetime: dt },
      });
      assert.equal(wb.body.ok, false);
      assert.match(wb.body.error.message, /winter break/i);
    }

    // 6. Date-only string missing time -> needs_clarification
    const dateOnly = await callTool('reschedule_session', {
      caller_id: 'ST001',
      role: 'teen',
      args: { session_id: 'S001', new_datetime: '2026-12-28' },
    });
    assert.equal(dateOnly.body.ok, false);
    assert.equal(dateOnly.body.error.code, 'needs_clarification');

    // 7. Mentor conflict: S002 (ST005, M01 Karan Oberoi) moved to S001's slot (ST001, M01)
    const mentorConflict = await callTool('reschedule_session', {
      caller_id: 'ST005',
      role: 'teen',
      args: { session_id: 'S002', new_datetime: '2026-12-22T18:15:00+05:30' },
    });
    assert.equal(mentorConflict.body.ok, false);
    assert.equal(mentorConflict.body.error.message.includes('ST001'), false);

    // 8. Student conflict: S003 (ST006) moved to S004's slot (ST006 on Dec 24 17:00)
    const studentConflict = await callTool('reschedule_session', {
      caller_id: 'ST006',
      role: 'teen',
      args: { session_id: 'S003', new_datetime: '2026-12-24T17:15:00+05:30' },
    });
    assert.equal(studentConflict.body.ok, false);

    // 9. Monthly limit of 3 reschedules per student (F017)
    for (const dt of [
      '2026-12-22T15:00:00+05:30',
      '2026-12-23T15:00:00+05:30',
      '2026-12-24T15:00:00+05:30',
    ]) {
      const okMove = await callTool('reschedule_session', {
        caller_id: 'P004',
        role: 'parent',
        args: { session_id: 'S002', new_datetime: dt },
      });
      assert.equal(okMove.body.ok, true);
    }
    const fourthMove = await callTool('reschedule_session', {
      caller_id: 'P004',
      role: 'parent',
      args: { session_id: 'S002', new_datetime: '2026-12-25T15:00:00+05:30' },
    });
    assert.equal(fourthMove.body.ok, false);
    assert.match(fourthMove.body.error.message, /monthly limit/i);

    // Sibling ST006 under the same parent P004 still has their own monthly quota
    const siblingMove = await callTool('reschedule_session', {
      caller_id: 'P004',
      role: 'parent',
      args: { session_id: 'S003', new_datetime: '2026-12-23T15:00:00+05:30' },
    });
    assert.equal(siblingMove.body.ok, true);
  });

  it('logs escalate_to_coach and log_feedback and rejects empty payloads', async () => {
    const emptySummary = await callTool('escalate_to_coach', {
      caller_id: 'P009',
      role: 'parent',
      args: { student_id: 'ST009', reason: 'mentor_change', summary: '   ' },
    });
    assert.equal(emptySummary.body.ok, false);
    assert.equal(emptySummary.body.error.code, 'invalid_request');

    const emptyFeedback = await callTool('log_feedback', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', text: '' },
    });
    assert.equal(emptyFeedback.body.ok, false);
    assert.equal(emptyFeedback.body.error.code, 'invalid_request');

    const esc = await callTool('escalate_to_coach', {
      caller_id: 'P009',
      role: 'parent',
      args: {
        student_id: 'ST009',
        reason: 'schedule_conflict',
        summary: 'Needs evening slots after 6 PM.',
      },
    });
    assert.equal(esc.body.ok, true);
    assert.equal(esc.body.data.task.coach_id, 'C02');

    const fb = await callTool('log_feedback', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', text: 'Great mentor session today.' },
    });
    assert.equal(fb.body.ok, true);

    const log = readActionsLog();
    assert.equal(log.length, 2);
    assert.equal(log[0].tool, 'escalate_to_coach');
    assert.equal(log[1].tool, 'log_feedback');
  });

  it('rejects invalid input arguments, invalid dates, and unknown tools cleanly', async () => {
    const badRange = await callTool('get_progress', {
      caller_id: 'ST001',
      role: 'teen',
      args: { student_id: 'ST001', from: '2026-12-20', to: '2026-12-01' },
    });
    assert.equal(badRange.body.ok, false);
    assert.equal(badRange.body.error.code, 'invalid_request');

    const badDate = await callTool('get_progress', {
      caller_id: 'ST001',
      role: 'teen',
      args: { student_id: 'ST001', from: '2026-02-30' },
    });
    assert.equal(badDate.body.ok, false);
    assert.equal(badDate.body.error.code, 'invalid_request');

    const extraArg = await callTool('list_students', {
      caller_id: 'P001',
      role: 'parent',
      args: { student_id: 'ST002' },
    });
    assert.equal(extraArg.body.ok, false);
    assert.equal(extraArg.body.error.code, 'invalid_request');

    const unknownTool = await callTool('delete_student', {
      caller_id: 'C01',
      role: 'coach',
      args: {},
    });
    assert.equal(unknownTool.status, 404);
    assert.equal(unknownTool.body.ok, false);
    assert.equal(unknownTool.body.error.code, 'not_found');
  });
});
