/**
 * `ost.config.yaml` schema + defaults.
 *
 * Validated with Zod (v3). The `outcome` is required — the single human-set root
 * of the tree. Everything else has a safe default: no remote push, inbox enabled.
 */
import { z } from "zod";
import { parseCadence } from "../loop/cadence.js";

const RemoteSchema = z
  .object({
    enabled: z.boolean().default(false),
    url: z.string().optional(),
  })
  .default({ enabled: false });

/**
 * What a channel may be called.
 *
 * A channel name is three things at once: the cursor filename under
 * `.ost-agent/state/`, the id-namespace segment (`INBOX:<name>/<file>`), and the
 * key an operator reads in `ost-agent channels`. Lowercase alnum-dash only, so a
 * name can never contain `/` or `..` — which would be a cursor write *out of* the
 * state directory — and can never collide case-insensitively with another channel
 * on macOS, where `Support.json` and `support.json` are one file.
 */
export const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Names an operator may not take, because something already owns that cursor file.
 *
 * A channel called `usage` would write `.ost-agent/state/usage.json` — the usage
 * adapter's cursor — and the two would consume each other's watermark. `inbox`,
 * `friction`, `deposit` and `retrospective` are reserved for the channels this
 * file declares itself: `inbox` is channel zero, whose id shape is frozen (see
 * `channelIdPrefix`), `friction` is where the agent files its own record,
 * `deposit` is where a collaborator's end-of-session answer lands verbatim, and
 * `retrospective` is where the agent's own end-of-session account lands.
 */
export const RESERVED_CHANNEL_NAMES = [
  "inbox",
  "friction",
  "deposit",
  "retrospective",
  "transcript",
  "usage",
  "atlassian",
  "slack",
  "actions",
] as const;

/**
 * One drop folder: its own path, its own cursor, its own id namespace, its own
 * declared cadence. `adapters.inbox` is channel zero rather than a special case.
 */
const DropChannelSchema = z.object({
  name: z
    .string()
    .regex(
      CHANNEL_NAME_PATTERN,
      "a channel name must be lowercase letters, digits and dashes (1-32 chars) — it is a filename and an id segment, not a label",
    ),
  path: z.string().min(1),
  enabled: z.boolean().default(true),
  /**
   * Absent ⇒ this channel can never be reported silent. Same rule, and the same
   * reason, as `loop.cadence`: a tool that picks the number is deciding on the
   * operator's behalf what "this pipeline is dead" means.
   */
  cadence: z.string().nullish(),
});

export type DropChannel = z.infer<typeof DropChannelSchema>;

// Channel zero. The default path stays `.ost-agent/inbox` on purpose: changing it
// would mean a vault whose config omits the key silently stops reading the drop
// folder it already has. New vaults get an *escaping* path written into their own
// config by `init` instead, which is what makes "may write the drop folder" and
// "may write the tree" different grants (W1/DEC-1).
const InboxSchema = z
  .object({
    enabled: z.boolean().default(true),
    path: z.string().default(".ost-agent/inbox"),
    cadence: z.string().nullish(),
    /**
     * `.nullish().transform(v => v ?? [])`, never a bare `.default([])`: YAML hands
     * `null` for a bare `channels:` key, `z.array` REJECTS null, and an operator who
     * typed the key and went to look up the syntax would take the whole config down
     * over it. That is G1's failure mode exactly.
     */
    channels: z
      .array(DropChannelSchema)
      .nullish()
      .transform((v) => v ?? []),
  })
  // Pure string work only. Whether a channel's path escapes the vault cannot be
  // decided here — Zod has no vault directory — so confinement is the resolver's
  // job (`src/adapters/channels.ts`), which is also the only place that knows
  // which channels are first-party.
  .superRefine((inbox, ctx) => {
    const seen = new Set<string>();
    inbox.channels.forEach((c, i) => {
      if ((RESERVED_CHANNEL_NAMES as readonly string[]).includes(c.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["channels", i, "name"],
          message: `"${c.name}" is reserved — it already names a cursor file under .ost-agent/state/, and two channels sharing one cursor consume each other's watermark`,
        });
      }
      if (seen.has(c.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["channels", i, "name"],
          message: `duplicate channel name "${c.name}" — a name IS the cursor file, so two channels with one name are one channel`,
        });
      }
      seen.add(c.name);
      if (c.cadence != null && parseCadence(c.cadence) === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["channels", i, "cadence"],
          message: `unreadable cadence "${c.cadence}" — use a count and a unit ("30m", "6h", "7d"). Guessing at it would be inventing the number that decides this channel is dead`,
        });
      }
    });
    if (inbox.cadence != null && parseCadence(inbox.cadence) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cadence"],
        message: `unreadable cadence "${inbox.cadence}" — use a count and a unit ("30m", "6h", "7d")`,
      });
    }
  })
  .default({ enabled: true, path: ".ost-agent/inbox", channels: [] });

