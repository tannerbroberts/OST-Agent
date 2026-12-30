/**
 * A shipped CLI command is named by an automation script or declared unwired.
 *
 * `ost-agent claim` shipped with a green spec and no caller. This walks the
 * registry in `src/cli/` against the text of every file under
 * `examples/automation/` and fails on any subcommand neither names nor excuses.
 *
 * The excuses live in `src/cli/unwired-commands.json`, one object mapping the
 * subcommand as typed after `ost-agent` to a one-line reason:
 *
 *     { "init": "operator-run once, when a vault is created" }
 *
 * It must not live under `examples/automation/`, where it would name every
 * command it excuses.
 *
 * "Named" means in command position after `$CLI` or `ost-agent`: the scripts use
 * "claim" as an English word and `--claim` as a flag, and neither calls it. It
 * does not mean executed. A comment or a dead branch satisfies this rule.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const CLI_DIR = path.join(ROOT, "src/cli");
const AUTOMATION_DIR = path.join(ROOT, "examples/automation");
const ALLOWLIST = "src/cli/unwired-commands.json";

/** The assumption's bar, fixed before the count was taken. */
const MAX_UNWIRED_SHARE = 1 / 3;

function readFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8"));
}

/** Every runnable subcommand as typed: `claim`, `loop start`. A bare group like `loop` is not one. */
function registeredSubcommands(): string[] {
  const found: string[] = [];
  const groups = new Set<string>();
  for (const source of readFiles(CLI_DIR)) {
    const prefixes = new Map([["program", ""]]);
    for (const [, assigned, receiver, name] of source.matchAll(
      /(?:const\s+(\w+)\s*=\s*)?\b(\w+)\s*\.command\(\s*"([\w-]+)[^"]*"/g,
    )) {
      const prefix = prefixes.get(receiver!);
      if (prefix === undefined) throw new Error(`cannot place .command("${name}") registered on "${receiver}"`);
      if (prefix) groups.add(prefix.trim());
      found.push(prefix + name);
      if (assigned) prefixes.set(assigned, `${prefix}${name} `);
    }
  }
  return found.filter((c) => !groups.has(c)).sort();
}

const scripts = readFiles(AUTOMATION_DIR).join("\n").replace(/\\\n\s*/g, " ");

function namedByAScript(command: string): boolean {
  // Covers `node "$CLI" loop start`, `ost-agent gate`, and the JSON form `"$CLI","mcp"`.
  const caller = String.raw`(?:\$\{?\w*CLI\}?|\bost-agent(?:\.mjs)?)["']?[ \t,]+["']?`;
  return new RegExp(`${caller}${command.replace(" ", "[ \\t]+")}(?![\\w-])`).test(scripts);
}

function readAllowlist(): Record<string, unknown> {
  const file = path.join(ROOT, ALLOWLIST);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

const isOneLineReason = (v: unknown) => typeof v === "string" && v.trim() !== "" && !v.trim().includes("\n");

describe("shipped CLI commands with no automation caller", () => {
  const registered = registeredSubcommands();
  const allowlist = readAllowlist();
  const unnamed = registered.filter((c) => !namedByAScript(c));

  test("every registered subcommand is named by an automation script or allowlisted with a reason", () => {
    // Guards the reading itself: an empty registry would satisfy everything below.
    expect(registered).toEqual(expect.arrayContaining(["claim", "loop start"]));

    const unaccounted = unnamed.filter((c) => !Object.hasOwn(allowlist, c) || !isOneLineReason(allowlist[c]));
    expect(
      unaccounted,
      `${unaccounted.length} of ${registered.length} subcommands are neither named under examples/automation/ ` +
        `nor given a one-line reason in ${ALLOWLIST}: ${unaccounted.join(", ")}`,
    ).toEqual([]);
  });

  test("the allowlist holds at most a third of the registry", () => {
    // Commands still owed an entry count too. Once the test above passes they are
    // all in the file, so the bar is unchanged; until then an absent file cannot
    // pass for a short one.
    const needed = new Set([...Object.keys(allowlist), ...unnamed]);
    const max = Math.floor(registered.length * MAX_UNWIRED_SHARE);
    expect(
      needed.size,
      `${needed.size} of ${registered.length} subcommands need an entry in ${ALLOWLIST}; ` +
        `past ${max} the list exempts too much of the CLI to mean anything`,
    ).toBeLessThanOrEqual(max);
  });
});
