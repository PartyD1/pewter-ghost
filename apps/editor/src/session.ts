/**
 * The whole Pewter Ghost loop (integration: G-17 / G-23 wiring, G-18 hooks, G-33 client).
 *
 *   LevelModel placements ──► PlacementStream ──► (debounced: a drag is one request)
 *     buildFillRequest + brief + measured numbers (+ a snapshot of the level)
 *       ──► active Filler (llm | stub | none) through FillScheduler
 *           (speculative: up to config.maxInFlight calls side by side; a new
 *           placement does not cancel older calls, only overflow aborts the oldest)
 *       ──► reconcile the answer with the level NOW (fill/reconcile.ts):
 *           too old / cells drawn over / a newer overlapping answer already
 *           offered / a newer request declined the area / the person has
 *           left the area ──► dropped as stale; cells drawn as proposed ──► trimmed
 *       ──► verifyWithSendBack on the current level (validator, rule check,
 *           agent; one send-back) ──► age / newer-offer / decline / area check again
 *       ──► GhostSession.offer ──► SuggestionManager ──► GhostLayer / StatusStrip
 *   Tab ──► LevelModel.applySuggestion (ghost/session.ts)
 *   idle ──► Patrol (agent, start → frontier) ──► blocked ──► patrol FillRequest
 *       ──► verifyPatrolFix (send-back, then the local ≤3-tile repair) ──► Fix ghost
 *
 * Every step is logged through the research log: session (first), place / erase,
 * fill.call (one per model call, with the verdict stage and send-back;
 * `superseded: true` + error "superseded" when the call was aborted or its
 * answer dropped before showing, `reason` saying why: "stale: cells drawn",
 * "stale: all cells drawn", "stale: nothing new", "stale: newer shown", "stale: newer declined",
 * "stale: area left", "stale: too old", "aborted: over maxInFlight", "skipped: newer held",
 * "cancelled"; a trip cancelled by Play / load / cancel() still writes its
 * "cancelled" fill.call, a trip settling after dispose() writes nothing),
 * ghost.show / ghost.end (ghost/session.ts), patrol, play.*, undo / redo, save
 * (editor). Events logged before the session resolves are buffered and written
 * after the `session` event.
 *
 * Config precedence: DEFAULT_CONFIG ← URL params (?filler=, ?proxy=,
 * ?callTimeoutMs=, ?timing=) ← GET /session overrides (launcher token, G-33). The
 * status strip never names the filler. filler "none" = human-only editing: no
 * calls, no patrol, no ghosts. "llm" needs a session token (?token=); without
 * one the session runs as "none" (the proxy would refuse every call).
 *
 * Two layers:
 *   FillLoop     — Phaser-free orchestration (Node-testable).
 *   PewterApp    — boot glue: session token, config, EventLog, fillers,
 *                  agent, and the Phaser ghost session once the editor is ready.
 *
 * Timing (config.timing, suggest/timing/policy.ts): the TimingPolicy is the
 * manager's Timer ("llm" confidence, "cdhf" acceptance predictor, "jev" polled
 * cheap model), the loop's call gate (CDHF stage 1 skips an auto/tidy call
 * before it starts) and, for "jev", a poller that may `nudge` the loop.
 */
import {
  AgentClient,
  type AgentQuery,
  type AgentResult,
} from "@physsim";
import type {
  FillMode,
  FillRequest,
  Filler,
  FillerName,
  GhostHistoryItem,
  GhostOutcome,
  LevelSnapshot,
  LogEvent,
  PlacementEvent,
  Suggestion,
  TimingPolicyName,
  VerdictStage,
  VerifiedSuggestion,
} from "./contracts";
import { REPLAY_VERSION } from "./contracts";
import type { EditorApi } from "./editor/api";
import { cleanIntent } from "./fill/intent";
import { BRIEF_VERSION, BriefCache, measureRequestWindow, type Brief } from "./fill/brief";
import { describeComputedContext } from "./fill/context";
import { AlgoFiller } from "./fill/AlgoFiller";
import { FillerRegistry, StubFiller, type ActiveFiller } from "./fill/Filler";
import { MarkovFiller } from "./fill/MarkovFiller";
import { requestHash } from "./fill/hash";
import {
  CANCELLED,
  FillScheduler,
  LLMFiller,
  fillCallEvent,
  type DetailedFiller,
  type FillCallEvent,
  type FillResult,
} from "./fill/LLMFiller";
import { PROMPT_VERSION } from "./fill/prompt";
import {
  OfferLedger,
  freshness,
  reconcileAnswer,
  reconcileCells,
  snapshotReader,
  type AnswerContext,
} from "./fill/reconcile";
import { PlacementStream } from "./fill/stream";
import { buildFillRequest } from "./fill/window";
import type { DevFillInfo } from "./ghost/devOverlay";
import type { GhostSession, GhostSessionOptions } from "./ghost/session";
import type { LevelModel } from "./level/LevelModel";
import { EventLog, setActiveLog } from "./research/log";
import { ConsoleTrace } from "./research/consoleTrace";
import { startReplayRecording, traceRequested } from "./research/replayRecording";
import { fetchSession, readTokenFromUrl, type SessionInfo } from "./research/session";
import { applyOverrides, config as liveConfig, DEFAULT_CONFIG, type GhostConfig } from "./suggest/config";
import type { ManagerListeners, OfferOptions, OfferResult } from "./suggest/SuggestionManager";
import { ProxyJevClient } from "./suggest/timing/jev";
import { isTimingPolicy, TimingPolicy } from "./suggest/timing/policy";
import {
  Patrol,
  patrolRequest,
  verifyPatrolFix,
  type PatrolBlocked,
  type PatrolReport,
  type TimerApi,
} from "./verify/patrol";
import { verifyWithSendBack, type AttemptVerdict, type VerifyDeps, type VerifyOutcome } from "./verify/pipeline";
import type { AgentLike } from "./verify/playability";
import type { RecentGhost } from "./verify/validate";

// ---------------------------------------------------------------------------
// Config resolution (G-33)
// ---------------------------------------------------------------------------

const FILLER_VALUES: readonly GhostConfig["filler"][] = ["llm", "algo", "markov", "stub", "none"];