const AtlassianSchema = z
  .object({
    enabled: z.boolean().default(false),
    projects: z.array(z.string()).default([]),
    spaces: z.array(z.string()).default([]),
  })
  .default({ enabled: false, projects: [], spaces: [] });

// Harvests the agent's own finished sessions as usage evidence. Opt-in: it reads
// session transcripts, so the operator turns it on deliberately.
//
// The keys below name ONE directory — the sessions in which the agent is worked
// on. A vault that also declares `loop.spend.sessionsDir` gets that directory
// harvested too, without naming it twice: those are the sessions in which the
// agent ran *by itself*, which is the other half of "the agent's own sessions"
// and the half a cwd-keyed session directory hides. See `transcriptDirs` in
// src/runner/context.ts. Every evidence item says which of the two it came from.
const TranscriptSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Directory of `*.jsonl` transcripts. Empty ⇒ derive it from `projectDir`. */
    path: z.string().default(""),
    /** Repo whose sessions to harvest; used to derive the default transcript dir. */
    projectDir: z.string().default(""),
    /** A session counts as finished once untouched this long. */
    quietMinutes: z.number().int().positive().default(30),
    maxEventsPerSession: z.number().int().positive().default(25),
  })
  .default({ enabled: false, path: "", projectDir: "", quietMinutes: 30, maxEventsPerSession: 25 });

// Rolls the mechanical tool-invocation trace (.ost-agent/usage/events.jsonl,
// written by the telemetry layer on every surface) into one evidence item per
// finished day. The trace itself is always recorded — it is the vault's own
// operational log and never leaves the vault; this switch only controls
// whether the rollup enters discovery as evidence.
const UsageSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** A day needs at least this many tool calls to become an evidence item. */
    minEvents: z.number().int().positive().default(5),
  })
  .default({ enabled: true, minEvents: 5 });

const SlackSchema = z
  .object({
    enabled: z.boolean().default(false),
    channels: z.array(z.string()).default([]),
  })
  .default({ enabled: false, channels: [] });

// Rolls the repository's own GitHub Actions history into one evidence item per
// finished day. The gates a project merges on run there, so this is where their
// exit codes accumulate — experiment data with no door into the vault until now.
//
// Off by default and `repo` empty: nobody but the operator can say which repository
// measures this product, and guessing it from a git remote would make the channel
// silently follow whatever fork the checkout happens to point at.
const ActionsSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** "owner/repo" whose workflow runs to read. */
    repo: z.string().default(""),
    /** A day needs at least this many runs to become an evidence item. */
    minRuns: z.number().int().positive().default(1),
    /** How far back to ask on a cold start, in days. */
    lookbackDays: z.number().int().positive().default(14),
  })
  .default({ enabled: false, repo: "", minRuns: 1, lookbackDays: 14 });

// Outward web sensing. `lookupBudget` is the burst capacity (search + page
// reads share it); `lookupRefillPerHour` is the sustained rate, which is what
// lets a session that lives for weeks keep working. Set the rate to 0 to get
// the old non-refilling behaviour.
//
// Federated search is OFF by default and that is deliberate: if it defaulted
// on, provider resolution would never reach the delegation branch, and an
// agent in a host that HAS web search would call ost_search_web, get the
// narrower federated results, and never learn its own search was better.
// discourseHosts is capped because the merge fills from the front: with more
// sources than result slots, the tail contributes nothing to a given call while
// still costing a live request against somebody's free forum. The provider
// rotates who goes first so starvation is temporary, but a long list is still
// mostly wasted traffic. Five is generous for a fallback.
const FederatedSchema = z
  .object({
    enabled: z.boolean().default(false),
    discourseHosts: z.array(z.string()).max(5).default([]),
  })
  .default({ enabled: false, discourseHosts: [] });

