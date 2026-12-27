// Deterministic, zero-LLM bi-temporal event-date extraction and query-time date-range parsing.

export interface EventBounds {
  event_start: string | null;
  event_end: string | null;
}

export interface QueryTemporalWindow {
  start: string;
  end: string;
  padded: boolean;
  /** Query with matched temporal phrases removed (for cleaner FTS lexical matching). */
  strippedQuery: string;
  /** False when the query is pure date browsing (e.g. "what happened last month?"); true when topical terms remain. */
  hasTopicalTerms: boolean;
}

const MONTH_MAP: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

const MONTH_NAMES_RE = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec";

/** Generic temporal-browsing intent words (stripped ONLY when checking if a dated query has topical content). */
const TEMPORAL_INTENT_WORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did", "do", "does",
  "for", "from", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "me", "my", "of",
  "on", "or", "our", "should", "so", "than", "that", "the", "their", "them", "then", "there", "these", "they",
  "this", "those", "to", "was", "we", "were", "what", "when", "where", "which", "who", "whom", "why", "will",
  "with", "would", "you", "your", "about", "tell", "know",
  // Temporal browsing verbs/nouns (kept out of global FTS stopwords)
  "happened", "happen", "changed", "change", "changes", "decided", "decide", "decision", "decisions",
  "done", "show", "list", "recap", "summary", "events", "event", "things", "stuff", "anything", "everything",
  "recent", "recently", "lately", "latest", "new", "updates", "update", "log", "logged", "saved", "recorded",
  "noted", "notes", "memories", "memory", "ago", "since", "during", "between", "before", "after",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isValidCalendarDay(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/** Strict ISO calendar date YYYY-MM-DD (verifies real calendar days like leap years). */
export function isIsoDay(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  return isValidCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** Validate an IANA timezone identifier using standard Intl (works in workerd and Node). */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz.trim() || tz.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Format a UTC timestamp as YYYY-MM-DD in the given IANA timezone (default UTC). DST-safe. */
export function formatDayInTimezone(nowMs: number, timezone?: string | null): string {
  const tz = timezone && isValidTimezone(timezone) ? timezone.trim() : "UTC";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

/** Pure calendar-day arithmetic (immune to DST hour shifts). */
export function addCalendarDays(isoDay: string, deltaDays: number): string {
  const [y, m, d] = isoDay.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${pad4(dt.getUTCFullYear())}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Subtract `months` calendar months from `isoDay`, clamping end-of-month (e.g. Mar 31 - 1m -> Feb 28/29). */
export function subtractCalendarMonths(isoDay: string, months: number): string {
  const [y, m, d] = isoDay.split("-").map(Number);
  const totalMonths = y * 12 + (m - 1) - months;
  const ny = Math.floor(totalMonths / 12);
  const nm = ((totalMonths % 12) + 12) % 12 + 1;
  const nd = Math.min(d, daysInMonth(ny, nm));
  return `${pad4(ny)}-${pad2(nm)}-${pad2(nd)}`;
}

/** Day of week for an ISO day: Monday=1 .. Sunday=7. */
function isoWeekday(isoDay: string): number {
  const [y, m, d] = isoDay.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function monthRange(year: number, month: number): { start: string; end: string } {
  return {
    start: `${pad4(year)}-${pad2(month)}-01`,
    end: `${pad4(year)}-${pad2(month)}-${pad2(daysInMonth(year, month))}`,
  };
}

function quarterRange(year: number, q: number): { start: string; end: string } {
  const sm = (q - 1) * 3 + 1;
  const em = sm + 2;
  return {
    start: `${pad4(year)}-${pad2(sm)}-01`,
    end: `${pad4(year)}-${pad2(em)}-${pad2(daysInMonth(year, em))}`,
  };
}

function yearRange(year: number): { start: string; end: string } {
  return { start: `${pad4(year)}-01-01`, end: `${pad4(year)}-12-31` };
}

/** Validate explicit `after` and `before` hard date filter bounds. */
export function validateDateFilter(
  after?: unknown,
  before?: unknown,
): { ok: true; after?: string; before?: string } | { ok: false; error: string } {
  let a: string | undefined;
  let b: string | undefined;
  if (after !== undefined) {
    if (typeof after !== "string" || !isIsoDay(after.trim())) {
      return { ok: false, error: "after must be a valid calendar date in YYYY-MM-DD format" };
    }
    a = after.trim();
  }
  if (before !== undefined) {
    if (typeof before !== "string" || !isIsoDay(before.trim())) {
      return { ok: false, error: "before must be a valid calendar date in YYYY-MM-DD format" };
    }
    b = before.trim();
  }
  if (a && b && a > b) {
    return { ok: false, error: `after (${a}) cannot be later than before (${b})` };
  }
  return { ok: true, ...(a ? { after: a } : {}), ...(b ? { before: b } : {}) };
}

interface ParsedSpan {
  start: string;
  end: string;
  idx: number;
  len: number;
}

/**
 * Longest-match tokenizer that consumes malformed date-shaped tokens and technical identifiers
 * (versions, IPs, ports, CVEs, RFCs) so invalid prefixes can never degrade into false dates.
 */
function extractCalendarSpans(text: string, opts: { allowBareYear?: boolean; yearMin?: number; yearMax?: number } = {}): ParsedSpan[] {
  const yearMin = opts.yearMin ?? 1970;
  const yearMax = opts.yearMax ?? 2100;
  const inRange = (y: number) => y >= yearMin && y <= yearMax;
  const spans: ParsedSpan[] = [];

  // Unified longest-match alternation: noise/malformed tokens are consumed first so valid prefixes never leak.
  const tokenRe = new RegExp(
    [
      // 1. Technical false-positives (consume and ignore): versions, IPs, CVE/RFC/port/HTTP codes
      String.raw`(?<![A-Za-z0-9])(?:v\d+\.\d+(?:\.\d+)*|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|CVE-\d{4}-\d+|(?:RFC|port|HTTP)\s+\d{4}(?:-\d{4})?)(?![A-Za-z0-9])`,
      // 2. "week of YYYY-MM-DD"
      String.raw`\bweek\s+of\s+(\d{4})-(\d{2})-(\d{2})\b`,
      // 3. ISO YYYY-MM-DD (including malformed days like 2026-02-30, and optional T... timestamp suffix)
      String.raw`(?<![A-Za-z0-9._-])(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![A-Za-z0-9_-]|\.\d)`,
      // 4. Quarter: Q[1-4] YYYY or YYYY-Q[1-4]
      String.raw`\bQ([1-4])\s*(\d{4})\b|\b(\d{4})-Q([1-4])\b`,
      // 5. ISO YYYY-MM (including malformed months like 2026-13)
      String.raw`(?<![A-Za-z0-9._-])(\d{4})-(\d{2})(?![A-Za-z0-9_-]|\.\d)`,
      // 6. Named Month DD, YYYY or Month DD YYYY
      String.raw`\b(${MONTH_NAMES_RE})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b`,
      // 7. DD Month YYYY
      String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH_NAMES_RE})\.?,?\s+(\d{4})\b`,
      // 8. Named Month YYYY
      String.raw`\b(${MONTH_NAMES_RE})\.?\s+(\d{4})\b`,
      // 9. Contextual prose year: "in 2025", "since 2024", "as of 2026" (must NOT precede -MM / -Q / .digit)
      String.raw`\b(?:in|since|as\s+of|from|during|circa)\s+(\d{4})(?![A-Za-z0-9_-]|\.\d)`,
      // 10. Bare 4-digit year (only when allowBareYear is set)
      ...(opts.allowBareYear ? [String.raw`(?<![A-Za-z0-9._-])(\d{4})(?![A-Za-z0-9_-]|\.\d)`] : []),
    ].join("|"),
    "gi",
  );

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const raw = m[0];
    const idx = m.index;
    const len = raw.length;
    // Branch 2: week of YYYY-MM-DD
    if (m[1] && m[2] && m[3]) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (inRange(y) && isValidCalendarDay(y, mo, d)) {
        const s = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
        spans.push({ start: s, end: addCalendarDays(s, 6), idx, len });
      }
      continue;
    }
    // Branch 3: ISO YYYY-MM-DD (valid or malformed -> consumed either way!)
    if (m[4] && m[5] && m[6]) {
      const y = Number(m[4]), mo = Number(m[5]), d = Number(m[6]);
      if (inRange(y) && isValidCalendarDay(y, mo, d)) {
        const s = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
        spans.push({ start: s, end: s, idx, len });
      }
      continue;
    }
    // Branch 4: Q[1-4] YYYY or YYYY-Q[1-4]
    if ((m[7] && m[8]) || (m[9] && m[10])) {
      const q = Number(m[7] ?? m[10]);
      const y = Number(m[8] ?? m[9]);
      if (inRange(y) && q >= 1 && q <= 4) {
        const r = quarterRange(y, q);
        spans.push({ ...r, idx, len });
      }
      continue;
    }
    // Branch 5: ISO YYYY-MM (valid or malformed -> consumed either way!)
    if (m[11] && m[12]) {
      const y = Number(m[11]), mo = Number(m[12]);
      if (inRange(y) && mo >= 1 && mo <= 12) {
        const r = monthRange(y, mo);
        spans.push({ ...r, idx, len });
      }
      continue;
    }
    // Branch 6: Month DD, YYYY
    if (m[13] && m[14] && m[15]) {
      const mo = MONTH_MAP[m[13].toLowerCase()];
      const d = Number(m[14]), y = Number(m[15]);
      if (mo && inRange(y) && isValidCalendarDay(y, mo, d)) {
        const s = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
        spans.push({ start: s, end: s, idx, len });
      }
      continue;
    }
    // Branch 7: DD Month YYYY
    if (m[16] && m[17] && m[18]) {
      const d = Number(m[16]);
      const mo = MONTH_MAP[m[17].toLowerCase()];
      const y = Number(m[18]);
      if (mo && inRange(y) && isValidCalendarDay(y, mo, d)) {
        const s = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
        spans.push({ start: s, end: s, idx, len });
      }
      continue;
    }
    // Branch 8: Month YYYY
    if (m[19] && m[20]) {
      const mo = MONTH_MAP[m[19].toLowerCase()];
      const y = Number(m[20]);
      if (mo && inRange(y)) {
        const r = monthRange(y, mo);
        spans.push({ ...r, idx, len });
      }
      continue;
    }
    // Branch 9: contextual prose year
    if (m[21]) {
      const y = Number(m[21]);
      if (inRange(y)) {
        const r = yearRange(y);
        spans.push({ ...r, idx, len });
      }
      continue;
    }
    // Branch 10: bare 4-digit year (structured source_date only)
    if (m[22]) {
      const y = Number(m[22]);
      if (inRange(y)) {
        const r = yearRange(y);
        spans.push({ ...r, idx, len });
      }
    }
  }
  return spans;
}

/**
 * Derive bi-temporal event bounds for a memory (R1):
 * 1. `source_date` (accepts single day, month, year, quarter, week-of, named month).
 * 2. Explicit calendar dates in `content` (earliest start .. latest end).
 * 3. UTC `created_at` date fallback ONLY for undated non-imported (`batch_id == null`) `decision` / `project` memories.
 */
export function deriveEventBounds(input: {
  source_date?: string | null;
  content: string;
  type: string;
  batch_id?: string | null;
  created_at?: string | null;
}): EventBounds {
  if (input.source_date?.trim()) {
    const s = extractCalendarSpans(input.source_date.trim(), { allowBareYear: true, yearMin: 1900, yearMax: 2150 });
    if (s.length) {
      return {
        event_start: s.reduce((min, x) => (x.start < min ? x.start : min), s[0].start),
        event_end: s.reduce((max, x) => (x.end > max ? x.end : max), s[0].end),
      };
    }
  }
  const c = extractCalendarSpans(input.content ?? "", { allowBareYear: false });
  if (c.length) {
    return {
      event_start: c.reduce((min, x) => (x.start < min ? x.start : min), c[0].start),
      event_end: c.reduce((max, x) => (x.end > max ? x.end : max), c[0].end),
    };
  }
  if (!input.batch_id && (input.type === "decision" || input.type === "project") && input.created_at) {
    const day = input.created_at.slice(0, 10);
    if (isIsoDay(day)) return { event_start: day, event_end: day };
  }
  return { event_start: null, event_end: null };
}

/** Union two optional event intervals (used during repeat merges). */
export function unionEventBounds(a: Partial<EventBounds>, b: Partial<EventBounds>): EventBounds {
  const starts = [a.event_start, b.event_start].filter((x): x is string => isIsoDay(x));
  const ends = [a.event_end ?? a.event_start, b.event_end ?? b.event_start].filter((x): x is string => isIsoDay(x));
  if (!starts.length || !ends.length) return { event_start: null, event_end: null };
  return {
    event_start: starts.reduce((m, x) => (x < m ? x : m), starts[0]),
    event_end: ends.reduce((m, x) => (x > m ? x : m), ends[0]),
  };
}

/** Resolve a bare month name (e.g. "in October") to the most recent occurrence <= anchorDay. */
function recentMonthBefore(month: number, anchorDay: string): { start: string; end: string } {
  const [ay, am] = anchorDay.split("-").map(Number);
  const year = month <= am ? ay : ay - 1;
  return monthRange(year, month);
}

/** Check whether `strippedQuery` still contains substantive topical terms beyond stopwords and temporal-browsing verbs. */
export function hasSubstantiveTopicalTerms(strippedQuery: string): boolean {
  const tokens = strippedQuery.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return tokens.some((t) => (t.length >= 2 || /\p{N}/u.test(t)) && !TEMPORAL_INTENT_WORDS.has(t));
}

/**
 * Deterministic query-time date-range parser (R2).
 * Uses calendar arithmetic in `timezone` (default UTC; pads single-day relative phrases ±1d when UTC/unset).
 * Returns null if the query contains no recognized temporal expression.
 */
export function parseQueryTemporalWindow(
  query: string,
  opts: { nowMs?: number; timezone?: string | null } = {},
): QueryTemporalWindow | null {
  const q = (query ?? "").trim();
  if (!q) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const tz = opts.timezone && isValidTimezone(opts.timezone) ? opts.timezone.trim() : null;
  const anchor = formatDayInTimezone(nowMs, tz);
  const isUtcDefault = !tz || tz.toUpperCase() === "UTC" || tz === "Etc/UTC";
  const [ay, am] = anchor.split("-").map(Number);

  const matched: { start: string; end: string; idx: number; len: number; pad?: boolean }[] = [];
  const invalidSpans: { idx: number; len: number }[] = [];
  const covered = (idx: number, len: number) =>
    matched.some((x) => idx < x.idx + x.len && idx + len > x.idx) ||
    invalidSpans.some((x) => idx < x.idx + x.len && idx + len > x.idx);

  // 0. Mark malformed calendar dates (e.g. "February 30, 2026", "2026-02-30") as consumed so they never
  // degrade into a partial month or year window.
  let m: RegExpExecArray | null;
  const badIsoRe = /(?<![A-Za-z0-9._:/-])(\d{4})-(\d{2})-(\d{2})(?![A-Za-z0-9_-]|\.\d)/g;
  while ((m = badIsoRe.exec(q)) !== null) {
    if (!isValidCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]))) {
      invalidSpans.push({ idx: m.index, len: m[0].length });
    }
  }
  const badNamedRe = new RegExp(
    String.raw`\b(${MONTH_NAMES_RE})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*|\s+)(\d{4})\b`,
    "gi",
  );
  while ((m = badNamedRe.exec(q)) !== null) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    if (!mo || !isValidCalendarDay(Number(m[3]), mo, Number(m[2]))) {
      invalidSpans.push({ idx: m.index, len: m[0].length });
    }
  }
  const badDmyRe = new RegExp(
    String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH_NAMES_RE})\.?(?:\s*,\s*|\s+)(\d{4})\b`,
    "gi",
  );
  while ((m = badDmyRe.exec(q)) !== null) {
    const mo = MONTH_MAP[m[2].toLowerCase()];
    if (!mo || !isValidCalendarDay(Number(m[3]), mo, Number(m[1]))) {
      invalidSpans.push({ idx: m.index, len: m[0].length });
    }
  }

  // 1. "since <full calendar expression>" (longest/most-specific forms first; end = anchor)
  const sinceRe = new RegExp(
    String.raw`\bsince\s+(?:(\d{4})-(\d{2})-(\d{2})|(\d{4})-?[Qq]([1-4])|[Qq]([1-4])\s+(\d{4})|(${MONTH_NAMES_RE})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*|\s+)(\d{4})|(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH_NAMES_RE})\.?(?:\s*,\s*|\s+)(\d{4})|(\d{4})-(\d{2})|(${MONTH_NAMES_RE})\.?\s+(\d{4})|(${MONTH_NAMES_RE})\.?|(\d{4}))(?![A-Za-z0-9_-]|\.\d)`,
    "gi",
  );
  while ((m = sinceRe.exec(q)) !== null) {
    if (covered(m.index, m[0].length)) continue;
    let start: string | null = null;
    if (m[1] && m[2] && m[3]) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (isValidCalendarDay(y, mo, d)) start = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
    } else if (m[4] && m[5]) {
      const y = Number(m[4]), qtr = Number(m[5]);
      if (y >= 1970 && y <= 2100) start = quarterRange(y, qtr).start;
    } else if (m[6] && m[7]) {
      const qtr = Number(m[6]), y = Number(m[7]);
      if (y >= 1970 && y <= 2100) start = quarterRange(y, qtr).start;
    } else if (m[8] && m[9] && m[10]) {
      const mo = MONTH_MAP[m[8].toLowerCase()], d = Number(m[9]), y = Number(m[10]);
      if (mo && isValidCalendarDay(y, mo, d)) start = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
    } else if (m[11] && m[12] && m[13]) {
      const d = Number(m[11]), mo = MONTH_MAP[m[12].toLowerCase()], y = Number(m[13]);
      if (mo && isValidCalendarDay(y, mo, d)) start = `${pad4(y)}-${pad2(mo)}-${pad2(d)}`;
    } else if (m[14] && m[15]) {
      const y = Number(m[14]), mo = Number(m[15]);
      if (mo >= 1 && mo <= 12) start = `${pad4(y)}-${pad2(mo)}-01`;
    } else if (m[16] && m[17]) {
      const mo = MONTH_MAP[m[16].toLowerCase()], y = Number(m[17]);
      if (mo && y >= 1970 && y <= 2100) start = `${pad4(y)}-${pad2(mo)}-01`;
    } else if (m[18]) {
      const mo = MONTH_MAP[m[18].toLowerCase()];
      if (mo) start = recentMonthBefore(mo, anchor).start;
    } else if (m[19]) {
      const y = Number(m[19]);
      if (y >= 1970 && y <= 2100) start = `${pad4(y)}-01-01`;
    }
    if (start) {
      const end = start <= anchor ? anchor : start;
      matched.push({ start, end, idx: m.index, len: m[0].length });
    }
  }

  // 2. Explicit calendar spans (ISO dates, months, quarters, named Month YYYY, week of, contextual years)
  for (const s of extractCalendarSpans(q, { allowBareYear: false })) {
    if (!covered(s.idx, s.len)) matched.push({ ...s });
  }

  // 2b. Standalone query year (e.g. "2026" or "2026 roadmap") — query-only, guarding against ports/RFC/CVE/versions.
  const bareQueryYearRe = /(?<![A-Za-z0-9._:/-])(19[7-9]\d|20\d{2}|2100)(?![A-Za-z0-9_-]|\.\d)/g;
  while ((m = bareQueryYearRe.exec(q)) !== null) {
    if (covered(m.index, m[0].length)) continue;
    const prefix = q.slice(Math.max(0, m.index - 12), m.index).toLowerCase();
    if (/\b(?:port|rfc|cve|http|https|tcp|udp|error|code|status|chars|bytes|tokens|issue|#)\s*[-:]?\s*$/.test(prefix)) continue;
    const y = Number(m[1]);
    matched.push({ ...yearRange(y), idx: m.index, len: m[0].length });
  }

  // 3. Relative rolling periods: "past/last N days/weeks/months" (must be whole integer >= 1, bounded)
  const rollingRe = /\b(?:in\s+the\s+|over\s+the\s+)?(?:past|last)\s+(\d+)\s+(day|days|week|weeks|month|months)\b/gi;
  while ((m = rollingRe.exec(q)) !== null) {
    if (covered(m.index, m[0].length)) continue;
    // Reject decimal/negative prefixes like "-3 days" or "1.5 days"
    const prevCh = m.index > 0 ? q[m.index - 1] : "";
    if (prevCh === "-" || prevCh === ".") continue;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isInteger(n) || n < 1) continue;
    if ((unit === "day" || unit === "days") && n <= 3650) {
      matched.push({ start: addCalendarDays(anchor, -(n - 1)), end: anchor, idx: m.index, len: m[0].length });
    } else if ((unit === "week" || unit === "weeks") && n <= 520) {
      matched.push({ start: addCalendarDays(anchor, -(n * 7 - 1)), end: anchor, idx: m.index, len: m[0].length });
    } else if ((unit === "month" || unit === "months") && n <= 120) {
      matched.push({ start: subtractCalendarMonths(anchor, n), end: anchor, idx: m.index, len: m[0].length });
    }
  }

  // 4. Named relative phrases: today, yesterday, this/last week|month|year
  const relRe = /\b(today|yesterday|this\s+week|last\s+week|this\s+month|last\s+month|this\s+year|last\s+year)\b/gi;
  while ((m = relRe.exec(q)) !== null) {
    if (covered(m.index, m[0].length)) continue;
    const phrase = m[1].toLowerCase().replace(/\s+/g, " ");
    if (phrase === "today") {
      matched.push({
        start: isUtcDefault ? addCalendarDays(anchor, -1) : anchor,
        end: isUtcDefault ? addCalendarDays(anchor, 1) : anchor,
        idx: m.index, len: m[0].length, pad: isUtcDefault,
      });
    } else if (phrase === "yesterday") {
      const yest = addCalendarDays(anchor, -1);
      matched.push({
        start: isUtcDefault ? addCalendarDays(yest, -1) : yest,
        end: isUtcDefault ? addCalendarDays(yest, 1) : yest,
        idx: m.index, len: m[0].length, pad: isUtcDefault,
      });
    } else if (phrase === "this week") {
      const dow = isoWeekday(anchor);
      const mon = addCalendarDays(anchor, -(dow - 1));
      matched.push({ start: mon, end: addCalendarDays(mon, 6), idx: m.index, len: m[0].length });
    } else if (phrase === "last week") {
      const dow = isoWeekday(anchor);
      const prevMon = addCalendarDays(anchor, -(dow - 1) - 7);
      matched.push({ start: prevMon, end: addCalendarDays(prevMon, 6), idx: m.index, len: m[0].length });
    } else if (phrase === "this month") {
      matched.push({ ...monthRange(ay, am), idx: m.index, len: m[0].length });
    } else if (phrase === "last month") {
      const pm = am === 1 ? 12 : am - 1;
      const py = am === 1 ? ay - 1 : ay;
      matched.push({ ...monthRange(py, pm), idx: m.index, len: m[0].length });
    } else if (phrase === "this year") {
      matched.push({ ...yearRange(ay), idx: m.index, len: m[0].length });
    } else if (phrase === "last year") {
      matched.push({ ...yearRange(ay - 1), idx: m.index, len: m[0].length });
    }
  }

  // 5. Contextual bare month without year: "in October", "from March", "during May" (avoids "May I ..." / "March through ...")
  const prepMonthRe = new RegExp(String.raw`\b(?:in|during|from|for)\s+(${MONTH_NAMES_RE})\.?\b`, "gi");
  while ((m = prepMonthRe.exec(q)) !== null) {
    if (covered(m.index, m[0].length)) continue;
    const mo = MONTH_MAP[m[1].toLowerCase()];
    if (mo) matched.push({ ...recentMonthBefore(mo, anchor), idx: m.index, len: m[0].length });
  }

  if (!matched.length) return null;

  // Combine spans (earliest start .. latest end) and strip matched spans cleanly from query for FTS.
  const start = matched.reduce((min, x) => (x.start < min ? x.start : min), matched[0].start);
  const end = matched.reduce((max, x) => (x.end > max ? x.end : max), matched[0].end);
  const padded = matched.some((x) => !!x.pad);

  const sortedSpans = [...matched].sort((a, b) => a.idx - b.idx);
  let stripped = "";
  let cursor = 0;
  for (const s of sortedSpans) {
    if (s.idx > cursor) stripped += q.slice(cursor, s.idx) + " ";
    cursor = Math.max(cursor, s.idx + s.len);
  }
  if (cursor < q.length) stripped += q.slice(cursor);
  const strippedQuery = stripped.replace(/\s+/g, " ").trim();

  return {
    start,
    end,
    padded,
    strippedQuery,
    hasTopicalTerms: hasSubstantiveTopicalTerms(strippedQuery),
  };
}

/** Span length in calendar days (>= 1), used to prefer tighter event matches over broad multi-year spans. */
export function eventSpanDays(start: string, end?: string | null): number {
  const e = end && isIsoDay(end) ? end : start;
  if (!isIsoDay(start)) return 3650;
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = e.split("-").map(Number);
  const diff = Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1;
  return Math.max(1, diff);
}

/** Temporal tightness strength in [0.25, 1.0]: narrow spans (1-31d) score near 1.0; multi-year spans taper smoothly. */
export function temporalSpanStrength(start: string, end?: string | null): number {
  const days = eventSpanDays(start, end);
  if (days <= 7) return 1.0;
  if (days <= 31) return 0.9;
  if (days <= 92) return 0.75;
  if (days <= 366) return 0.55;
  return 0.3;
}