/**
 * Config overrides from the page URL: ?filler=stub|llm|markov|none|algo,
 * ?proxy=<url>, ?callTimeoutMs=<ms>, ?tidyIdleMs=<ms> (0 = no tidy calls),
 * ?timing=llm|cdhf|jev|always.
 * Unknown or malformed values are ignored.
 */
export function urlOverrides(search: string | URLSearchParams): Partial<GhostConfig> {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  const out: Partial<GhostConfig> = {};
  const filler = p.get("filler");
  if (filler && (FILLER_VALUES as readonly string[]).includes(filler)) out.filler = filler as GhostConfig["filler"];
  const proxy = p.get("proxy");
  if (proxy && /^https?:\/\/[^\s]+$/i.test(proxy)) out.proxyUrl = proxy.replace(/\/+$/, "");
  const timeout = Number(p.get("callTimeoutMs"));
  if (p.has("callTimeoutMs") && Number.isFinite(timeout) && timeout > 0) out.callTimeoutMs = Math.round(timeout);
  const tidy = Number(p.get("tidyIdleMs"));
  if (p.has("tidyIdleMs") && Number.isFinite(tidy) && tidy >= 0) out.tidyIdleMs = Math.round(tidy);
  const timing = p.get("timing");
  if (isTimingPolicy(timing)) out.timing = timing;
  return out;
}

/**
 * DEFAULT_CONFIG ← URL overrides ← the proxy's per-token overrides (only when
 * the proxy actually answered; the local fallback's condition is ignored).
 */
export function resolveConfig(
  url: Partial<GhostConfig>,
  session: Pick<SessionInfo, "fromProxy" | "overrides"> | null,
  base: GhostConfig = DEFAULT_CONFIG,
): GhostConfig {
  const out: GhostConfig = { ...structuredClone(base), ...url };
  if (session?.fromProxy) Object.assign(out, session.overrides);
  return out;
}

// ---------------------------------------------------------------------------
// Buffered research log
// ---------------------------------------------------------------------------

export interface LogTarget {
  log(e: LogEvent): void;
}

/**
 * The editor's logger. Until `open()` it buffers (the session id comes from
 * the proxy, and the `session` event must be first); then it writes the
 * session event, the buffer, and everything after straight to the target.
 */
export class SessionLog {
  private pending: LogEvent[] = [];
  private target: LogTarget | null = null;
  /** Events dropped because the pre-session buffer was full. */
  dropped = 0;
  /** Sees every event as it is logged, before buffering (the console trace). Never throws into the editor. */
  tap: ((e: LogEvent) => void) | null = null;

  constructor(private readonly maxPending = 5000) {}

  readonly log = (e: LogEvent): void => {
    try {
      this.tap?.(e);
    } catch {
      /* a broken tap must not stop the log */
    }
    if (this.target) {
      try {
        this.target.log(e);
      } catch {
        /* never throw into the editor */
      }
      return;
    }
    if (this.pending.length >= this.maxPending) {
      this.dropped++;
      return;
    }
    this.pending.push(e);
  };

  get isOpen(): boolean {
    return this.target !== null;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  open(target: LogTarget, sessionEvent: Extract<LogEvent, { type: "session" }>): void {
    if (this.target) return;
    target.log(sessionEvent);
    for (const e of this.pending.splice(0)) target.log(e);
    this.target = target;
  }
}

/** The `session` event (first in every log). The config is copied, never the token. */
export function sessionEvent(
  info: { sessionId: string; filler: FillerName | "none"; t: number; commit?: string },
  cfg: GhostConfig,
): Extract<LogEvent, { type: "session" }> {
  return {
    type: "session",
    t: info.t,
    sessionId: info.sessionId,
    commit: info.commit ?? buildCommit(),
    promptVersion: PROMPT_VERSION,
    briefVersion: BRIEF_VERSION,
    model: cfg.model,
    filler: info.filler,
    config: structuredClone(cfg) as unknown as Record<string, unknown>,
    replay: REPLAY_VERSION,
    startedAt: Date.now(),
  };
}

/**
 * Build commit for the session event. ONLY a static property read (VITE_COMMIT):
 * reading the whole env object makes Vite inline every VITE_*
 * variable into the bundle (VITE_LLM_API_KEY included).
 */
function buildCommit(): string {
  try {
    return import.meta.env.VITE_COMMIT || "dev";
  } catch {
    return "dev";
  }
}

// ---------------------------------------------------------------------------
// FillLoop
// ---------------------------------------------------------------------------

/** What the loop needs from the ghost session (GhostSession fits). */
export interface GhostSink {
  offer(s: VerifiedSuggestion, o?: OfferOptions): OfferResult;
  reportFill?(info: DevFillInfo & { levelGuess?: string }): void;
}

/** The agent: section verification and whole-level patrol (AgentClient fits). */
export interface LoopAgent extends AgentLike {
  patrol(q: AgentQuery, o?: { signal?: AbortSignal }): Promise<AgentResult>;
}

export interface FillLoopOptions {
  model: LevelModel;
  agent: LoopAgent;
  registry: FillerRegistry;
  log: (e: LogEvent) => void;
  config?: () => GhostConfig;
  /** Session clock, same base as PlacementEvent.t (default performance.now). */
  clock?: () => number;
  timers?: TimerApi;
  /** Run whole-level patrol on idle (default true; also needs kinds.fix and an active filler). */
  patrol?: boolean;
  /** Called after every finished fill (tests, dev tools). */
  onOutcome?: (o: FillOutcome) => void;
  /**
   * May a call in this mode start now? (TimingPolicy.gate: CDHF stage 1.)
   * False skips the call before a request is built; the gate logs why.
   */
  gate?: (mode: FillMode) => boolean;
}

/** One finished trip through the loop. */
export interface FillOutcome {
  mode: FillMode;
  request: FillRequest;
  /** Request sequence number in this loop (higher = built later). */
  seq: number;
  result: FillResult;
  verify?: VerifyOutcome;
  offer?: OfferResult;
  /** The call was aborted, or its answer was dropped before it could be offered. */
  superseded: boolean;
  /**
   * Why, when superseded (the fill.call `reason`): a reconciliation reason
   * ("stale: ...", fill/reconcile.ts STALE), "aborted: over maxInFlight" or "cancelled".
   */
  dropReason?: string;
  /** Answer items trimmed because the person drew exactly them after the request. */
  trimmed?: number;
  /** fill.call events written for this trip (first call, then the send-back). */
  events: FillCallEvent[];
}

interface EndedGhost {
  s: VerifiedSuggestion;
  outcome: GhostOutcome;
  patterns?: string[];
}

const isAbort = (e: unknown) => !!e && typeof e === "object" && (e as { name?: unknown }).name === "AbortError";
const defaultClock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const defaultTimers: TimerApi = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Outcome the model can learn from: accepted/partial count as kept, the rest not. */
const HISTORY_KEEP = 12;

export class FillLoop {
  readonly stream: PlacementStream;
  readonly briefCache = new BriefCache();
  readonly patrol: Patrol;
  private readonly o: FillLoopOptions;
  private readonly cfg: () => GhostConfig;
  private readonly clock: () => number;
  private readonly timers: TimerApi;
  private readonly schedulers = new Map<Filler, FillScheduler>();
  private readonly tags = new Map<string, string[]>();
  private ended: EndedGhost[] = [];
  private ghost: GhostSink | null = null;
  private debounce: unknown = null;
  /** One tidy call after the person stops placing (config.tidyIdleMs). */
  private tidyTimer: unknown = null;
  /** Ghosts on screen now (a tidy call waits while one is showing). */
  private readonly showing = new Set<string>();
  /** A placement arrived inside the coalescing window after the leading call. */
  private trailing = false;
  /** Trips in flight (call, reconciliation, verification); cancel() aborts them all. */
  private readonly trips = new Set<AbortController>();
  /** Request sequence numbers: answers arrive out of order, this says which request is newer. */
  private seq = 0;
  /** Verified answers offered to the ghost and newer declines, for "stale: newer shown / newer declined". */
  private readonly offers = new OfferLedger();
  /** The person's recent placements, numbered, for "stale: area left" (oldest first). */
  private placed: { n: number; x: number; y: number }[] = [];
  private placedCount = 0;
  private lastGuess: string | undefined;
  private intentText = "";
  private patrolOn = false;
  private paused = false;
  private suspended = false;
  private disposed = false;
  private readonly cleanups: (() => void)[] = [];
  /**
   * Counters for dev tools and tests. superseded: trips whose call was aborted
   * or whose answer was dropped before the offer; stale: answers (first or
   * send-back) dropped by reconciliation; trimmed: answers shortened to the
   * cells not yet drawn.
   */
  readonly stats = {
    requests: 0,
    superseded: 0,
    stale: 0,
    trimmed: 0,
    verified: 0,
    offered: 0,
    shown: 0,
    patrolFixes: 0,
    errors: 0,
  };
  /** Last finished trip (dev tools). */
  last: FillOutcome | null = null;