// Brave is OFF by default for a different reason than federated, and the two
// must not be collapsed: federated is off so the better host search still wins,
// but Brave is off because turning it on SPENDS SOMEBODY'S KEY. Every other
// credentialed channel here — slack, atlassian, actions, transcript — is gated
// by an `enabled` an operator wrote, and search was the one exception: holding
// `BRAVE_SEARCH_API_KEY` in the environment was itself the opt-in, so a key
// another tool exported turned a keyless run into one that called out to
// api.search.brave.com with nothing in the vault saying it should. Presence of a
// variable is not consent; this flag is where consent is written down.
const BraveSchema = z
  .object({
    enabled: z.boolean().default(false),
  })
  .default({ enabled: false });

const SearchSchema = z
  .object({ federated: FederatedSchema, brave: BraveSchema })
  .default({ federated: { enabled: false, discourseHosts: [] }, brave: { enabled: false } });

const WebSchema = z
  .object({
    lookupBudget: z.number().int().positive().default(10),
    lookupRefillPerHour: z.number().int().nonnegative().default(10),
    search: SearchSchema,
  })
  .default({
    lookupBudget: 10,
    lookupRefillPerHour: 10,
    search: { federated: { enabled: false, discourseHosts: [] }, brave: { enabled: false } },
  });

// The product the tree is FOR: local repo roots the agent may read (read-only,
// path-confined) so ideation is grounded in what the product actually is.
const ProductSchema = z
  .object({
    repos: z.array(z.string()).default([]),
  })
  .default({ repos: [] });

/**
 * Whether a write boundary may RUN a candidate instrument before accepting it.
 *
 * Off by default, and the default is the decision rather than an oversight.
 * Executing a command as part of a tool call is the one capability
 * `CONTRIBUTING.md` names as out of bounds ("never add a tool that … shells
 * out"), and while {@link ../ost/red-now.ts} argues the bound version of it is
 * narrower than the ban was written for — one spec file, argv, no interpreter, a
 * command the agent could already get run by writing it into the vault — an
 * argument is not a mandate. What this product is willing to be is the
 * operator's call, so the operator makes it, in their own file, once.
 *
 * With it off the boundary keeps today's behaviour exactly: shape, resolution
 * and the author's word. That is a real cost, stated here rather than hidden —
 * the guard cannot catch what it is not allowed to run.
 */
const InstrumentsSchema = z
  .object({
    runOnWrite: z.boolean().default(false),
  })
  .default({ runOnWrite: false });

/**
 * How many candidate solutions an opportunity needs before `ost_next_work`
 * stops calling it under-served.
 *
 * Exported because three places need this number — the schema default, the
 * scaffolded `ost.config.yaml`, and the fallback in `buildOstTools` for a
 * ToolContext assembled without a config — and until now the third was an
 * independent literal `3` that could drift from the other two silently.
 *
 * It stays an OPERATOR knob: it is the single field
 * an operator most plausibly tunes per vault, and `test/config/load.test.ts`
 * pins it there. But a policy with two sources of truth cannot be reasoned
 * about at all, evolvable or not.
 */
export const DEFAULT_MIN_SOLUTIONS_PER_OPPORTUNITY = 3;

// Per-process tuning. `minSolutionsPerOpportunity` is the only knob left: it is
// what `ost_next_work` uses to decide an opportunity is under-served.
//
// Vaults created before the API-key runner was deleted still carry `cron`,
// `triggers`, and `limits` here, and `model` at the top level — they scheduled
// and bounded passes that no longer exist. Those keys are deliberately NOT
// declared and deliberately NOT rejected: this schema uses Zod's default
// object behaviour, which strips undeclared keys instead of failing, so an
// existing vault keeps loading and simply stops being asked about a model.
const ProcessSchema = z.object({
  minSolutionsPerOpportunity: z.number().int().positive().default(DEFAULT_MIN_SOLUTIONS_PER_OPPORTUNITY),
});

