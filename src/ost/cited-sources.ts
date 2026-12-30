/**
 * What a node's `source` may hold, and the one way to read it.
 *
 * `source` is a single citation or a list of them, so one node distilled from forty
 * records can cite forty ids and discharge all forty. A string is a list of one:
 * {@link citedSources} is what makes that true, and every reader goes through it
 * rather than testing the shape itself.
 *
 * **Anything that ranks a node by its sources takes the WEAKEST of them.** Taking the
 * strongest would let one good citation promote any number of weak ones. The rung
 * readers (`weakestProvenance`, `weakestStanding`) own that rule; this module only
 * says what was cited.
 *
 * Imports nothing, because the ladder, the ledger and the node model all read it.
 */

/** A node's provenance: one citation, or several. */
export type CitedSource = string | readonly string[];

/** Every citation a `source` carries, verbatim and in order. Blank ones cite nothing. */
export function citedSources(source: CitedSource | undefined): string[] {
  if (source === undefined) return [];
  return (typeof source === "string" ? [source] : [...source]).filter((s) => s.trim() !== "");
}

/**
 * An untrusted value (YAML, a tool argument) read as a `source`, or undefined.
 *
 * A string is kept byte for byte, so a node written before lists existed round-trips
 * unchanged. In a list, blanks go, duplicates collapse, and a list of one becomes the
 * string it is equivalent to. A non-string entry is dropped rather than coerced: a
 * citation nobody wrote is worse than one missing.
 */
export function readCitedSource(value: unknown): CitedSource | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter((s): s is string => typeof s === "string").map((s) => s.trim());
  const cited = [...new Set(entries)].filter((s) => s !== "");
  return cited.length > 1 ? cited : cited[0];
}

/** Do two `source`s cite the same things? Order is not a claim. */
export function sameCitedSources(a: CitedSource | undefined, b: CitedSource | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const [x, y] = [new Set(citedSources(a)), new Set(citedSources(b))];
  return x.size === y.size && [...x].every((s) => y.has(s));
}

/** One line for a place with no room for forty ids: the first, and how many more. */
export function briefSource(source: CitedSource | undefined): string {
  const [first, ...rest] = citedSources(source);
  if (first === undefined) return "";
  return rest.length === 0 ? first : `${first} +${rest.length} more`;
}