  constructor(o: FillLoopOptions) {
    this.o = o;
    this.cfg = o.config ?? (() => liveConfig);
    this.clock = o.clock ?? defaultClock;
    this.timers = o.timers ?? defaultTimers;
    const model = o.model;

    // The stream subscribes first, so it holds a placement before the loop reacts to it.
    this.stream = new PlacementStream({ clock: this.clock });
    this.cleanups.push(this.stream.attach(model));
    this.cleanups.push(model.onPlacement((e) => this.onPlacement(e)));
    this.cleanups.push(
      model.subscribe((ch) => {
        if (ch.source === "load") {
          this.stream.reset();
          this.cancel();
          this.offers.clear();
          this.placed = [];
          this.ended = [];
          this.tags.clear();
          this.lastGuess = undefined;
          this.briefCache.clear();
        }
      }),
    );

    const liveCfg = this.cfg;
    this.patrol = new Patrol({
      level: model,
      agent: o.agent,
      config: {
        get patrolIdleMs() {
          return liveCfg().patrolIdleMs;
        },
        get patrolCapMs() {
          return liveCfg().patrolCapMs;
        },
      },
      frontier: () => this.patrolFrontier(),
      log: (e) => this.o.log(e),
      onBlocked: (b) => {
        if (!this.halted && this.enabled) void this.run("patrol", b);
      },
      clock: this.clock,
      timers: this.timers,
    });
    this.syncPatrol();
  }

  // ------------------------------------------------------------ wiring

  /** Attach (or detach) the ghost session that shows verified suggestions. */
  setGhost(g: GhostSink | null): void {
    this.ghost = g;
    if (!g) this.cancel();
  }

  /** Listeners to pass to the ghost session (startGhost(api, { listeners })). */
  readonly managerListeners: ManagerListeners = {
    onShow: (s) => {
      this.stats.shown++;
      this.showing.add(s.id);
    },
    onEnd: (s, outcome) => {
      this.showing.delete(s.id);
      this.ended.push({ s, outcome, patterns: this.tags.get(s.id) });
      if (this.ended.length > HISTORY_KEEP) {
        const gone = this.ended.shift();
        if (gone && !this.ended.some((e) => e.s.id === gone.s.id)) this.tags.delete(gone.s.id);
      }
    },
  };

  /** The active filler name ("none" = human-only). */
  get activeFiller(): ActiveFiller {
    return this.o.registry.activeName;
  }

  get enabled(): boolean {
    return !this.disposed && this.o.registry.active !== undefined;
  }

  /** Re-read config.filler / kinds and start or stop patrol accordingly. */
  refresh(): void {
    this.o.registry.useConfig(this.cfg());
    if (!this.enabled) this.cancel();
    this.syncPatrol();
  }

  /** The builder's stated goal for the level ("" = none). */
  get intent(): string {
    return this.intentText;
  }

  /** Set the goal; answers already in flight were made without it, so they are dropped. */
  setIntent(raw: string): void {
    const next = cleanIntent(raw);
    if (next === this.intentText) return;
    this.intentText = next;
    this.briefCache.clear();
    this.cancel();
  }

  /** Play mode: no fills and no patrol while the knight runs. */
  setPaused(on: boolean): void {
    this.paused = on;
    if (on) this.cancel();
    this.syncPatrol();
  }