// The unattended firing loop. Everything here is opt-in and nothing here has a
// permissive default: no cadence means the vault never fires, and no spend
// ceiling means it refuses to. A tool that picked either number would be
// choosing a spend rate on somebody else's account.
//
// `.nullish()` on every wrapper is load-bearing, not style. YAML gives `null`
// for a bare key, and `z.object({…}).optional()` REJECTS null — so an operator
// who typed `loop:` and went to look up the syntax would throw out of
// `loadConfig`, which every tool calls, and take the entire surface down over a
// key none of them read. That is G1's failure mode exactly.
const LoopSpendSchema = z.object({
  /** Weighted tokens, on eval/attention.ts's published ratios. Required. */
  ceilingWeightedTokens: z.number().positive().nullish(),
  /** The rolling window the ceiling applies to. Required. */
  windowHours: z.number().positive().nullish(),
  /** Where Claude Code writes this vault's session transcripts. Declared, never derived. */
  sessionsDir: z.string().min(1).nullish(),
});

// The ceiling on the operator's ATTENTION, as `loop.spend` is the ceiling on their
// account. Unlike spend, an absent block does NOT refuse to fire: an unbounded
// question budget is exactly today's behaviour, and refusing every vault that
// predates this key would be a stopping state with a human-only way out. It is
// printed as UNBOUNDED instead, because "the operator knows the upper bound before
// the run begins" is the claim and "there isn't one" is an answer to it.
const LoopQuestionsSchema = z.object({
  /** `AskUserQuestion` calls, not questions inside them — one ask is one interruption. */
  budget: z.number().int().nonnegative().nullish(),
  /** The rolling window the budget applies to. Required alongside `budget`. */
  windowHours: z.number().positive().nullish(),
  /** Where Claude Code writes this vault's session transcripts. Declared, never derived. */
  sessionsDir: z.string().min(1).nullish(),
});

// The share of the window's passes that build work may not spend. Two loops draw
// on one pool — the discovery pass and the build pass both run with the vault as
// cwd, so both are charged against `loop.spend` — and only one of them asks
// before spending. An absent block does NOT refuse to fire: nothing is held, which
// is today's behaviour, and `loop reserve` says so. Same reasoning as
// `loop.questions` and deliberately not `loop.spend`'s — an undeclared reserve
// risks nothing that is not already being risked, while refusing every build pass
// on a vault that predates this key would be a stopping state with a human-only
// way out. All three keys are required together; a half-typed block is read as
// undeclared, never as a bound nobody stated. See `src/loop/reserve.ts`.
const LoopReserveSchema = z.object({
  /** Passes held for discovery inside the window, unspendable by build. Required. */
  discoveryPasses: z.number().int().nonnegative().nullish(),
  /** Passes of either kind the window allows in total. Required. */
  totalPasses: z.number().int().positive().nullish(),
  /** The rolling window both counts are taken over. Required. */
  windowHours: z.number().positive().nullish(),
});

// The push channel this vault subscribes to, and the only key that turns it on.
// Absent ⇒ subscribed to nothing: the vault refuses to spool an announcement and
// can never apply one. Same no-default rule as `loop.cadence`, and a stronger
// reason for it — a default channel would mean a fresh vault that lets somebody
// off this machine change what its unattended agent does, chosen by us rather
// than by the operator. See `src/loop/updates.ts`.
const LoopUpdatesSchema = z.object({
  /** The channel name a subscriber announces on. Absent or malformed ⇒ no subscription. */
  channel: z.string().nullish(),
});

// The discovery pass's focus, and the only place it can come from. Torres's
// method prioritizes top-down to a SINGLE target opportunity and ignores the
// other branches while working it; the ruleset forbids the agent from
// auto-selecting that target ("Opportunity and solution selection are human
// decisions"). Holding the target in config — a file no agent tool can write —
// is what makes the selection structurally human rather than disciplinarily
// human: there is no tool parameter to pass, so the agent cannot scope its own
// sweep. Absent ⇒ the whole-tree sweep, unchanged.
const DiscoverySchema = z
  .object({
    /**
     * Exact title of the Opportunity the discovery pass focuses on. When set,
     * `ost_next_work` scopes every done-blocking bucket to that opportunity's
     * subtree and reports what it excluded, by count. A title that names no
     * Opportunity in the tree leaves the sweep unscoped and is called out in
     * the summary — a mistyped focus must be loud, never a silent narrowing.
     */
    target: z.string().nullish(),
  })
  .nullish();

