import { describe, expect, test } from "vitest";
import { compareReading, countedAgreesWithReading, parseBar, parseReading } from "../../src/ost/criteria.js";

/**
 * The arithmetic that turns "supported" from an opinion into a check: a reading
 * against the bar the test committed to before the evidence came in.
 */
describe("criteria", () => {
  test.each([
    ["at least 6 of 10", "7 of 10", "meets"],
    ["at least 6 of 10", "6 of 10", "meets"],
    ["at least 6 of 10", "4 of 10", "misses"],
    [">= 20", "19", "misses"],
    [">= 20", "20", "meets"],
    ["fewer than 3", "2", "meets"],
    ["fewer than 3", "3", "misses"],
    ["no more than 10%", "3 of 50", "meets"],
    ["no more than 10%", "8 of 50", "misses"],
    ["at least 25%", "28%", "meets"],
    ["zero", "0", "meets"],
    ["zero", "1", "misses"],
    ["6 of 10", "5 of 8", "meets"],
  ])("bar %s against reading %s %s", (bar, reading, expected) => {
    expect(compareReading(bar, reading)).toBe(expected);
  });

  test("a reading or bar it cannot read is unknown, not a failure", () => {
    expect(compareReading("most parents are happy", "7 of 10")).toBe("unknown");
    expect(compareReading("at least 6 of 10", "parents seemed happy")).toBe("unknown");
  });

  test("parses the comparator and the denominator", () => {
    expect(parseBar("at least 6 of 10")).toEqual(expect.objectContaining({ op: ">=", value: 6, of: 10 }));
    expect(parseBar("no more than 10%")).toEqual(expect.objectContaining({ op: "<=", value: 10, percent: true }));
    expect(parseReading("7 out of 10")).toEqual(expect.objectContaining({ value: 7, of: 10 }));
  });
});

describe("counted agrees with the reading's denominator", () => {
  test.each([
    ["2 of 10", "10 regulars who opted in", true],
    ["2 of 10", "ten regulars who opted in", true],
    ["2 of 10", "8 regulars who came in", false],
    ["2 of 10", "regulars who opted in", true], // names no number: nothing to check
    ["2 of 10", "the 10 who opted in, Dec 1-7", true], // a date range is not a headcount
    ["2 of 10", "each one of the regulars, week 2026-12-21", true],
    ["19", "8 regulars", true], // a reading with no denominator is not checked
    ["2 of 10", "12 regulars asked, 10 of them opted in", true],
  ])("reading %s, counted %s → %s", (reading, counted, agrees) => {
    expect(countedAgreesWithReading(reading, counted).agrees).toBe(agrees);
  });
});