  /**
   * Dev / e2e: keep the ghost UI but make no calls and run no patrol (the
   * ghost e2e check drives the layer with hand-made suggestions). Independent
   * of Play, which pauses and resumes on its own.
   */
  setSuspended(on: boolean): void {
    this.suspended = on;
    if (on) this.cancel();
    this.syncPatrol();
  }

  private get halted(): boolean {
    return this.paused || this.suspended;
  }

  /** Calls can start now: a filler is active and nothing (Play, suspend) halts the loop. */
  get running(): boolean {
    return this.enabled && !this.halted;
  }

  /**
   * One auto call if nothing is in flight (the Jev said "suggest" during a
   * pause with no ghost ready). It is an ordinary auto call, gate included.
   */
  nudge(): void {
    if (this.running && this.trips.size === 0) void this.run("auto");
  }

  /** Ctrl+Space with nothing held: ask now. */
  request(): Promise<FillOutcome | null> {
    this.clearDebounce();
    return this.run("requested");
  }

  /** Abort every fill / verification in flight and any pending speculative fill (logged "cancelled"). */
  cancel(): void {
    this.clearDebounce();
    for (const c of this.trips) c.abort(CANCELLED);
    this.trips.clear();
    for (const s of this.schedulers.values()) s.cancel();
  }

  /** Trips (calls, reconciliation, verification) in flight now. */
  get inFlight(): number {
    return this.trips.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancel();
    this.patrol.stop();
    this.disposed = true;
    for (const c of this.cleanups.splice(0)) c();
  }

  /** Past ghosts for FillRequest.lastGhosts (oldest first, with validator pattern tags). */
  lastGhosts(n = this.cfg().historyCount): GhostHistoryItem[] {
    return this.ended.slice(-Math.max(0, n)).map(({ s, outcome, patterns }) => {
      const g: GhostHistoryItem = { kind: s.kind, label: s.label, outcome };
      if (patterns?.length) g.patterns = [...patterns];
      return g;
    });
  }

  /** Past ghosts for the validator's repeat check (oldest first). */
  recentGhosts(n = this.cfg().historyCount): RecentGhost[] {
    return this.ended.slice(-Math.max(0, n)).map(({ s, patterns }) => ({
      kind: s.kind,
      adds: s.adds,
      removes: s.removes,
      entities: s.entities,
      patterns,
    }));
  }

  /** Build the request the filler would get now (exported for tests and dev tools). */
  buildRequest(mode: FillMode, blocked?: PatrolBlocked): FillRequest {
    const tidy = mode === "tidy";
    const model = this.o.model;
    const cfg = this.cfg();
    const lastGhosts = this.lastGhosts(cfg.historyCount);
    let brief: Brief | null = null;
    try {
      brief = this.briefCache.get({
        level: model.snapshot(),
        revision: model.revision,
        frontierX: this.stream.frontier(model)?.x,
        focusX: blocked?.blockedAt.x,
        lastGhosts,
        intent: this.intentText,
        lastGuess: this.lastGuess,
        historyCount: cfg.historyCount,
      });
    } catch (e) {
      console.warn("brief failed; sending the placeholder brief", e);
    }
    const base = buildFillRequest(model, this.stream, {
      mode,
      brief: brief?.text,
      briefVersion: brief?.version,
      measure: measureRequestWindow,
      lastGhosts,
      blockedAt: blocked?.blockedAt,
      historyCount: cfg.historyCount,
      recentCount: cfg.recentCount,
      cols: tidy ? cfg.tidyCols : cfg.windowCols,
      rows: tidy ? cfg.tidyRows : cfg.windowRows,
      focus: tidy ? this.recentCentre() : undefined,
    });
    const ctx = describeComputedContext(base);
    if (ctx) base.computedContext = ctx;
    return blocked ? patrolRequest(base, blocked) : base;
  }

  // ------------------------------------------------------------ internals

  private onPlacement(e: PlacementEvent): void {
    this.o.log({ ...e, type: e.tool === "erase" ? "erase" : "place" });
    // Where the person is drawing, for "stale: area left" (only the latest one
    // after a request matters; a few hundred cover any answer's lifetime).
    this.placed.push({ n: this.placedCount++, x: e.x, y: e.y });
    if (this.placed.length > 256) this.placed.splice(0, this.placed.length - 256);
    if (!this.enabled || this.halted) return;
    // Speculative: every placement asks again. Older calls keep running and
    // their answers are reconciled when they arrive. The first placement after
    // a quiet spell calls at once (leading edge, no wait); placements that
    // follow inside fillDebounceMs (a drag) are coalesced into one trailing
    // call when the window closes.
    const ms = Math.max(0, this.cfg().fillDebounceMs);
    if (this.debounce === null && this.cfg().fillLeadingEdge !== false) {
      this.trailing = false;
      void this.run("auto");
    } else {
      if (this.debounce !== null) this.timers.clear(this.debounce);
      this.trailing = true;
    }
    this.debounce = this.timers.set(() => {
      this.debounce = null;
      if (this.trailing) {
        this.trailing = false;
        void this.run("auto");
      }
    }, ms);
    this.armTidy();
  }

  private clearDebounce(): void {
    if (this.debounce !== null) this.timers.clear(this.debounce);
    this.debounce = null;
    this.trailing = false;
    this.clearTidy();
  }

  /**
   * (Re)start the tidy timer: once the person has stopped placing for
   * tidyIdleMs, one call looks over what they drew for a fix (move, remove,
   * repair). Auto calls nearly always continue the stroke, so without this the
   * model is never asked about what is already there.
   */
  private armTidy(): void {
    this.clearTidy();
    const cfg = this.cfg();
    if (!(cfg.tidyIdleMs > 0) || !cfg.kinds.fix) return;
    this.tidyTimer = this.timers.set(() => {
      this.tidyTimer = null;
      if (!this.enabled || this.halted || this.showing.size > 0) return;
      void this.run("tidy");
    }, cfg.tidyIdleMs);
  }

  private clearTidy(): void {
    if (this.tidyTimer !== null) this.timers.clear(this.tidyTimer);
    this.tidyTimer = null;
  }

