const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'does',
  'for', 'from', 'get', 'how', 'i', 'if', 'in', 'is', 'it', 'me', 'my',
  'of', 'on', 'or', 'our', 'the', 'there', 'to', 'what', 'when', 'where',
  'who', 'why', 'will', 'with', 'you', 'your',
]);

function stemToken(token) {
  let t = token;
  if (t === 'programme' || t === 'programmes' || t === 'programs') return 'program';
  if (t === 'rescheduling' || t === 'rescheduled' || t === 'reschedules') return 'reschedule';
  if (t === 'sessions') return 'session';
  if (t === 'mentors') return 'mentor';
  if (t === 'coaches') return 'coach';
  if (t === 'parents') return 'parent';
  if (t === 'students') return 'student';
  if (t === 'workshops') return 'workshop';
  if (t === 'payments' || t === 'paying' || t === 'paid') return 'payment';
  if (t === 'refunds' || t === 'refunded') return 'refund';
  if (t === 'hours') return 'hour';
  if (t === 'minutes') return 'minute';
  if (t === 'days') return 'day';
  if (t === 'weeks') return 'week';
  if (t === 'months') return 'month';
  if (t === 'pausing' || t === 'paused' || t === 'pauses') return 'pause';
  if (t === 'missed' || t === 'missing' || t === 'misses') return 'miss';
  if (t === 'reports') return 'report';
  if (t === 'applications' || t === 'applying' || t === 'apply') return 'application';
  if (t === 'milestones') return 'milestone';
  if (t === 'roadmaps') return 'roadmap';
  if (t === 'goals') return 'goal';
  if (t === 'discounts') return 'discount';
  if (t === 'escalations' || t === 'escalate') return 'escalation';
  if (t === 'cancelling' || t === 'cancelled' || t === 'cancel') return 'cancel';
  if (t.length > 4 && t.endsWith('ing')) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith('ies')) t = `${t.slice(0, -3)}y`;
  else if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  return t;
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w))
    .map(stemToken);
}

/**
 * Search FAQs filtered strictly by caller audience, ranking newest-updated matches first.
 * Returns [] when no FAQ has sufficient relevance (never guesses).
 */
export function searchFaqs(faqs, role, query) {
  const visibleFaqs = faqs.filter((f) =>
    role === 'coach' ? f.audience === 'all' || f.audience === 'internal' : f.audience === 'all'
  );

  const rawQuery = query.trim().toLowerCase();
  const queryTokens = [...new Set(tokenize(rawQuery))];
  if (queryTokens.length === 0) {
    return [];
  }

  // Compute document frequency across visible FAQs for IDF weighting
  const df = new Map();
  const docData = visibleFaqs.map((faq) => {
    const qTokens = new Set(tokenize(faq.question));
    const aTokens = new Set(tokenize(faq.answer));
    const cTokens = new Set(tokenize(faq.category));
    const allTokens = new Set([...qTokens, ...aTokens, ...cTokens]);
    for (const t of allTokens) {
      df.set(t, (df.get(t) || 0) + 1);
    }
    return { faq, qTokens, aTokens, cTokens, allTokens };
  });

  const nDocs = visibleFaqs.length || 1;
  const maxPossibleIdf = queryTokens.reduce((sum, t) => {
    const docFreq = df.get(t) || 0;
    const idf = docFreq > 0 ? Math.log(1 + (nDocs + 1) / docFreq) : 1;
    return sum + idf * 2.5;
  }, 0);

  const scored = [];
  for (const item of docData) {
    const { faq, qTokens, aTokens, cTokens } = item;
    let score = 0;
    let matchedTokens = 0;

    for (const t of queryTokens) {
      const docFreq = df.get(t) || 0;
      if (docFreq === 0) continue;
      const idf = Math.log(1 + (nDocs + 1) / docFreq);

      let tokenHit = false;
      if (qTokens.has(t)) {
        score += idf * 2.5;
        tokenHit = true;
      }
      if (aTokens.has(t)) {
        score += idf * 1.1;
        tokenHit = true;
      }
      if (cTokens.has(t)) {
        score += idf * 0.6;
        tokenHit = true;
      }
      if (tokenHit) matchedTokens += 1;
    }

    if (matchedTokens === 0) continue;

    // Bonus for exact normalized substring match in question or answer
    const qLower = faq.question.toLowerCase();
    const aLower = faq.answer.toLowerCase();
    if (qLower.includes(rawQuery)) score += 6.0;
    else if (aLower.includes(rawQuery)) score += 3.0;

    const coverage = matchedTokens / queryTokens.length;
    const normalizedScore = score / (maxPossibleIdf || 1);

    // Require meaningful token coverage / score so unrelated queries return []
    const minMatched = queryTokens.length === 1 ? 1 : Math.min(2, queryTokens.length);
    const hasStrongSingleMatch =
      queryTokens.length >= 2 && matchedTokens === 1 && normalizedScore >= 0.38;

    if (matchedTokens >= minMatched || hasStrongSingleMatch || qLower.includes(rawQuery)) {
      scored.push({
        faq,
        score: score + coverage * 2.0,
      });
    }
  }

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
    if (b.faq.updated_at !== a.faq.updated_at) {
      return b.faq.updated_at.localeCompare(a.faq.updated_at);
    }
    return a.faq.faq_id.localeCompare(b.faq.faq_id);
  });

  return scored.slice(0, 5).map(({ faq }) => ({
    faq_id: faq.faq_id,
    question: faq.question,
    answer: faq.answer,
    updated_at: faq.updated_at,
  }));
}
