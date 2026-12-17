export const VALID_ROLES = new Set(['teen', 'parent', 'coach']);
export const VALID_ERROR_CODES = new Set([
  'forbidden',
  'not_found',
  'invalid_request',
  'needs_clarification',
]);

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = VALID_ERROR_CODES.has(code) ? code : 'invalid_request';
  }
}

export function normalizeId(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/**
 * Validate caller_id and role against the loaded directory of teens, parents, and coaches.
 * Returns normalized { callerId, role } or throws ToolError.
 */
export function authenticateCaller(store, callerIdRaw, roleRaw) {
  if (typeof roleRaw !== 'string' || !VALID_ROLES.has(roleRaw)) {
    throw new ToolError(
      'invalid_request',
      "Field 'role' is required and must be one of: teen, parent, coach."
    );
  }
  if (typeof callerIdRaw !== 'string' || !callerIdRaw.trim()) {
    throw new ToolError('invalid_request', "Field 'caller_id' must be a non-empty string.");
  }

  const callerId = normalizeId(callerIdRaw);
  const role = roleRaw;

  if (role === 'teen' && !store.studentsById.has(callerId)) {
    throw new ToolError('forbidden', `Caller '${callerId}' is not a valid teen account.`);
  }
  if (role === 'parent' && !store.parentsById.has(callerId)) {
    throw new ToolError('forbidden', `Caller '${callerId}' is not a valid parent account.`);
  }
  if (role === 'coach' && !store.coachesById.has(callerId)) {
    throw new ToolError('forbidden', `Caller '${callerId}' is not a valid coach account.`);
  }

  return { callerId, role };
}

/**
 * Return the list of student records the authenticated caller is permitted to act for.
 */
export function getAuthorizedStudents(store, caller) {
  if (caller.role === 'teen') {
    const stu = store.studentsById.get(caller.callerId);
    return stu ? [stu] : [];
  }
  if (caller.role === 'parent') {
    const parent = store.parentsById.get(caller.callerId);
    if (!parent) return [];
    return parent.student_ids
      .map((sid) => store.studentsById.get(sid))
      .filter(Boolean);
  }
  if (caller.role === 'coach') {
    const coach = store.coachesById.get(caller.callerId);
    if (!coach) return [];
    return coach.student_ids
      .map((sid) => store.studentsById.get(sid))
      .filter(Boolean);
  }
  return [];
}

/**
 * Enforce that a student exists AND the caller is authorized to access/act for them.
 * Returns the canonical student record or throws ToolError('not_found' | 'forbidden').
 */
export function requireStudentAccess(store, caller, studentIdRaw) {
  if (typeof studentIdRaw !== 'string' || !studentIdRaw.trim()) {
    const authorized = getAuthorizedStudents(store, caller);
    if (authorized.length > 1) {
      throw new ToolError(
        'needs_clarification',
        'Multiple students are linked to your account. Call list_students and specify student_id.'
      );
    }
    throw new ToolError('invalid_request', "Argument 'student_id' is required.");
  }

  const studentId = normalizeId(studentIdRaw);
  const student = store.studentsById.get(studentId);
  if (!student) {
    throw new ToolError('not_found', `Student '${studentId}' was not found.`);
  }

  if (!canAccessStudent(store, caller, student)) {
    throw new ToolError(
      'forbidden',
      `Caller '${caller.callerId}' (${caller.role}) is not allowed to access student '${studentId}'.`
    );
  }

  return student;
}

export function canAccessStudent(store, caller, student) {
  if (caller.role === 'teen') {
    return student.student_id === caller.callerId;
  }
  if (caller.role === 'parent') {
    const parent = store.parentsById.get(caller.callerId);
    return Boolean(
      parent &&
        parent.student_ids.includes(student.student_id) &&
        student.parent_ids.includes(caller.callerId)
    );
  }
  if (caller.role === 'coach') {
    const coach = store.coachesById.get(caller.callerId);
    return Boolean(
      coach &&
        coach.student_ids.includes(student.student_id) &&
        student.coach_id === caller.callerId
    );
  }
  return false;
}
