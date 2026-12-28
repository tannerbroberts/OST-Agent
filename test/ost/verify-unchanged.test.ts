/**
 * A verify whose answer has not changed writes nothing.
 *
 * The build loop re-runs every test still waiting on an observation, every hour.
 * Before this rule each run appended a dated line, so a test whose spec had not
 * been written grew one identical `no-spec` line an hour: by 2026-12-27 eight
 * nodes in the meta vault held about 2,850 each and weighed 580 to 690 KB. What
 * is pinned here is the narrow version of the fix: same answer, no line, node
 * byte-for-byte untouched; a different answer, a line, exactly as before.
 *
 * Reds are not pinned as repeats on purpose. A red's line carries the timings of
 * its two runs, so two reds rarely read the same, and reds leave the hourly queue
 * once seen (`testsAwaitingVerification` skips them) — a repeated red comes only
 * from the post-build check, once per build, not from the hourly growth.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { buildPassContext } from "../../src/runner/context.js";
import { instrumentLog, observedGreen, observedRed, verifyInstrument } from "../../src/ost/instrument.js";
import { orderLeastRecentlyChecked, parseCheckedLog } from "../../src/eval/verify-rotation.js";

const OUTCOME = "Retention";
const TEST = "Checklist audit";
let dir: string;
let repo: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-unchanged-"));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "ost-unchanged-repo-"));
  await initVault(dir, "Reach ten thousand daily active users", OUTCOME);
  const v = buildPassContext(dir).vault;
  v.createNode({ title: "Users churn after week one", layer: "Opportunity", evidence: "assertion", body: "x", tags: [], links: [] });
  v.createNode({ title: "Onboarding checklist", layer: "Solution", evidence: "assertion", body: "x", tags: [], links: [] });
  v.createNode({
    title: TEST,
    layer: "AssumptionTest",
    evidence: "assertion",
    body: "x",
    tags: [],
    links: [],
    instrument: "npx vitest run test/a.test.ts",
  });
  v.linkNodes(OUTCOME, "Users churn after week one");
  v.linkNodes("Users churn after week one", "Onboarding checklist");
  v.linkNodes("Onboarding checklist", TEST);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

/** The spec file exists and the runner exits with `code` — a real process, as in instrument.test.ts. */
function repoWithSpec(code: number) {
  fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "test", "a.test.ts"), "// a spec that exists\n", "utf8");
  const bin = path.join(repo, "node_modules", ".bin", "vitest");
  fs.writeFileSync(bin, `#!/bin/sh\necho "FAIL test/a.test.ts"\nexit ${code}\n`, "utf8");
  fs.chmodSync(bin, 0o755);
}

const vault = () => buildPassContext(dir).vault;
const raw = () => fs.readFileSync(path.join(dir, `${TEST}.md`), "utf8");

describe("a repeated answer is not a new observation", () => {
  test("no-spec on later days writes one line, and the node file is untouched after the first", () => {
    const first = verifyInstrument(dir, { test: TEST, repo, on: "2026-12-20" });
    expect(first.run.observation).toBe("no-spec");
    expect(first.unchanged).toBeUndefined();
    const after = raw();

    for (const on of ["2026-12-20", "2026-12-21", "2026-12-27"]) {
      const again = verifyInstrument(dir, { test: TEST, repo, on });
      expect(again.unchanged).toBe(true);
      // The earlier line comes back, so the caller still sees what stands on record.
      expect(again.line).toBe(first.line);
    }
    expect(raw()).toBe(after);
    expect(instrumentLog(vault().read(TEST))).toHaveLength(1);
  });
});

describe("a changed answer is still recorded", () => {
  test("no-spec, then the spec is written and fails: the red is a new line and mints the permit", () => {
    verifyInstrument(dir, { test: TEST, repo, on: "2026-12-20" });
    repoWithSpec(1);
    const red = verifyInstrument(dir, { test: TEST, repo, on: "2026-12-21" });
    expect(red.unchanged).toBeUndefined();
    expect(red.run.observation).toBe("red");
    expect(instrumentLog(vault().read(TEST))).toHaveLength(2);
    expect(observedRed(vault().read(TEST))).toBe(true);
  });

  test("red, then green, is the build completing — recorded, and a later identical green is not", () => {
    repoWithSpec(1);
    verifyInstrument(dir, { test: TEST, repo, on: "2026-12-20" });
    repoWithSpec(0);
    const green = verifyInstrument(dir, { test: TEST, repo, on: "2026-12-21" });
    expect(green.transitioned).toBe(true);
    expect(observedGreen(vault().read(TEST))).toBe(true);

    const again = verifyInstrument(dir, { test: TEST, repo, on: "2026-12-22" });
    expect(again.unchanged).toBe(true);
    expect(again.transitioned).toBe(false);
    expect(instrumentLog(vault().read(TEST))).toHaveLength(2);
  });

  test("an answer that went away and came back is recorded each time it changes", () => {
    verifyInstrument(dir, { test: TEST, repo, on: "2026-12-20" }); // no-spec
    repoWithSpec(1);
    verifyInstrument(dir, { test: TEST, repo, on: "2026-12-21" }); // red
    fs.rmSync(path.join(repo, "test", "a.test.ts"));
    const back = verifyInstrument(dir, { test: TEST, repo, on: "2026-12-22" }); // no-spec again
    expect(back.unchanged).toBeUndefined();
    expect(instrumentLog(vault().read(TEST))).toHaveLength(3);
  });
});

describe("the pending list rotates, least recently checked first", () => {
  test("the latest check per title wins, and junk lines are skipped", () => {
    const log = parseCheckedLog("100\tA\n300\tB\nnot a line\n\t\nabc\tC\n200\tA\n50\tA\n");
    expect([...log.entries()].sort()).toEqual([
      ["A", 200],
      ["B", 300],
    ]);
  });

  test("never-checked first in tree order, then oldest check first", () => {
    const tree = ["A", "B", "C", "D", "E"];
    const checked = new Map([
      ["A", 300],
      ["B", 100],
      ["D", 200],
    ]);
    expect(orderLeastRecentlyChecked(tree, checked)).toEqual(["C", "E", "B", "D", "A"]);
  });

  test("a cap of N reaches every pending test within ceil(total / N) firings", () => {
    const tree = Array.from({ length: 20 }, (_, i) => `T${i}`);
    const checked = new Map<string, number>();
    const seen = new Set<string>();
    for (let firing = 1; firing <= 3; firing++) {
      for (const t of orderLeastRecentlyChecked(tree, checked).slice(0, 8)) {
        checked.set(t, firing);
        seen.add(t);
      }
    }
    expect(seen.size).toBe(20);
  });

  test("no log is tree order, which is what the loop did before", () => {
    expect(orderLeastRecentlyChecked(["A", "B", "C"], parseCheckedLog(""))).toEqual(["A", "B", "C"]);
  });
});
