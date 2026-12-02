/**
 * End-to-end benchmark: a simulated designer rebuilds part of a reference
 * level while the real autofill runs beside them.
 *
 * Everything between the designer's strokes and the ghost is the app's own
 * code, wired as PewterApp wires it (minus Phaser): LevelModel ->
 * PlacementStream -> FillLoop (speculative calls, reconcile, verify with the
 * physics agent, one send-back, idle patrol + Fix) -> SuggestionManager with
 * the TimingPolicy as its timer and gate. LLM targets go through the real
 * LLMFiller and an in-process copy of the proxy's /fill handler
 * (proxy/src/handler.ts) to the provider, so prompt rendering, answer parsing
 * and the HTTP contract are all exercised. Local fillers (algo, markov) run
 * as the registry builds them, delay included.
 *
 * The designer (deterministic, real time):
 *   - starts from the reference level with every column from x0 on cleared
 *   - draws the target one column per stroke, left to right, `colMs` apart,
 *     and pauses `pauseMs` after every `burst` columns (where ghosts get a chance)
 *   - looks at each shown ghost for `reactMs`, then presses Tab when at least
 *     `acceptAt` of its cells agree with the reference level (structurally:
 *     solid where the target is solid, empty where it is empty, the same
 *     entity kind within a tile), Esc otherwise
 *   - corrects anything an accepted ghost got wrong when the stroke reaches
 *     that column, so every session ends with the same level
 *
 * Measures: work the ghost saved (cells it placed that the designer then did
 * not have to), corrections it caused, ghosts shown / accepted per minute,
 * agreement of shown ghosts with the target, time to first ghost, calls,
 * superseded and stale calls, errors and call latency.
 *
 * Caveat (in the report): the reference level is one valid answer, not the
 * only one; a sensible ghost that differs from it counts as wrong here.
 */
import { AUTHOR, SOLID_TILES, type Entity, type EntityKind, type Filler, type LevelSnapshot, type LogEvent, type TileId, type VerifiedSuggestion } from "../../../apps/editor/src/contracts";
import { AlgoFiller } from "../../../apps/editor/src/fill/AlgoFiller";
import { FillerRegistry } from "../../../apps/editor/src/fill/Filler";
import { LLMFiller } from "../../../apps/editor/src/fill/LLMFiller";
import { MarkovFiller } from "../../../apps/editor/src/fill/MarkovFiller";
import { parseModelAnswer, renderFillPrompt } from "../../../apps/editor/src/fill/prompt";
import { LevelModel } from "../../../apps/editor/src/level/LevelModel";
import { FillLoop, mergeListeners, type LoopAgent } from "../../../apps/editor/src/session";
import { applyOverrides, config as liveConfig, DEFAULT_CONFIG, type GhostConfig } from "../../../apps/editor/src/suggest/config";
import { ghostCells, type GhostCell } from "../../../apps/editor/src/suggest/geometry";
import { SuggestionManager } from "../../../apps/editor/src/suggest/SuggestionManager";
import { TimingPolicy } from "../../../apps/editor/src/suggest/timing/policy";
import { createHandler } from "../../../proxy/src/handler";
import { StaticTokenStore } from "../../../proxy/src/sessions";
import { MemoryStore } from "../../../proxy/src/store";
import type { Upstream } from "../../../proxy/src/upstream";
import { bootstrap, mean, quantile, type Interval } from "./stats";
import type { Target } from "./targets";

export interface E2ELevel {
  name: string;
  target: LevelSnapshot;
  /** First column the designer builds (everything from here on starts empty). */
  x0: number;
}

export interface DesignerOptions {
  /** Columns the designer draws (from x0). */
  buildCols: number;
  colMs: number;
  burst: number;
  pauseMs: number;
  reactMs: number;
  /** Structural agreement with the target needed to accept a ghost. */
  acceptAt: number;
  /** Idle time after the last column (tidy calls, patrol). */
  tailMs: number;
}