// How long an unmapped evidence item may sit unread before `ost_next_work` stops
// listing it individually — but ONLY when it also says nothing an already-mapped
// record hasn't already said (see `agedOutEvidence` in `src/mcp/next-work.ts`).
// Absent ⇒ nothing ages out, the same no-default rule `loop.cadence` and
// `discovery.target` already keep: a number that decides when unread work stops
// being shown is exactly the kind of call this schema refuses to make on the
// operator's behalf.
//
// `staleAfterDays` is the mirror's bound: how old a captured record may be before a
// read of it is served marked STALE (`src/adapters/mirror.ts`). Same no-default rule
// and a sharper reason — how stale is too stale depends on what the team is deciding
// with the data, so a number chosen here would be this repository declaring somebody
// else's evidence current. Absent ⇒ every read comes back `unbounded`, which is
// deliberately not the same answer as `fresh`.
const EvidenceSchema = z
  .object({
    ageOutDays: z.number().int().positive().nullish(),
    staleAfterDays: z.number().int().positive().nullish(),
    // May the agent's reasoned verdicts (`ost_judge_test`) open the build gate
    // on their own? Off unless the operator says so: the default keeps "no
    // single agent call flips a gate" true. Judgements count toward coverage
    // and `done` either way.
    agentJudgementsClearGate: z.boolean().nullish(),
  })
  .nullish();

/**
 * One named surface and the tool set it is *meant* to have.
 *
 * `tools` is the grant and `denied` is the ceiling, in the same two-list shape
 * Claude Code itself takes (`--allowedTools` / `--disallowedTools`), because a
 * profile that recorded only the grant would describe the half of the surface
 * that cannot be enforced against: deny beats allow, so a tool on both lists is
 * absent however loudly the grant names it.
 *
 * Both are plain `string[]` and both are written in the permission-rule syntax
 * (`Glob(/repo/**)`), so one parser reads a profile and a settings file alike —
 * see `src/config/surface-profile.ts`, which is also where an entry the host
 * cannot enforce is refused rather than resolved.
 */
const SurfaceProfileSchema = z.object({
  tools: z.array(z.string()).default([]),
  denied: z.array(z.string()).default([]),
});

/**
 * The surfaces this vault's passes run on, each pinning what it is meant to
 * grant. Absent ⇒ no profile is pinned and nothing checks a surface against one,
 * which is today's behaviour: the tool list lives in whichever wrapper launched
 * the run and nowhere a reader can compare it against.
 *
 * A record rather than three fixed keys. `unattended`/`attended`/`ci` are the
 * three this repository actually runs, but they are the operator's names for
 * their own surfaces, and a schema that hardcoded them would refuse the fourth
 * one the moment somebody added a build loop — which this repository did.
 */
const SurfacesSchema = z.record(z.string(), SurfaceProfileSchema).default({});

// The push digest — the only outbound surface in the product, and off unless
// both keys are typed. Same no-default rule as `loop.cadence`, with a sharper
// reason than either: a default cadence here would be this repository deciding
// how often to interrupt somebody else's stakeholders, and a default destination
// would be it deciding where their tree gets copied to.
//
// `destination` must resolve OUTSIDE the vault — the drop folders' containment
// rule (DEC-1), inverted. A digest written inside the vault is one more file
// somebody has to go and read, which is the problem the digest exists to solve
// restated as its solution, so `deliverDigest` refuses it by name rather than
// delivering somewhere useless. See `src/adapters/digest.ts`.
const DigestSchema = z
  .object({
    /** How often a digest goes out: `"7d"`, `"24h"`. Absent ⇒ never due. */
    cadence: z.string().nullish(),
    /** Where it lands, vault-relative or absolute. Absent ⇒ nothing is delivered. */
    destination: z.string().min(1).nullish(),
  })
  .nullish()
  .superRefine((d, ctx) => {
    // The same treatment `adapters.inbox.cadence` gets, for the same reason:
    // guessing at an unreadable cadence would be inventing the number that
    // decides how often a stakeholder hears from this vault.
    if (d?.cadence != null && parseCadence(d.cadence) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cadence"],
        message: `unreadable digest cadence "${d.cadence}" — use a count and a unit ("24h", "7d")`,
      });
    }
  });

