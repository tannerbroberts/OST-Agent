/**
 * Criteria — checking a stated reading against a test's pre-committed bar.
 *
 * A bare verdict is an opinion. "It passed", from a person or from the agent, is
 * exactly the kind of claim a tree full of which becomes superstition rather
 * than understanding (the operator, 2026-12-28). What turns a verdict into
 * something closer to a proof is three things written down: the bar, fixed
 * before the evidence; the reading, what was actually measured; and the
 * evidence the reading came from. Where the bar and the reading are both plain
 * quantities, the comparison is mechanical and this module makes it — so a
 * verdict that says `supported` over "4 of 10" against "at least 6 of 10" is
 * caught as contradicted, by arithmetic, not by anyone's reading of it.
 *
 * Deliberately small. It parses the bar forms people actually write for small
 * tests — "at least 6 of 10", ">= 20", "fewer than 3", "no more than 10%",
 * "zero" — and readings of the form "7 of 10", "7", "70%". Anything else is
 * `unknown`, which is not a failure: the verdict then stands on its stated
 * reasoning, and is labelled as reasoned rather than checked.
 */

/** A comparator and the quantity it commits to, as read off a bar. */
export interface ParsedBar {
  op: ">=" | ">" | "<=" | "<" | "=";
  /** The count or percentage the bar names. */
  value: number;
  /** "of M" when the bar names a denominator; the comparison is then on the ratio. */
  of?: number;
  /** The bar was written as a percentage. */
  percent?: boolean;
}

/** A measured quantity, as read off a reading. */
export interface ParsedReading {
  value: number;
  of?: number;
  percent?: boolean;
}

const WORDS: Record<string, number> = {
  zero: 0, none: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100,
};

const N = String.raw`(\d[\d,]*(?:\.\d+)?|zero|none|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred)`;

function num(token: string): number {
  const t = token.toLowerCase().replace(/,/g, "");
  return t in WORDS ? WORDS[t] : Number(t);
}

/** The quantity part: "6 of 10", "6", "60%". */
const QTY = new RegExp(String.raw`${N}(?:\s*(%|percent))?(?:\s+(?:of|out of|in)\s+(?:the\s+)?${N})?`, "i");

function quantity(text: string): ParsedReading | null {
  const m = QTY.exec(text);
  if (!m) return null;
  const value = num(m[1]);
  if (!Number.isFinite(value)) return null;
  const of = m[3] !== undefined ? num(m[3]) : undefined;
  return { value, ...(of !== undefined && Number.isFinite(of) && of > 0 ? { of } : {}), ...(m[2] ? { percent: true } : {}) };
}

const PREFIX: readonly [RegExp, ParsedBar["op"]][] = [
  [/\b(?:at least|no fewer than|no less than|a minimum of|minimum of|at or above)\s+/i, ">="],
  [/(?:>=|≥)\s*/, ">="],
  [/\b(?:more than|greater than|over|above)\s+/i, ">"],
  [/>\s*/, ">"],
  [/\b(?:at most|no more than|up to|a maximum of|maximum of|at or below)\s+/i, "<="],
  [/(?:<=|≤)\s*/, "<="],
  [/\b(?:fewer than|less than|under|below)\s+/i, "<"],
  [/<\s*/, "<"],
  [/\bexactly\s+/i, "="],
];

const SUFFIX: readonly [RegExp, ParsedBar["op"]][] = [
  [/\s+(?:or more|or better|or higher|and above|and up)\b/i, ">="],
  [/\s+(?:or fewer|or less|or worse|or lower)\b/i, "<="],
];