export const DEFAULT_DESIGNER: DesignerOptions = { buildCols: 36, colMs: 450, burst: 6, pauseMs: 4000, reactMs: 700, acceptAt: 0.6, tailMs: 4000 };

export interface E2EOptions {
  designer: DesignerOptions;
  agent: LoopAgent;
  /** Upstream for an LLM target. */
  upstream: (t: Target) => Upstream;
  log: (s: string) => void;
  /** App config changes for the run (default: the app's DEFAULT_CONFIG). */
  config?: Partial<GhostConfig>;
  /** Session clock (default performance.now). */
  clock?: () => number;
}

export interface GhostRecord {
  id: string;
  kind: string;
  mode: string;
  filler: string;
  cells: number;
  /** Agreement with the target: structural and exact tile id. */
  structural: number;
  exact: number;
  outcome?: string;
  shownAt: number;
  /** Time since the designer's latest stroke when it appeared. */
  sinceStrokeMs: number;
  latencyMs: number;
  attempts: number;
}

export interface SessionResult {
  target: string;
  level: string;
  x0: number;
  x1: number;
  durationMs: number;
  /** Target cells (tiles + entities) the designer would draw with no help. */
  work: number;
  /** Target cells an accepted ghost placed that the designer left as they were. */
  savedByGhost: number;
  /** Ghost-placed cells the designer had to change. */
  corrections: number;
  /** Ghost-placed cells beyond the build region (not compared). */
  beyond: number;
  ghosts: GhostRecord[];
  calls: { latencyMs: number; superseded: boolean; reason?: string; error?: string; mode: string; verdict?: string; act: boolean | null }[];
  firstGhostMs: number | null;
  loopStats: FillLoop["stats"];
  patrol: { runs: number; blocked: number };
  /** The level matched the target over the build region at the end (sanity check). */
  finalMatches: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

const cloneSnap = (s: LevelSnapshot): LevelSnapshot => structuredClone(s);

/** The designer's starting level: the target with every column from x0 on cleared. */
export function startingLevel(target: LevelSnapshot, x0: number): LevelSnapshot {
  const s = cloneSnap(target);
  for (let y = 0; y < s.h; y++)
    for (let x = x0; x < s.w; x++) {
      const i = y * s.w + x;
      s.cells[i] = 0;
      s.authors[i] = AUTHOR.NONE;
      delete s.provenance[i];
    }
  const gone = new Set(s.entities.filter((e) => e.x >= x0).map((e) => e.id));
  s.entities = s.entities.filter((e) => !gone.has(e.id));
  for (const id of gone) delete s.entityAuthors[id];
  if (s.goal && s.goal.x >= x0) delete s.goal;
  return s;
}

const tileAt = (s: LevelSnapshot, x: number, y: number) => (x >= 0 && y >= 0 && x < s.w && y < s.h ? s.cells[y * s.w + x] : 0);
const solid = (t: number) => SOLID_TILES.has(t);

/** How well a ghost agrees with the target level (share of its cells). */
export function agreement(cells: readonly GhostCell[], target: LevelSnapshot): { structural: number; exact: number } {
  if (!cells.length) return { structural: 0, exact: 0 };
  let st = 0;
  let ex = 0;
  for (const c of cells) {
    if (c.type === "add") {
      const t = tileAt(target, c.x, c.y);
      if (t === c.tile) ex++;
      if (solid(t) === solid(c.tile) && (t !== 0) === (c.tile !== 0)) st++;
    } else if (c.type === "remove") {
      const t = tileAt(target, c.x, c.y);
      if (t === 0) {
        ex++;
        st++;
      }
    } else {
      if (target.entities.some((e) => e.kind === c.kind && e.x === c.x && e.y === c.y)) ex++;
      if (target.entities.some((e) => e.kind === c.kind && Math.abs(e.x - c.x) <= 1 && Math.abs(e.y - c.y) <= 1)) st++;
    }
  }
  return { structural: st / cells.length, exact: ex / cells.length };
}

/** Target differences in columns [x0, x1): tiles plus entities. */
export function workIn(start: LevelSnapshot, target: LevelSnapshot, x0: number, x1: number): number {
  let n = 0;
  for (let y = 0; y < target.h; y++) for (let x = x0; x < x1; x++) if (tileAt(start, x, y) !== tileAt(target, x, y)) n++;
  n += target.entities.filter((e) => e.x >= x0 && e.x < x1 && !start.entities.some((h) => h.kind === e.kind && h.x === e.x && h.y === e.y)).length;
  return n;
}

// ---------------------------------------------------------------------------
// Fillers
// ---------------------------------------------------------------------------

/** An in-process /fill: the proxy's own handler in front of the upstream. */
export function inProcessProxy(upstream: Upstream): typeof fetch {
  const handler = createHandler({
    render: renderFillPrompt,
    parse: parseModelAnswer,
    upstream,
    store: new MemoryStore(),
    tokens: new StaticTokenStore({ tokens: {} }, true),
    fillRate: { capacity: 10_000, perMinute: 100_000 },
    logRate: { capacity: 10_000, perMinute: 100_000 },
  });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req);
  }) as typeof fetch;
}