  /** The middle of the person's recent placements (tidy window focus). */
  private recentCentre(): { x: number; y: number } | undefined {
    const last = this.placed.slice(-24);
    if (last.length === 0) return undefined;
    const xs = last.map((p) => p.x);
    const ys = last.map((p) => p.y);
    return {
      x: Math.round((Math.min(...xs) + Math.max(...xs)) / 2),
      y: Math.round((Math.min(...ys) + Math.max(...ys)) / 2),
    };
  }

  private syncPatrol(): void {
    const want =
      !this.disposed && !this.halted && this.o.patrol !== false && this.enabled && this.cfg().kinds.fix;
    if (want && !this.patrolOn) this.patrol.start();
    else if (!want && this.patrolOn) this.patrol.stop();
    this.patrolOn = want;
  }

  /**
   * Patrol goes from the start to the person's frontier: the stream's frontier,
   * else the rightmost column the person or Ghost authored. Never the template
   * goal platform: an untouched starter level is not "blocked".
   */
  private patrolFrontier(): number {
    const model = this.o.model;
    const f = this.stream.frontier(model);
    let x = f?.x ?? -1;
    if (x < 0) {
      for (let cx = model.w - 1; cx >= 0 && x < 0; cx--)
        for (let y = 0; y < model.h; y++)
          if (model.tileAt(cx, y) !== 0 && model.authorAt(cx, y) !== 0) {
            x = cx;
            break;
          }
    }
    return x < 0 ? model.start.x : x;
  }

  private schedulerFor(f: Filler): FillScheduler {
    let s = this.schedulers.get(f);
    if (!s) {
      s = new FillScheduler(f, {
        clock: this.clock,
        maxInFlight: () => this.cfg().maxInFlight,
        holdWhenFull: () => this.cfg().holdWhenFull,
      });
      this.schedulers.set(f, s);
    }
    return s;
  }

  /** The reconciliation context of a trip, read now (config is live). */
  private answerContext(seq: number, requestedAt: number, placedBefore: number): AnswerContext {
    const cfg = this.cfg();
    return {
      seq,
      requestedAt,
      now: this.clock(),
      ledger: this.offers,
      maxAgeMs: cfg.maxAnswerAgeMs,
      margin: cfg.cooldownMarginTiles,
      placementsSince: this.placed.filter((p) => p.n >= placedBefore),
      localityTiles: cfg.newStructureTiles,
    };
  }