const LoopSchema = z
  .object({
    /** How often this vault may fire: `"30m"`, `"6h"`, `"1d"`. Absent ⇒ never. */
    cadence: z.string().nullish(),
    /** How long a firing lock may be held before it is assumed dead and broken. */
    lockTtlMinutes: z.number().int().positive().default(60),
    /**
     * How long a second firing waits for the lock before reporting the vault busy.
     *
     * Waiting rather than exiting is what makes the lock a lock: a firing that
     * gives up immediately has to be re-scheduled by something, and until it is,
     * the work simply did not happen. It is also the only posture from which a
     * hung holder can be detected at all — see `src/loop/lock.ts`.
     */
    lockWaitMinutes: z.number().nonnegative().default(15),
    /**
     * How often a firing promises to prove it is still working.
     *
     * **This is the call the recovery policy cannot make for you.** A holder that
     * goes silent for three of these is treated as hung and its lock is broken.
     * Lower it and a slow-but-healthy firing risks being interrupted; raise it and
     * a genuine crash keeps the vault waiting longer. Zero disables the promise
     * entirely, leaving pid liveness and `lockTtlMinutes` as the only rules — the
     * pre-heartbeat behaviour, and the safe-but-patient end of the trade.
     */
    lockHeartbeatMinutes: z.number().nonnegative().default(4),
    spend: LoopSpendSchema.nullish(),
    reserve: LoopReserveSchema.nullish(),
    questions: LoopQuestionsSchema.nullish(),
    updates: LoopUpdatesSchema.nullish(),
  })
  .nullish();

/**
 * The external signal that decides whether the Outcome was met.
 *
 * It lives in this file, and nowhere else, on purpose: no tool on the agent
 * surface can write `ost.config.yaml`, so a signal compute could declare would
 * be a gate compute could open (`ost/outcome-signal.ts`). Both fields are
 * required together because either alone is unfalsifiable — a `signal` with no
 * `met` names a thing to watch rather than a bar to clear, and a `met` with no
 * `signal` is a number attached to nothing.
 */
const OutcomeSignalSchema = z
  .object({
    /** What is measured, out in the world — metrics, customer behaviour, revenue. */
    signal: z.string().min(1, "outcomeSignal.signal is required — what you measure out in the world"),
    /** The bar that counts as the outcome having been achieved. */
    met: z.string().min(1, "outcomeSignal.met is required — the bar that counts as achieved"),
    /** Where the number comes from, so a later reader can go and look. */
    source: z.string().optional(),
  })
  .nullish();

export const ConfigSchema = z.object({
  // The steering mandate the agentic system optimizes toward (tuned often via
  // `ost-agent set-outcome`). Stored as the root node's body.
  outcome: z.string().min(1, "outcome is required — the mandate the system optimizes (human-set)"),
  // Stable, unique title/label for the root node (the graph's central hub).
  // Defaults to the vault folder name at init. Rarely changed.
  outcomeTitle: z.string().optional(),
  outcomeSignal: OutcomeSignalSchema,
  remote: RemoteSchema,
  adapters: z
    .object({
      inbox: InboxSchema,
      transcript: TranscriptSchema,
      usage: UsageSchema,
      atlassian: AtlassianSchema,
      slack: SlackSchema,
      actions: ActionsSchema,
    })
    .default({}),
  processes: z.record(z.string(), ProcessSchema).default({}),
  surfaces: SurfacesSchema,
  web: WebSchema,
  product: ProductSchema,
  instruments: InstrumentsSchema,
  discovery: DiscoverySchema,
  evidence: EvidenceSchema,
  loop: LoopSchema,
  digest: DigestSchema,
});

export type Config = z.infer<typeof ConfigSchema>;
export type LoopConfig = NonNullable<Config["loop"]>;
export type DigestConfig = NonNullable<Config["digest"]>;
export type ProcessConfig = Config["processes"][string];
export type SurfaceProfile = Config["surfaces"][string];