export function fillerFor(t: Target, o: Pick<E2EOptions, "upstream" | "clock">, sessionId: string): Filler {
  if (t.provider === "local") {
    if (t.model === "algo") return new AlgoFiller({ delay: () => ({ medianMs: liveConfig.algoDelayMedianMs, sigma: liveConfig.algoDelaySigma }) });
    if (t.model === "markov") return new MarkovFiller();
    throw new Error(`e2e: ${t.model} cannot run end to end`);
  }
  return new LLMFiller({ sessionId, token: "dev", proxyUrl: "http://bench.invalid", fetch: inProcessProxy(o.upstream(t)), clock: o.clock });
}

const fillerName = (t: Target): GhostConfig["filler"] => (t.provider === "local" ? (t.model as GhostConfig["filler"]) : "llm");

// ---------------------------------------------------------------------------
// One session
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultClock = () => performance.now();

export async function runSession(t: Target, lvl: E2ELevel, o: E2EOptions): Promise<SessionResult> {
  const d = o.designer;
  const clock = o.clock ?? defaultClock;
  const before = structuredClone(liveConfig);
  applyOverrides({ ...structuredClone(DEFAULT_CONFIG), ...o.config, filler: fillerName(t) });
  const cfg = () => liveConfig;

  const x0 = lvl.x0;
  const x1 = Math.min(lvl.target.w, x0 + d.buildCols);
  const start = startingLevel(lvl.target, x0);
  const model = new LevelModel({ clock });
  model.load(start);
  const work = workIn(start, lvl.target, x0, x1);

  const events: LogEvent[] = [];
  const log = (e: LogEvent) => events.push(e);
  const sessionId = `dev.bench-${lvl.name}-${Math.random().toString(36).slice(2, 8)}`;
  const registry = new FillerRegistry([fillerFor(t, o, sessionId)]);
  registry.useConfig(liveConfig);

  const timing = new TimingPolicy({ config: cfg, clock, log });
  const offTiming = [model.onPlacement((e) => timing.placement(e))];
  const loop = new FillLoop({ model, agent: o.agent, registry, log, config: cfg, clock, gate: (m) => timing.gate(m) });

  const ghosts = new Map<string, GhostRecord>();
  let lastStrokeAt = clock();
  let firstPlacementAt: number | null = null;
  const t0 = clock();

  const manager = new SuggestionManager({
    config: cfg,
    clock: { now: clock },
    timer: timing,
    listeners: mergeListeners(mergeListeners(loop.managerListeners, timing.listeners), {
      onShow: (s: VerifiedSuggestion, _because, at) => {
        const cells = ghostCells(s);
        const a = agreement(cells, lvl.target);
        ghosts.set(s.id, {
          id: s.id,
          kind: s.kind,
          mode: s.mode,
          filler: s.filler,
          cells: cells.length,
          structural: a.structural,
          exact: a.exact,
          shownAt: at - t0,
          sinceStrokeMs: at - lastStrokeAt,
          latencyMs: s.latencyMs,
          attempts: s.attempts,
        });
      },
      onEnd: (s: VerifiedSuggestion, outcome) => {
        const g = ghosts.get(s.id);
        if (g) g.outcome = outcome;
      },
      onAcceptApply: (s: VerifiedSuggestion, info) => {
        const adds: VerifiedSuggestion["adds"] = [];
        const removes: VerifiedSuggestion["removes"] = [];
        const entities: VerifiedSuggestion["entities"] = [];
        for (const c of info.remaining) {
          if (c.type === "add") adds.push({ x: c.x, y: c.y, tile: c.tile as TileId });
          else if (c.type === "remove") removes.push({ x: c.x, y: c.y });
          else entities.push({ kind: c.kind, x: c.x, y: c.y });
        }
        if (adds.length + removes.length + entities.length) model.applySuggestion({ id: s.id, adds, removes, entities });
      },
    }),
  });
  const offPlace = model.onPlacement((ev) => {
    firstPlacementAt ??= clock();
    manager.onPlacement(ev);
  });
  loop.setGhost({ offer: (s, oo) => manager.offer(s, oo) });
  const offAttach = timing.attach({
    request: () => loop.buildRequest("auto"),
    held: () => manager.waiting,
    showing: () => manager.shown !== null,
    active: () => loop.running,
    nudge: () => loop.nudge(),
  });
  loop.refresh();

  // The designer's eyes: decide on a shown ghost after reactMs.
  const ticker = setInterval(() => {
    manager.tick();
    const s = manager.shown;
    if (!s) return;
    const g = ghosts.get(s.id);
    if (!g || clock() - t0 - g.shownAt < d.reactMs) return;
    if (g.structural >= d.acceptAt) manager.accept();
    else manager.dismiss();
  }, 50);

  let corrections = 0;
  let error: string | undefined;
  try {
    for (let x = x0, n = 0; x < x1; x++, n++) {
      // One stroke: the column's tiles, then its entities.
      const paints: { x: number; y: number; tile: TileId }[] = [];
      const erases: { x: number; y: number }[] = [];
      for (let y = 0; y < model.h; y++) {
        const want = tileAt(lvl.target, x, y);
        const have = model.tileAt(x, y);
        if (want === have) continue;
        if (model.authorAt(x, y) === AUTHOR.GHOST) corrections++;
        if (want === 0) erases.push({ x, y });
        else paints.push({ x, y, tile: want as TileId });
      }
      const wantE = lvl.target.entities.filter((e) => e.x === x);
      const haveE = model.entities.filter((e) => e.x === x);
      const extra = haveE.filter((h) => !wantE.some((w) => w.kind === h.kind && w.y === h.y));
      const missing = wantE.filter((w) => !haveE.some((h) => h.kind === w.kind && h.y === w.y));
      if (paints.length || erases.length || extra.length || missing.length) {
        model.beginStroke();
        if (paints.length) model.paint(paints);
        if (erases.length) model.erase(erases, { entities: false });
        for (const e of extra) {
          if (model.entityAuthor(e.id) === AUTHOR.GHOST) corrections++;
          model.removeEntity(e.id);
        }
        for (const e of missing) placeTargetEntity(model, e);
        model.endStroke();
        lastStrokeAt = clock();
        await sleep(d.colMs);
      } else await sleep(Math.min(100, d.colMs));
      if ((n + 1) % d.burst === 0) await sleep(d.pauseMs);
    }
    await sleep(d.tailMs);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    clearInterval(ticker);
    manager.reset();
    offAttach();
    offPlace();
    for (const off of offTiming) off();
    loop.dispose();
    timing.dispose();
    applyOverrides(before);
  }

  // Saved: target cells in the region the ghost placed and the designer kept.
  let saved = 0;
  let beyond = 0;
  let finalMatches = true;
  for (let y = 0; y < model.h; y++)
    for (let x = x0; x < model.w; x++) {
      const ghost = model.authorAt(x, y) === AUTHOR.GHOST;
      if (x < x1) {
        if (model.tileAt(x, y) !== tileAt(lvl.target, x, y)) finalMatches = false;
        else if (ghost && tileAt(lvl.target, x, y) !== 0) saved++;
      } else if (ghost) beyond++;
    }
  for (const e of model.entities) {
    if (model.entityAuthor(e.id) !== AUTHOR.GHOST) continue;
    if (e.x >= x0 && e.x < x1) saved++;
    else if (e.x >= x1) beyond++;
  }

  const calls: SessionResult["calls"] = [];
  let patrolRuns = 0;
  let patrolBlocked = 0;
  for (const e of events) {
    if (e.type === "fill.call") calls.push({ latencyMs: e.latencyMs, superseded: e.superseded, reason: e.reason, error: e.error, mode: e.mode, verdict: e.verdictStage, act: e.act });
    else if (e.type === "patrol") {
      patrolRuns++;
      if (!e.beatable) patrolBlocked++;
    }
  }
  const shown = [...ghosts.values()].sort((a, b) => a.shownAt - b.shownAt);
  return {
    target: t.id,
    level: lvl.name,
    x0,
    x1,
    durationMs: clock() - t0,
    work,
    savedByGhost: saved,
    corrections,
    beyond,
    ghosts: shown,
    calls,
    firstGhostMs: shown.length && firstPlacementAt !== null ? shown[0].shownAt - (firstPlacementAt - t0) : null,
    loopStats: { ...loop.stats },
    patrol: { runs: patrolRuns, blocked: patrolBlocked },
    finalMatches,
    ...(error ? { error } : {}),
  };
}