  /**
   * One trip: request → filler → reconcile → verifier → manager. Never
   * rejects. Trips overlap: a newer placement starts a new trip and leaves
   * this one running, so its answer may arrive after newer ones.
   */
  private async run(mode: FillMode, blocked?: PatrolBlocked): Promise<FillOutcome | null> {
    const filler = this.o.registry.active;
    if (!filler || this.disposed || this.halted) return null;
    if (this.o.gate && !this.o.gate(mode)) return null;
    // Calls to a filler that is no longer active are cancelled. Calls to this
    // one keep running (speculation); FillScheduler caps them at maxInFlight.
    for (const [f, s] of this.schedulers) if (f !== filler) s.cancel();
    const ctrl = new AbortController();
    this.trips.add(ctrl);
    this.stats.requests++;

    const seq = ++this.seq;
    const requestedAt = this.clock();
    /** Placements numbered from here on came after this request. */
    const placedBefore = this.placedCount;
    let request: FillRequest;
    /** The level the request describes (what the answer is reconciled against). */
    let then: LevelSnapshot;
    try {
      request = this.buildRequest(mode, blocked);
      then = this.o.model.snapshot();
    } catch (e) {
      this.stats.errors++;
      console.error("fill request could not be built", e);
      this.trips.delete(ctrl);
      return null;
    }

    const result = await this.schedulerFor(filler).schedule(request);
    const events: FillCallEvent[] = [];
    const finish = (o: Omit<FillOutcome, "events" | "mode" | "request" | "result" | "seq">): FillOutcome => {
      this.trips.delete(ctrl);
      const out: FillOutcome = { mode, request, seq, result, events, ...o };
      // After dispose() the session is over: a trip settling late reports nothing.
      if (this.disposed) return out;
      if (out.superseded) this.stats.superseded++;
      this.last = out;
      try {
        this.o.onOutcome?.(out);
      } catch {
        /* ignore */
      }
      return out;
    };
    const writeCall = (r: FillResult, req: FillRequest, extra: Partial<FillCallEvent> = {}) => {
      const ev = { ...fillCallEvent(r, req, this.clock()), ...extra } as FillCallEvent;
      for (const k of Object.keys(ev) as (keyof FillCallEvent)[]) if (ev[k] === undefined) delete ev[k];
      events.push(ev);
      if (!this.disposed) this.o.log(ev);
    };
    /** The same result, marked as dropped before showing (fill.call superseded + reason). */
    const dropped = (r: FillResult, reason: string): FillResult => ({ ...r, superseded: true, supersededReason: reason });

    if (result.superseded || ctrl.signal.aborted) {
      // Aborted: over maxInFlight (FillScheduler) or cancelled (Play, load, cancel()).
      result.superseded = true;
      result.supersededReason ??= CANCELLED;
      writeCall(result, request);
      return finish({ superseded: true, dropReason: result.supersededReason });
    }
    const guess = result.suggestion?.levelGuess ?? result.answer?.levelGuess;
    if (guess) this.lastGuess = guess;

    // Reconcile with the level as it is now: drop a stale answer, trim cells
    // the person has drawn exactly as proposed (fill/reconcile.ts).
    const thenCells = snapshotReader(then);
    const asFix = (s: Suggestion | null): Suggestion | null =>
      // Patrol answers are fixes whatever they say; tidy keeps only fixes.
      !s ? s : mode === "patrol" ? { ...s, kind: "fix" } : mode === "tidy" && s.kind !== "fix" ? null : s;
    let answer = asFix(result.suggestion);
    let trimmed = 0;
    if (answer) {
      this.offers.prune(this.clock() - this.cfg().maxAnswerAgeMs);
      const rc = reconcileAnswer(answer, thenCells, this.o.model, this.answerContext(seq, requestedAt, placedBefore));
      if (!rc.suggestion) {
        const reason = rc.reason ?? "stale";
        this.stats.stale++;
        writeCall(dropped(result, reason), request);
        this.report(mode, filler, { ...result, error: reason }, undefined);
        return finish({ superseded: true, dropReason: reason, trimmed: rc.trimmed });
      }
      answer = rc.suggestion;
      trimmed = rc.trimmed;
      if (trimmed) this.stats.trimmed++;
    }

    if (!answer) {
      // A plain decline (act:false, no error) settles this request's window:
      // an older answer for the same area arriving later is stale.
      if (mode !== "patrol" && mode !== "tidy" && result.answer?.act === false && !result.error && !result.timedOut) {
        const { origin: o, size: z } = request;
        this.offers.recordDecline(seq, { x0: o.x, y0: o.y, x1: o.x + z.w - 1, y1: o.y + z.h - 1 }, this.clock());
      }
      writeCall(result, request);
      this.report(mode, filler, result, undefined);
      // Patrol with no model answer still gets the local repair.
      if (!blocked) return finish({ superseded: false });
    }

    // Send-back calls go to the same filler; their results are logged as their
    // own fill.call. A send-back asks about the same level as the first request,
    // so its answer is reconciled the same way.
    const sendBacks: { r: FillResult; req: FillRequest; stale?: string }[] = [];
    const sendBackFiller = {
      fill: async (req: FillRequest, signal?: AbortSignal): Promise<Suggestion | null> => {
        const r = await this.detailedFill(filler, req, signal);
        const sb: (typeof sendBacks)[number] = { r, req };
        sendBacks.push(sb);
        if (signal?.aborted) {
          const e = new Error("superseded");
          e.name = "AbortError";
          throw e;
        }
        const s = asFix(r.suggestion);
        if (!s) return null;
        const rc = reconcileCells(s, thenCells, this.o.model);
        if (!rc.suggestion) {
          sb.stale = rc.reason;
          this.stats.stale++;
        }
        return rc.suggestion;
      },
    };
    const deps: VerifyDeps = {
      agent: this.o.agent,
      config: this.cfg(),
      signal: ctrl.signal,
      validate: { lastGhosts: this.recentGhosts(), frontierX: this.stream.frontier(this.o.model)?.x },
    };

    // Verify against the level as it is NOW: the answer has to fit what the
    // person has drawn since the request, not the level they were asked about.
    const now = this.o.model.snapshot();
    let verify: VerifyOutcome;
    try {
      verify = blocked
        ? await verifyPatrolFix(now, request, answer, sendBackFiller, blocked, deps)
        : await verifyWithSendBack(now, request, answer, sendBackFiller, deps);
    } catch (e) {
      const aborted = isAbort(e);
      const fail: Partial<FillCallEvent> = aborted ? {} : { error: errText(e) };
      if (result.suggestion) writeCall(aborted ? dropped(result, CANCELLED) : result, request, fail);
      for (const sb of sendBacks) writeCall(aborted ? dropped(sb.r, CANCELLED) : sb.r, sb.req, { sendBack: true, ...fail });
      if (!aborted) {
        this.stats.errors++;
        console.error("verification failed", e);
      }
      return finish({ superseded: aborted, dropReason: aborted ? CANCELLED : undefined, trimmed });
    }

    const v = verify.verified;
    const final = verify.verdicts[verify.verdicts.length - 1] as (AttemptVerdict & { tags?: string[] }) | undefined;
    // Verification takes time (the agent, maybe a send-back): a newer answer
    // may have been offered meanwhile, or this one may have grown too old.
    let late: string | null = null;
    if (v) late = ctrl.signal.aborted ? CANCELLED : freshness(v, this.answerContext(seq, requestedAt, placedBefore));
    /** Mark the call whose answer was verified when that answer is dropped late. */
    const lateFor = (attempt: number, r: FillResult): FillResult =>
      late && final?.attempt === attempt ? dropped(r, late) : r;

    const verdictOf = (attempt: number) => verify.verdicts.find((x) => x.attempt === attempt);
    const stageOf = (x: AttemptVerdict | undefined): Partial<FillCallEvent> =>
      x ? { verdictStage: x.ok ? ("ok" as const) : x.stage, ...(x.ok || !x.reason ? {} : { reason: x.reason }) } : {};
    if (result.suggestion) writeCall(lateFor(1, result), request, { ...stageOf(verdictOf(1)), sendBack: verify.sendBack });
    sendBacks.forEach((sb, i) =>
      writeCall(sb.stale ? dropped(sb.r, sb.stale) : lateFor(2 + i, sb.r), sb.req, { ...stageOf(verdictOf(2 + i)), sendBack: true }),
    );

    let offer: OfferResult | undefined;
    if (v) {
      this.stats.verified++;
      if (v.mode === "patrol") this.stats.patrolFixes++;
      if (final?.tags?.length) this.tags.set(v.id, [...final.tags]);
    }
    if (result.suggestion || v) this.report(mode, filler, late ? { ...result, error: late } : result, verify);
    if (v && late) {
      if (late !== CANCELLED) this.stats.stale++;
      return finish({ superseded: true, dropReason: late, verify, trimmed });
    }
    if (v && this.ghost) {
      offer = this.ghost.offer(v, { requestedAt });
      this.stats.offered++;
      // Held or shown: an older answer for this area arriving later is stale.
      if (offer.status !== "dropped") this.offers.record(seq, v, this.clock());
    }
    return finish({ superseded: false, verify, offer, trimmed });
  }

  /** fillDetailed when the filler has it, else an adapted FillResult. */
  private async detailedFill(f: Filler, req: FillRequest, signal?: AbortSignal): Promise<FillResult> {
    const d = f as Partial<DetailedFiller> & Filler;
    if (typeof d.fillDetailed === "function") return d.fillDetailed(req, signal);
    const t0 = this.clock();
    const r: FillResult = {
      suggestion: null,
      answer: null,
      requestHash: "",
      latencyMs: 0,
      samples: 1,
      confidenceSource: "stated",
      dropped: [],
      aborted: false,
      timedOut: false,
      superseded: false,
    };
    try {
      r.suggestion = await f.fill(req, signal);
    } catch (e) {
      if (isAbort(e) || signal?.aborted) r.aborted = true;
      r.error = isAbort(e) ? "aborted" : errText(e);
    }
    r.requestHash = r.suggestion?.requestHash || (await requestHash(req).catch(() => ""));
    r.latencyMs = this.clock() - t0;
    return r;
  }