export interface DefaultConfigOptions {
  /**
   * The drop folder written into the scaffolded config, vault-relative.
   *
   * `init` passes an *escaping* path (`../<vault>.inbox`) so a fresh vault's
   * "may write the drop folder" grant is not the "may write the tree" grant
   * (W1/DEC-1). The literal string goes into the operator's own file rather than
   * being derived in code from an empty sentinel, because a path you can read in
   * your own config is what "blessed" means.
   *
   * The default here stays the historical in-vault path: this function is also
   * how tests and docs render a plain config, and a config the operator never
   * asked to escape must not silently claim to.
   */
  inboxPath?: string;
}

/** The scaffolded default config written at `init`, given a human-set outcome. */
export function defaultConfigYaml(outcome: string, outcomeTitle = "Outcome", opts: DefaultConfigOptions = {}): string {
  const inboxPath = opts.inboxPath ?? ".ost-agent/inbox";
  const inboxComment =
    inboxPath.startsWith("..")
      ? "drop notes here — OUTSIDE the vault on purpose, so writing the drop folder is a different grant from writing the tree"
      : "drop notes here; kept out of the vault root so Obsidian's graph shows only OST nodes";
  return `# OST-Agent configuration
outcome: ${JSON.stringify(outcome)}   # the steering mandate (human-set; tune with \`ost-agent set-outcome\`)
outcomeTitle: ${JSON.stringify(outcomeTitle)}   # stable label for the root node (rarely changed)

# The real-world signal that decides whether the outcome was MET. Uncomment and
# fill it in when you can name one. Until you do, no call on the agent surface can
# record the outcome as achieved — and once you have, only a person can, with
# \`ost-agent outcome-signal --verdict met --by "<who>" --reading "<the number>"\`.
# It lives here rather than in the tree because nothing the agent can write may
# declare it: a signal compute could declare is a gate compute could open.
# outcomeSignal:
#   signal: "weekly active teams that ran a pass"
#   met: "25 or more, four weeks running"
#   source: "the usage dashboard"

# The agent can record its own reasoned verdict on a test (\`ost_judge_test\`), labelled as
# the agent's; a person's result always outranks it. Judgements count toward coverage
# and \`done\` either way. Uncomment to also let them open the build gate:
# evidence:
#   agentJudgementsClearGate: true

# No model is named here, and none is needed: OST-Agent never calls one. The
# Claude Code session you are talking to supplies all the reasoning; everything
# this project runs on its own is deterministic.

remote:
  enabled: false            # default: local-only, no push. Set url + enabled to push.

adapters:
  inbox:
    enabled: true
    path: ${JSON.stringify(inboxPath)}   # ${inboxComment}
    # cadence: "7d"         # optional: \`ost-agent channels\` reports this folder silent if nothing
                            # has ARRIVED in that long. No default — nobody but you can say what
                            # "this pipeline is dead" means for your team.
    # channels:             # more drop folders, each with its own cursor, id namespace and cadence:
    #   - name: support     #   ids are INBOX:support/<file>; cursor is .ost-agent/state/support.json
    #     path: ../support-drop      #   must resolve OUTSIDE the vault, or it is refused
    #     cadence: "7d"
  transcript:
    enabled: false          # harvest the agent's own finished sessions as usage evidence (observed behavior, not demand)
    projectDir: ""          # repo whose sessions to read; transcripts are found under ~/.claude/projects/<slug>
    path: ""                # or point straight at a directory of *.jsonl transcripts
    quietMinutes: 30        # a session is "finished" once its file has been untouched this long
                            # an unattended firing runs with cwd set to the VAULT, so its sessions land
                            # elsewhere: if loop.spend.sessionsDir is set, that folder is harvested too,
                            # and each evidence item names which of the two it came out of
  usage:
    enabled: true           # roll the mechanical tool-invocation trace into daily evidence (observed behavior, no narrator)
    minEvents: 5            # a day needs at least this many tool calls to become an evidence item
  atlassian:
    enabled: false
    projects: []
    spaces: []
  slack:
    enabled: false
    channels: []
  actions:
    enabled: false          # read this repo's own CI runs — where the gates actually execute
    repo: ""                # "owner/repo"; no default, because only you know which repo measures your product
    minRuns: 1              # a day needs at least this many runs to become an evidence item
    lookbackDays: 14        # how far back to ask on a cold start
                            # public repos need no credential; a private one needs GITHUB_TOKEN with actions:read

web:
  lookupBudget: 10          # burst: web lookups (search + page reads) available at once
  lookupRefillPerHour: 10   # sustained rate; 0 disables refill (one burst per process)
  search:
    federated:
      enabled: false        # keyless fallback for hosts with NO web search of their own.
                            # Leave off if your host has search — ost_search_web will tell
                            # the agent to use it, which is better than these sources.
      discourseHosts: []    # e.g. [forum.obsidian.md]
    brave:
      enabled: false        # bring-your-own-key search, and OFF until you say otherwise.
                            # Holding BRAVE_SEARCH_API_KEY is not the same as asking this
                            # vault to spend it: a key another tool exported would otherwise
                            # make a keyless run call out to api.search.brave.com. Turn this
                            # on and the key is used; leave it off and ost_search_web says so
                            # and delegates to your host's own search.

product:
  repos: []                 # local repo paths the agent may READ (read-only) to ground ideas in what the product is

instruments:
  runOnWrite: false         # run a candidate instrument before accepting it, and refuse one that already PASSES.
                            # OFF by default because it means a tool call spawns a process, which is the one
                            # capability this project's CONTRIBUTING.md rules out — narrowed here to a command the
                            # allowlist already accepted (one spec file, argv, no shell), but still your call.
                            # Leave it off and the red-now property is taken on the author's word, as it is today.

processes:
  P3_ideate:
    minSolutionsPerOpportunity: ${DEFAULT_MIN_SOLUTIONS_PER_OPPORTUNITY}   # how many candidate solutions an opportunity needs before \`ost_next_work\` stops calling it under-served

# surfaces:                # what each surface a pass runs on is MEANT to grant, pinned here rather than
                            # inherited from whichever wrapper launched the run. \`ost-agent surface-profile
                            # --surface <name>\` resolves one; \`ost-agent required-tools --surface <name>\`
                            # checks a pass's declared-required tools against it instead of repeating the list.
#   unattended:
#     tools: [mcp__ost-agent__ost_next_work, mcp__ost-agent__ost_create_node]
#     denied: [Bash, Edit, Write]      # deny beats allow, so this is the ceiling, not a comment
#   attended:
#     tools: [mcp__plugin_ost-agent_ost-agent__ost_next_work]
                            # An argument on a BUILT-IN is a real narrowing — \`Glob(/repo/**)\` is a rule
                            # Claude Code enforces. An argument on an MCP tool is NOT: a host matches those
                            # on the tool name alone, so \`ost_append_to_node(## Results)\` would be a rule
                            # matching nothing beside a tool handed over whole. That entry is refused rather
                            # than resolved — a profile claiming a narrowing it cannot keep is worse than no
                            # profile. (Reserved headings are already refused at the tool layer regardless.)

# discovery:
#   target: "Some opportunity title"   # focus the discovery pass on ONE opportunity's branch (Torres's
                                       # single target opportunity). Human-set only — there is deliberately
                                       # no tool that writes it. Absent: the pass sweeps the whole tree.

# evidence:
#   ageOutDays: 14        # an unmapped item stops being listed individually once it is this old AND its
                          # content already matches something a node has cited — never on age alone.
                          # No default: absent means nothing ages out.
#   staleAfterDays: 7     # captured evidence is a MIRROR of the system it came from; past this age a read
                          # of it is served marked STALE, with the age, so nobody mistakes it for a live
                          # look. No default: only you know how fast the data you decide on goes off.

# digest:                 # push a few lines to where you already read things, instead of waiting for you
#   cadence: "7d"         # to remember to run \`ost-agent status\`. \`ost-agent digest\` sends one when due
#   destination: "../ost-digests"   # and exits non-zero if a window went by with nothing sent.
                          # Both keys required; either alone sends nothing. destination must resolve
                          # OUTSIDE the vault — a digest filed next to the tree is one more thing to go
                          # and read. This project holds no send capability by design (see CONTRIBUTING),
                          # so the last hop from this folder to Slack/email is yours to wire.
`;
}