function placeTargetEntity(model: LevelModel, e: Entity): void {
  model.placeEntity(e.kind as EntityKind, e.x, e.y, e.text !== undefined ? { text: e.text } : {});
}

// ---------------------------------------------------------------------------
// Aggregation over sessions
// ---------------------------------------------------------------------------

export interface E2EMetrics {
  id: string;
  label: string;
  sessions: number;
  minutes: number;
  /** Share of the designer's work the ghosts did (per session, mean with a bootstrap interval). */
  savedShare: Interval;
  /** Saved minus corrections, as a share of the work. */
  netShare: Interval;
  correctionsPerSession: number;
  ghostsShown: number;
  ghostsPerMinute: number;
  acceptRate: Interval;
  outcomes: Record<string, number>;
  /** Mean agreement of shown ghosts with the target. */
  structural: Interval;
  exact: number;
  firstGhostS: number;
  sinceStrokeP50S: number;
  calls: number;
  callsPerMinute: number;
  supersededShare: number;
  staleShare: number;
  /** Requests held while calls were full and replaced by a newer one before sending. */
  heldNotSent: number;
  errorShare: number;
  callP50Ms: number;
  callP90Ms: number;
  /** Calls whose answer became a shown ghost. */
  callsPerShownGhost: number;
  verified: number;
  patrolFixes: number;
  badSessions: number;
}

