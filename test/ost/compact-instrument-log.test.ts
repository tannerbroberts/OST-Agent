/**
 * The one-time cleanup of repeated observations keeps every fact the log held.
 *
 * It rewrites an append-only log, so what is pinned is what it may not lose: the
 * first sighting of each answer stays byte-for-byte, the count and last date of
 * the repeats survive as a note, an answer that changed and changed back stays
 * visible, nothing outside the log moves, and the observation predicates read the
 * compacted node exactly as they read the original.
 */
import { describe, expect, test } from "vitest";
import { compactInstrumentLog } from "../../src/ost/compact-log.js";
import { observationKey } from "../../src/ost/instrument.js";

const CMD = "`npx vitest run test/a.test.ts`";
const noSpec = (on: string) => `- ${on} **no-spec** (exit none) ${CMD} — test/a.test.ts does not exist`;
const red = (on: string) => `- ${on} **red** (exit 1) ${CMD} — FAIL [spec abc123]`;

function node(log: string[], after = "## Notes\nprose stays\n") {
  return ["---", "type: AssumptionTest", "---", "#AssumptionTest", "", "Body prose.", "", "## Instrument Log", ...log, "", after].join("\n");
}

describe("compaction", () => {
  test("a run of identical answers becomes its first line plus a note of how many and until when", () => {
    const text = node([noSpec("2026-08-29"), noSpec("2026-08-29"), noSpec("2026-08-30"), noSpec("2026-12-27")]);
    const out = compactInstrumentLog(text);
    expect(out.removed).toBe(3);
    expect(out.text).toContain(`${noSpec("2026-08-29")} [repeated 3 more time(s) through 2026-12-27]`);
    expect(out.text.match(/\*\*no-spec\*\*/g)).toHaveLength(1);
  });

  test("an answer that changed and changed back keeps all three runs", () => {
    const text = node([noSpec("2026-08-01"), noSpec("2026-08-02"), red("2026-08-03"), noSpec("2026-08-04"), noSpec("2026-08-05")]);
    const out = compactInstrumentLog(text);
    expect(out.removed).toBe(2);
    const log = out.text.split("\n").filter((l) => l.startsWith("- "));
    expect(log).toEqual([
      `${noSpec("2026-08-01")} [repeated 1 more time(s) through 2026-08-02]`,
      red("2026-08-03"),
      `${noSpec("2026-08-04")} [repeated 1 more time(s) through 2026-08-05]`,
    ]);
  });

  test("everything outside the log is returned exactly", () => {
    const text = node([noSpec("2026-08-01"), noSpec("2026-08-02")]);
    const out = compactInstrumentLog(text);
    const [head] = text.split("## Instrument Log");
    expect(out.text.startsWith(`${head}## Instrument Log`)).toBe(true);
    expect(out.text.endsWith("## Notes\nprose stays\n")).toBe(true);
  });

  test("running it twice changes nothing the second time, and counts carry over new repeats", () => {
    const once = compactInstrumentLog(node([noSpec("2026-08-01"), noSpec("2026-08-02"), noSpec("2026-08-03")])).text;
    expect(compactInstrumentLog(once)).toEqual({ text: once, removed: 0 });

    const grown = once.replace("\n\n## Notes", `\n${noSpec("2026-09-01")}\n\n## Notes`);
    const again = compactInstrumentLog(grown);
    expect(again.removed).toBe(1);
    expect(again.text).toContain(`${noSpec("2026-08-01")} [repeated 3 more time(s) through 2026-09-01]`);
  });

  test("the compaction note does not make a later identical run look new", () => {
    const kept = `${noSpec("2026-08-01")} [repeated 40 more time(s) through 2026-12-27]`;
    expect(observationKey(kept)).toBe(observationKey(noSpec("2026-12-28")));
  });

  test("a node with a re-arm ruling is left alone, because withholding counts lines", () => {
    const text = node([noSpec("2026-08-01"), noSpec("2026-08-02")], "## History\n- x [re-arm: 2 observation(s) withheld because y]\n");
    const out = compactInstrumentLog(text);
    expect(out.removed).toBe(0);
    expect(out.text).toBe(text);
    expect(out.skipped).toMatch(/re-arm/);
  });

  test("a node with no log, or no repeats, is untouched", () => {
    expect(compactInstrumentLog("---\ntype: Solution\n---\nbody\n")).toEqual({ text: "---\ntype: Solution\n---\nbody\n", removed: 0 });
    const text = node([noSpec("2026-08-01"), red("2026-08-02")]);
    expect(compactInstrumentLog(text)).toEqual({ text, removed: 0 });
  });
});