  private report(mode: FillMode, filler: Filler, r: FillResult, verify: VerifyOutcome | undefined): void {
    if (!this.ghost?.reportFill) return;
    const s = verify?.verified ?? r.suggestion;
    const last = verify?.verdicts[verify.verdicts.length - 1];
    const info: DevFillInfo & { levelGuess?: string } = {
      t: this.clock(),
      filler: s?.filler ?? filler.name,
      mode,
      act: r.answer ? r.answer.act : r.suggestion ? true : r.error ? null : false,
      latencyMs: r.latencyMs,
    };
    if (s) {
      info.kind = s.kind;
      info.label = s.label;
      info.confidence = s.confidence;
      info.cells = s.adds.length + s.removes.length + s.entities.length;
    }
    if (last) {
      info.verdictStage = verify?.verified ? "ok" : (last.stage as VerdictStage);
      if (!last.ok && last.reason) info.reason = last.reason;
    }
    if (verify) info.attempts = verify.attempts + (verify.usedFallback ? 1 : 0);
    if (r.error) info.error = r.error;
    const guess = r.suggestion?.levelGuess ?? r.answer?.levelGuess;
    if (guess) info.levelGuess = guess;
    try {
      this.ghost.reportFill(info);
    } catch {
      /* dev overlay only */
    }
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Fillers for a session
// ---------------------------------------------------------------------------

export interface RegistryOptions {
  sessionId: string;
  token: string | null;
  fetch?: typeof fetch;
}

/**
 * The fillers this session can use. LLM only with a token (the proxy refuses
 * calls without one); "algo" (fill/AlgoFiller.ts, the rule-based generator of
 * the no-AI study condition) and "markov" (fill/MarkovFiller.ts) always: they
 * make no calls.
 */
export function buildRegistry(cfg: GhostConfig, o: RegistryOptions): FillerRegistry {
  const reg = new FillerRegistry();
  reg.register(new StubFiller());
  // Held as long as a model call would take, so speed does not give the condition away.
  reg.register(new AlgoFiller({ delay: () => ({ medianMs: liveConfig.algoDelayMedianMs, sigma: liveConfig.algoDelaySigma }) }));
  reg.register(new MarkovFiller());
  if (o.token) reg.register(new LLMFiller({ sessionId: o.sessionId, token: o.token, fetch: o.fetch }));
  reg.useConfig(cfg);
  return reg;
}

/**
 * In development (`npm run dev` / `npm run dev:ai`) the editor uses the local
 * proxy's built-in "dev" token, so AI suggestions work at http://localhost:5173/
 * with no URL parameters. The proxy only accepts "dev" when PROXY_OPEN=1.
 *
 * Not used when: the page sets ?token= or ?filler= (a launcher link or a test
 * pins its own session), it is a production build, the app was constructed
 * with an explicit `search` (unit tests), or the browser is automated
 * (Playwright) unless ?devtoken=1 asks for it.
 */
export function autoDevToken(params: URLSearchParams, fromPage: boolean): string | null {
  if (!fromPage || !import.meta.env.DEV) return null;
  if (params.has("filler")) return null;
  const automated = typeof navigator !== "undefined" && (navigator as Navigator & { webdriver?: boolean }).webdriver === true;
  if (automated && params.get("devtoken") !== "1") return null;
  return "dev";
}

// ---------------------------------------------------------------------------
// PewterApp: boot glue
// ---------------------------------------------------------------------------

export interface PewterAppOptions {
  model: LevelModel;
  /** location.search (default the page's). */
  search?: string;
  fetch?: typeof fetch;
  /** Agent (default a Web Worker AgentClient). */
  agent?: LoopAgent;
  /** Start the ghost on the editor (default ghost/session.ts startGhost, loaded lazily with Phaser). */
  startGhost?: (api: EditorApi, opts: GhostSessionOptions) => GhostSession;
  clock?: () => number;
  /** EventLog options (tests). */
  eventLog?: { autoStart?: boolean; fetch?: typeof fetch };
}

/**
 * Owns the session: config, research log, fillers, agent, the fill loop and
 * (once the editor is ready) the Phaser ghost session.
 */
export class PewterApp {
  readonly sessionLog = new SessionLog();
  /** Live console echo of recorded keys, mouse buttons, hovers and edits (?trace=1, or pewterLog.trace()). */
  readonly trace: ConsoleTrace;
  readonly agent: LoopAgent;
  readonly registry = new FillerRegistry();
  readonly loop: FillLoop;
  /** When ghosts appear (config.timing): the ghost manager's Timer and the loop's call gate. */
  readonly timing: TimingPolicy;
  readonly ready: Promise<SessionInfo>;
  eventLog: EventLog | null = null;
  session: SessionInfo | null = null;
  ghost: GhostSession | null = null;
  private readonly o: PewterAppOptions;
  private readonly clock: () => number;
  private readonly cleanups: (() => void)[] = [];

  constructor(o: PewterAppOptions) {
    this.o = o;
    this.clock = o.clock ?? defaultClock;
    const search = o.search ?? (typeof location !== "undefined" ? location.search : "");
    // Defaults ← URL now (the session may override later); the filler stays off until the session resolves.
    const url = urlOverrides(search);
    applyOverrides(resolveConfig(url, null));
    this.trace = new ConsoleTrace({ print: (l) => console.log(l), enabled: traceRequested(search) });
    this.sessionLog.tap = (e) => this.trace.tap(e);
    if (this.trace.enabled) this.trace.announce();
    this.agent = o.agent ?? new AgentClient();
    this.timing = new TimingPolicy({ config: () => liveConfig, clock: this.clock, log: this.sessionLog.log });
    this.cleanups.push(
      o.model.onPlacement((e) => this.timing.placement(e)),
      o.model.subscribe((ch) => {
        if (ch.source === "load") this.timing.reset();
      }),
    );
    this.loop = new FillLoop({
      model: o.model,
      agent: this.agent,
      registry: this.registry,
      log: this.sessionLog.log,
      clock: this.clock,
      gate: (mode) => this.timing.gate(mode),
    });
    const params = new URLSearchParams(search);
    const explicit = params.get("token")?.trim() || readTokenFromUrl() || null;
    const devToken = explicit ? null : autoDevToken(params, o.search === undefined);
    this.ready = this.init(url, explicit ?? devToken, devToken !== null);
  }

  /** The editor's logger (pass to EditorScene / api.log). */
  get log(): (e: LogEvent) => void {
    return this.sessionLog.log;
  }

  private async init(url: Partial<GhostConfig>, token: string | null, autoDev = false): Promise<SessionInfo> {
    const info = await fetchSession({
      proxyUrl: liveConfig.proxyUrl,
      token,
      fetch: this.o.fetch,
      timeoutMs: 4000,
      fallbackCondition: liveConfig.filler === "none" ? "none" : (liveConfig.filler as SessionInfo["condition"]),
    });
    if (token && !info.fromProxy) {
      if (autoDev) console.info("Pewter Ghost: no local proxy, so no AI suggestions. Run `npm run dev` (it starts the proxy too; see .env.example).");
      else console.warn(`session: proxy unavailable (${info.error ?? "unknown"}); running locally`);
    }
    const cfg = resolveConfig(url, info);
    applyOverrides(cfg);
    this.session = info;

    const reg = buildRegistry(cfg, { sessionId: info.sessionId, token: info.fromProxy ? info.token : null, fetch: this.o.fetch });
    if (info.fromProxy && info.token) {
      const token = info.token;
      this.timing.setJevClient(new ProxyJevClient({ sessionId: info.sessionId, token, proxyUrl: () => liveConfig.proxyUrl, fetch: this.o.fetch }));
    }
    for (const n of reg.names()) this.registry.register(reg.get(n)!);
    const active = this.registry.useConfig(liveConfig);
    if (active !== cfg.filler) console.info(`session: filler "${cfg.filler}" is not available here; running "${active}"`);

    this.eventLog = new EventLog({
      sessionId: info.sessionId,
      proxyUrl: info.fromProxy ? liveConfig.proxyUrl : null,
      token: info.fromProxy ? info.token : null,
      autoStart: this.o.eventLog?.autoStart,
      fetch: this.o.eventLog?.fetch ?? this.o.fetch,
    });
    setActiveLog(this.eventLog);
    this.sessionLog.open(this.eventLog, sessionEvent({ sessionId: info.sessionId, filler: active, t: this.clock() }, liveConfig));
    this.loop.refresh();
    return info;
  }

  /** Start the ghost on a ready editor. Returns the cleanup for registerGhostStarter. */
  attachEditor(api: EditorApi, start: (api: EditorApi, opts: GhostSessionOptions) => GhostSession): () => void {
    const ghost = start(api, {
      onRequest: () => void this.loop.request(),
      listeners: mergeListeners(this.loop.managerListeners, this.timing.listeners),
      enabled: () => this.loop.enabled,
      timer: this.timing,
    });
    this.ghost = ghost;
    this.loop.setGhost(ghost);
    const offs = [
      // Raw input, camera and level snapshots for session replay (research/replayRecording.ts).
      startReplayRecording(api, this.sessionLog.log, this.clock, { trace: this.trace, eventLog: () => this.eventLog }),
      api.on("play:start", () => this.loop.setPaused(true)),
      api.on("play:end", () => this.loop.setPaused(false)),
      this.timing.attach({
        request: () => this.loop.buildRequest("auto"),
        held: () => ghost.manager.waiting,
        showing: () => ghost.manager.shown !== null,
        active: () => this.loop.running,
        nudge: () => this.loop.nudge(),
      }),
    ];
    return () => {
      for (const off of offs) off();
      this.loop.setGhost(null);
      ghost.dispose();
      if (this.ghost === ghost) this.ghost = null;
    };
  }

  /** Fillers this session can switch to (dev variant switch): the registered ones, then "none". */
  get fillerChoices(): GhostConfig["filler"][] {
    const have = new Set<string>(this.registry.names());
    return FILLER_VALUES.filter((f) => f === "none" || have.has(f));
  }

  /**
   * Switch the filler and/or the timing policy mid-session (dev variant
   * switch, ui/VariantSwitch.ts). Calls in flight are cancelled and the
   * ghost (shown or held) is cleared, so nothing from the old pair appears
   * under the new one; a change is logged as a `variant` event. A filler
   * this session lacks runs as "none". Returns the pair now running.
   */
  setVariant(v: { filler?: GhostConfig["filler"]; timing?: TimingPolicyName }): { filler: ActiveFiller; timing: TimingPolicyName } {
    const before = { filler: this.loop.activeFiller, timing: this.timing.policy };
    const patch: Partial<GhostConfig> = {};
    if (v.filler !== undefined) patch.filler = v.filler;
    if (isTimingPolicy(v.timing)) patch.timing = v.timing;
    applyOverrides(patch);
    this.loop.refresh();
    const now = { filler: this.loop.activeFiller, timing: this.timing.policy };
    if (now.filler === before.filler && now.timing === before.timing) return now;
    this.loop.cancel();
    this.ghost?.manager.reset();
    this.timing.jev?.clear();
    this.sessionLog.log({ type: "variant", t: this.clock(), ...now });
    return now;
  }

  /** Send pending log events now (on unload). */
  flushLog(): Promise<boolean> {
    return this.eventLog ? this.eventLog.flush() : Promise.resolve(false);
  }

  /** Page is going away. */
  unload(): void {
    this.eventLog?.flushOnUnload();
  }

  dispose(): void {
    this.loop.dispose();
    this.timing.dispose();
    for (const c of this.cleanups.splice(0)) c();
    (this.agent as Partial<{ dispose(): void }>).dispose?.();
    this.eventLog?.close();
    setActiveLog(null);
  }
}

/** Both listener sets, called in order (the loop's first). */
export function mergeListeners(a: ManagerListeners, b: ManagerListeners): ManagerListeners {
  type Fn = (...args: unknown[]) => void;
  const out: Record<string, Fn> = {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ManagerListeners>;
  for (const k of keys) {
    const fa = a[k] as Fn | undefined;
    const fb = b[k] as Fn | undefined;
    out[k] = (...args) => {
      fa?.(...args);
      fb?.(...args);
    };
  }
  return out as ManagerListeners;
}

export type { PatrolReport };