const BOOT = { iters: 2000, seed: 20261201 };

export function e2eMetrics(t: Target, sessions: readonly SessionResult[]): E2EMetrics {
  const ok = sessions.filter((s) => !s.error);
  const minutes = ok.reduce((a, s) => a + s.durationMs, 0) / 60000;
  const ghosts = ok.flatMap((s) => s.ghosts);
  const ended = ghosts.filter((g) => g.outcome);
  const outcomes: Record<string, number> = {};
  for (const g of ended) outcomes[g.outcome!] = (outcomes[g.outcome!] ?? 0) + 1;
  const logged = ok.flatMap((s) => s.calls);
  // A held request replaced by a newer one is logged as superseded with "not sent": it never reached the model.
  const notSent = (c: SessionResult["calls"][number]) => c.superseded && c.error === "not sent";
  const calls = logged.filter((c) => !notSent(c));
  const answered = calls.filter((c) => !c.superseded && !c.error);
  const lat = calls.filter((c) => !c.error && c.latencyMs > 0).map((c) => c.latencyMs);
  const firsts = ok.map((s) => s.firstGhostMs).filter((v): v is number => v !== null);
  const accepted = (g: GhostRecord) => g.outcome === "accepted" || g.outcome === "partial";
  return {
    id: t.id,
    label: t.label,
    sessions: ok.length,
    minutes,
    savedShare: bootstrap(ok.map((s) => (s.work ? s.savedByGhost / s.work : 0)), mean, BOOT),
    netShare: bootstrap(ok.map((s) => (s.work ? (s.savedByGhost - s.corrections) / s.work : 0)), mean, BOOT),
    correctionsPerSession: mean(ok.map((s) => s.corrections)),
    ghostsShown: ghosts.length,
    ghostsPerMinute: minutes ? ghosts.length / minutes : 0,
    acceptRate: ended.length ? bootstrap(ended.map((g) => (accepted(g) ? 1 : 0)), mean, BOOT) : { est: NaN, lo: NaN, hi: NaN },
    outcomes,
    structural: ghosts.length ? bootstrap(ghosts.map((g) => g.structural), mean, BOOT) : { est: NaN, lo: NaN, hi: NaN },
    exact: mean(ghosts.map((g) => g.exact)),
    firstGhostS: firsts.length ? quantile(firsts, 0.5) / 1000 : NaN,
    sinceStrokeP50S: ghosts.length ? quantile(ghosts.map((g) => g.sinceStrokeMs), 0.5) / 1000 : NaN,
    calls: calls.length,
    callsPerMinute: minutes ? calls.length / minutes : 0,
    supersededShare: calls.length ? calls.filter((c) => c.superseded).length / calls.length : NaN,
    staleShare: calls.length ? calls.filter((c) => c.reason?.startsWith("stale")).length / calls.length : NaN,
    errorShare: calls.length ? calls.filter((c) => c.error && !c.superseded).length / calls.length : NaN,
    heldNotSent: logged.length - calls.length,
    callP50Ms: quantile(lat, 0.5),
    callP90Ms: quantile(lat, 0.9),
    callsPerShownGhost: ghosts.length ? answered.length / ghosts.length : NaN,
    verified: ok.reduce((a, s) => a + s.loopStats.verified, 0),
    patrolFixes: ok.reduce((a, s) => a + s.loopStats.patrolFixes, 0),
    badSessions: sessions.length - ok.length + ok.filter((s) => !s.finalMatches).length,
  };
}

/** Run every target over every level, one session at a time (they share the app's global config). */
export async function runE2E(targets: readonly Target[], levels: readonly E2ELevel[], o: E2EOptions): Promise<SessionResult[]> {
  const out: SessionResult[] = [];
  for (const t of targets) {
    if (t.provider === "local" && t.model !== "algo" && t.model !== "markov") continue;
    for (const lvl of levels) {
      o.log(`e2e ${t.id} on ${lvl.name} (columns ${lvl.x0}..${lvl.x0 + o.designer.buildCols - 1})`);
      const r = await runSession(t, lvl, o);
      o.log(
        `  ${Math.round(r.durationMs / 1000)} s, ${r.calls.length} call(s), ${r.ghosts.length} ghost(s) shown, ${r.ghosts.filter((g) => g.outcome === "accepted").length} accepted, saved ${r.savedByGhost}/${r.work} cell(s)${r.error ? `, error ${r.error}` : ""}`,
      );
      out.push(r);
    }
  }
  return out;
}
