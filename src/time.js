const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Parse a YYYY-MM-DD calendar date and verify it is a real calendar date.
 * Returns normalized "YYYY-MM-DD" or null if invalid.
 */
export function normalizeIsoDate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parse either YYYY-MM-DD or DD/MM/YYYY from messy operational data into YYYY-MM-DD.
 */
export function parseFlexibleDate(value) {
  const iso = normalizeIsoDate(value);
  if (iso) return iso;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parse an ISO-8601 datetime string (must include time component).
 * If timezone offset is omitted, defaults to Asia/Kolkata (+05:30).
 * Returns { epochMs, isoIst, dateIst, yearMonthIst } or { errorKind: 'missing_time' | 'invalid' }.
 */
export function parseDateTime(value) {
  if (typeof value !== 'string') return { errorKind: 'invalid' };
  const trimmed = value.trim();
  if (!trimmed) return { errorKind: 'invalid' };

  // Date-only string like "2026-12-28" is missing the time of day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { errorKind: 'missing_time' };
  }

  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(
      trimmed
    );
  if (!match) return { errorKind: 'invalid' };

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const tz = match[7] || '+05:30';

  if (!isValidCalendarDate(year, month, day)) return { errorKind: 'invalid' };
  if (hour > 23 || minute > 59 || second > 59) return { errorKind: 'invalid' };

  let offsetMs = 0;
  if (tz !== 'Z') {
    const tzMatch = /^([+-])(\d{2}):(\d{2})$/.exec(tz);
    if (!tzMatch) return { errorKind: 'invalid' };
    const sign = tzMatch[1] === '-' ? -1 : 1;
    const tzH = Number(tzMatch[2]);
    const tzM = Number(tzMatch[3]);
    if (tzH > 23 || tzM > 59) return { errorKind: 'invalid' };
    offsetMs = sign * (tzH * 60 + tzM) * 60 * 1000;
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs;
  return {
    epochMs: utcMs,
    isoIst: formatIstIso(utcMs),
    dateIst: formatIstDate(utcMs),
    yearMonthIst: formatIstDate(utcMs).slice(0, 7),
  };
}

export function formatIstIso(epochMs) {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  const y = String(ist.getUTCFullYear()).padStart(4, '0');
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+05:30`;
}

export function formatIstDate(epochMs) {
  return formatIstIso(epochMs).slice(0, 10);
}

/**
 * Winter break policy (F016): No sessions from 30 December to 3 January (inclusive).
 */
export function isInWinterBreak(dateIst) {
  const monthDay = dateIst.slice(5); // "MM-DD"
  return (
    monthDay === '12-30' ||
    monthDay === '12-31' ||
    monthDay === '01-01' ||
    monthDay === '01-02' ||
    monthDay === '01-03'
  );
}
