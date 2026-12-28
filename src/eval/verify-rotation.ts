/**
 * Which pending tests the build loop verifies first.
 *
 * The loop verifies at most `OST_BUILD_VERIFY_CAP` tests per firing (8 by
 * default) and used to take them straight off `buildable --pending`, which is
 * tree order. Tree order never changes between firings, so the same first eight
 * were run every hour and every other test waiting on an observation was never
 * run at all: on 2026-12-27 the meta vault had 205 instrumented tests pending and
 * eight of them had been checked about 2,850 times each. A spec written for any
 * of the other 197 would never have been seen.
 *
 * The fix is a rotation: least recently checked first, never-checked before
 * everything, tree order breaking ties. "Checked" is recorded by the loop in a
 * file under its own state directory, outside the vault, because a check whose
 * answer did not change is not a fact about the tree and must not be a commit.
 *
 * The file is one line per check, `<epoch seconds>\t<test title>`, appended by
 * the shell. The latest epoch for a title wins, so the file can be appended to
 * without being rewritten and compacted later without changing what it says.
 */

/** Latest check time per title. Lines that do not parse are skipped, never fatal. */
export function parseCheckedLog(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const raw of text.split("\n")) {
    const tab = raw.indexOf("\t");
    if (tab <= 0) continue;
    const epoch = Number(raw.slice(0, tab));
    const title = raw.slice(tab + 1).replace(/\r$/, "");
    if (!Number.isFinite(epoch) || title.length === 0) continue;
    const seen = out.get(title);
    if (seen === undefined || epoch > seen) out.set(title, epoch);
  }
  return out;
}

/**
 * `titles` reordered least recently checked first. Never-checked titles come
 * first, in their original order; the rest follow by ascending check time, with
 * the original order breaking ties. Every input title appears exactly once.
 */
export function orderLeastRecentlyChecked(titles: readonly string[], checked: ReadonlyMap<string, number>): string[] {
  return titles
    .map((title, index) => ({ title, index, at: checked.get(title) ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map((e) => e.title);
}