/** Read a bar into a comparator and quantity, or null when it is not one this module can check. */
export function parseBar(bar: string): ParsedBar | null {
  const text = bar.trim();
  if (/^(?:zero|none)\b/i.test(text) || /^no\b(?!\s+(?:more|fewer|less)\b)/i.test(text) || /^0\b/.test(text)) {
    return { op: "=", value: 0 };
  }
  // The earliest comparator wins, and the longest at that spot: "no more than"
  // contains "more than", and reading the inner one flips the bar.
  let best: { index: number; end: number; op: ParsedBar["op"] } | null = null;
  for (const [re, op] of PREFIX) {
    const m = re.exec(text);
    if (!m) continue;
    const end = m.index + m[0].length;
    if (!best || m.index < best.index || (m.index === best.index && end > best.end)) best = { index: m.index, end, op };
  }
  if (best) {
    const q = quantity(text.slice(best.end));
    if (q) return { op: best.op, ...q };
  }
  for (const [re, op] of SUFFIX) {
    const m = re.exec(text);
    if (!m) continue;
    const before = text.slice(0, m.index);
    const q = quantity(before.slice(Math.max(0, before.search(/\S+(?:\s+(?:of|out of|in)\s+\S+)?$/))));
    if (q) return { op, ...q };
  }
  // A bare "6 of 10" bar reads as "at least 6 of 10" — the only sensible reading
  // of a count someone commits to reaching.
  const bare = /^(\d[\d,]*|\w+)\s+(?:of|out of|in)\s+\S+/i.exec(text);
  if (bare) {
    const q = quantity(text);
    if (q && q.of !== undefined) return { op: ">=", ...q };
  }
  return null;
}

/** Read a measured value. Null when the reading is not a plain quantity. */
export function parseReading(reading: string): ParsedReading | null {
  const text = reading.trim();
  if (/^(?:zero|none|no)\b/i.test(text) && !/^no\s+(?:more|fewer|less)\b/i.test(text)) return { value: 0 };
  return quantity(text);
}

/** Does the reading meet the bar, miss it, or can this not be told mechanically? */
export function compareReading(bar: string, reading: string): "meets" | "misses" | "unknown" {
  const b = parseBar(bar);
  const r = parseReading(reading);
  if (!b || !r) return "unknown";
  let left: number;
  let right: number;
  if (b.percent || r.percent) {
    const asPct = (q: ParsedReading) => (q.percent ? q.value : q.of ? (q.value / q.of) * 100 : NaN);
    left = asPct(r);
    right = b.percent ? b.value : b.of ? (b.value / b.of) * 100 : NaN;
  } else if (b.of !== undefined && r.of !== undefined && b.of !== r.of) {
    left = r.value / r.of;
    right = b.value / b.of;
  } else {
    left = r.value;
    right = b.value;
  }
  if (!Number.isFinite(left) || !Number.isFinite(right)) return "unknown";
  const ok =
    b.op === ">=" ? left >= right : b.op === ">" ? left > right : b.op === "<=" ? left <= right : b.op === "<" ? left < right : left === right;
  return ok ? "meets" : "misses";
}

/**
 * Does `counted` — who the reading counted, in the writer's words — agree with
 * the reading's own denominator? "2 of 10" over "8 regulars who came in" counts
 * different people than it says it did. Checked only where both are plain: the
 * reading names "of N" and `counted` names at least one number. Any number in
 * `counted` equal to N agrees ("the 10 regulars who opted in, over 2 weeks").
 * The question this cannot answer — whether those are the people the BAR names
 * — is the judge's, and the verdict line puts `counted` beside `bar` for it.
 */
export function countedAgreesWithReading(reading: string, counted: string): { agrees: boolean; readingOf?: number; named: number[] } {
  const r = parseReading(reading);
  // Digits, or number words from two up: "each one" and "none of them" are not a
  // headcount, and neither is a number inside a date or range ("Dec 1-7").
  const NAMED = /(?<![\w.\-\/:])(\d[\d,]*|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred)(?![\w.\-\/:])/gi;
  const named = [...counted.matchAll(NAMED)].map((m) => num(m[1])).filter(Number.isFinite);
  if (!r || r.of === undefined || named.length === 0) return { agrees: true, named };
  return { agrees: named.includes(r.of), readingOf: r.of, named };
}

/** The denominator a bar names ("at least 6 of 10" → 10), when it names one. */
export function barDenominator(bar: string): number | undefined {
  return parseBar(bar)?.of;
}
