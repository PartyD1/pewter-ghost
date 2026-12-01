/**
 * Reconciling a speculative answer with the level as it is when the answer
 * arrives (plan §8 timing budget, "Reconciliation": "If the person drew on
 * the suggestion's cells since the request, drop it. If they are still
 * drawing the same pattern, apply.").
 *
 * Every placement fires a model call and older calls keep running (up to
 * config.maxInFlight), so answers arrive 2-6 s after their request and out of
 * order. Before verification the fill loop checks each one against what
 * changed since its request, in this order:
 *
 *  1. too old: the request was built more than config.maxAnswerAgeMs ago ->
 *     drop "stale: too old".
 *  2. cells: for every cell the answer touches, compare the level at request
 *     time with the level now.
 *       - an add on a cell that already held exactly that tile when the
 *         request was built, and still does -> drop just that add: the
 *         model restated the person's tile while continuing it (it would
 *         otherwise fail the validator's "only adds to empty cells" and take
 *         the whole answer with it). If nothing else is left -> drop
 *         "stale: nothing new";
 *       - unchanged -> keep the cell;
 *       - the person has since put exactly what the answer proposes there
 *         (same tile, erased for a removal, same entity kind) -> trim it off:
 *         they are continuing the same pattern;
 *       - anything else (another tile, an erase of a proposed tile, ...) ->
 *         drop the whole answer "stale: cells drawn".
 *     If every cell was trimmed -> drop "stale: all cells drawn" (the answer
 *     was right, but the person got there first).
 *  3. newer shown: an answer to a NEWER request whose cells overlap this one
 *     (bounding boxes grown by config.cooldownMarginTiles) was already
 *     verified and offered -> drop "stale: newer shown". An older answer
 *     never replaces a newer one; a newer answer replaces an older one only
 *     through the SuggestionManager's normal rules.
 *  4. newer declined: a NEWER request whose window covered this answer's
 *     cells was answered act:false (the model, with more context, chose to
 *     do nothing there) -> drop "stale: newer declined". Newest wins, a
 *     decline included.
 *  5. area left: the person has placed since the request, and their latest
 *     placement is outside the answer's box grown by config.newStructureTiles
 *     -> drop "stale: area left". They are no longer drawing the same pattern
 *     here ("If they are still drawing the same pattern, apply"); a ghost
 *     shown behind them would be ended "drawn-over" by their next placement
 *     (dismissOnDrawElsewhere) and counted as a dismissal they never made.
 *     No placement since the request keeps the answer (the person paused).
 *
 * 1, 3, 4 and 5 are checked again after verification (it can take a
 * send-back), just before the offer. Pure, no Phaser: cells are read through CellReader,
 * which LevelModel and `snapshotReader(snapshot)` both satisfy.
 */
import type { EntityKind, LevelSnapshot, Point, Suggestion } from "../contracts";
import { boxesOverlap, suggestionBox, type Box } from "../suggest/geometry";

/** fill.call `reason` for an answer dropped by reconciliation (logged with superseded: true). */
export const STALE = {
  tooOld: "stale: too old",
  cellsDrawn: "stale: cells drawn",
  allDrawn: "stale: all cells drawn",
  nothingNew: "stale: nothing new",
  newerShown: "stale: newer shown",
  newerDeclined: "stale: newer declined",
  areaLeft: "stale: area left",
} as const;
export type StaleReason = (typeof STALE)[keyof typeof STALE];

/** What reconciliation reads from a level (LevelModel fits). */
export interface CellReader {
  tileAt(x: number, y: number): number;
  entitiesAt(x: number, y: number): readonly { kind: EntityKind }[];
}

/** A CellReader over a snapshot (the level as it was when a request was built). */
export function snapshotReader(s: LevelSnapshot): CellReader {
  const byCell = new Map<number, { kind: EntityKind }[]>();
  for (const e of s.entities) {
    const i = e.y * s.w + e.x;
    const list = byCell.get(i);
    if (list) list.push(e);
    else byCell.set(i, [e]);
  }
  const inside = (x: number, y: number) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < s.w && y < s.h;
  return {
    // 0 outside the level, like LevelModel.tileAt.
    tileAt: (x, y) => (inside(x, y) ? s.cells[y * s.w + x] : 0),
    entitiesAt: (x, y) => (inside(x, y) ? byCell.get(y * s.w + x) ?? [] : []),
  };
}

const kindsAt = (r: CellReader, x: number, y: number): string =>
  r
    .entitiesAt(x, y)
    .map((e) => e.kind)
    .sort()
    .join(",");

/**
 * keep: the cell still needs the answer; done: the person drew it as proposed
 * since the request; there: it already held exactly this before the request
 * (the model restated the person's tile); conflict: drawn with something else.
 */
type CellFate = "keep" | "done" | "there" | "conflict";

/** One add: the tile is what matters (accepting clears any entity in the cell). */
function addFate(then: CellReader, now: CellReader, x: number, y: number, tile: number): CellFate {
  const before = then.tileAt(x, y);
  const after = now.tileAt(x, y);
  if (after === before) return before !== 0 && before === tile ? "there" : "keep";
  return after === tile ? "done" : "conflict";
}

function removeFate(then: CellReader, now: CellReader, x: number, y: number): CellFate {
  const after = now.tileAt(x, y);
  if (after === then.tileAt(x, y)) return "keep";
  return after === 0 ? "done" : "conflict";
}

function entityFate(then: CellReader, now: CellReader, x: number, y: number, kind: EntityKind): CellFate {
  if (now.tileAt(x, y) === then.tileAt(x, y) && kindsAt(now, x, y) === kindsAt(then, x, y)) return "keep";
  return now.entitiesAt(x, y).some((e) => e.kind === kind) ? "done" : "conflict";
}

export interface CellsReconcile {
  /** The answer, minus the cells already drawn as proposed; null when dropped. */
  suggestion: Suggestion | null;
  /** Items (adds, removes, entities) trimmed because the person drew exactly them. */
  trimmed: number;
  /**
   * Adds dropped because the cell already held that exact tile when the
   * request was built (the model repeated the person's own tile while
   * continuing it). They change nothing, so they are not a conflict.
   */
  repeated: number;
  /** Cells drawn with something else since the request (non-empty means dropped). */
  conflicts: Point[];
  reason?: StaleReason;
}

/** Same rule as fill/answer.ts: a fix's first removal, else the first add, entity, removal. */
function anchorOf(s: Pick<Suggestion, "kind" | "adds" | "removes" | "entities">, fallback: Point): Point {
  if (s.kind === "fix" && s.removes.length) return { ...s.removes[0] };
  if (s.adds.length) return { x: s.adds[0].x, y: s.adds[0].y };
  if (s.entities.length) return { x: s.entities[0].x, y: s.entities[0].y };
  if (s.removes.length) return { ...s.removes[0] };
  return { ...fallback };
}

/**
 * Step 2 above: compare every cell of `s` between the level at request time
 * (`then`) and now. Never mutates `s`.
 */
export function reconcileCells(s: Suggestion, then: CellReader, now: CellReader): CellsReconcile {
  const conflicts: Point[] = [];
  let trimmed = 0;
  let repeated = 0;
  const keep = <T extends { x: number; y: number }>(items: readonly T[], fate: (c: T) => CellFate): T[] =>
    items.filter((c) => {
      const f = fate(c);
      if (f === "conflict") conflicts.push({ x: c.x, y: c.y });
      else if (f === "done") trimmed++;
      else if (f === "there") repeated++;
      return f === "keep";
    });
  const adds = keep(s.adds, (c) => addFate(then, now, c.x, c.y, c.tile));
  const removes = keep(s.removes, (c) => removeFate(then, now, c.x, c.y));
  const entities = keep(s.entities, (c) => entityFate(then, now, c.x, c.y, c.kind));

  if (conflicts.length) return { suggestion: null, trimmed, repeated, conflicts, reason: STALE.cellsDrawn };
  if (trimmed === 0 && repeated === 0) return { suggestion: s, trimmed, repeated, conflicts };
  if (adds.length + removes.length + entities.length === 0) {
    // Right but late when the person drew some of it; otherwise it only restated the level.
    return { suggestion: null, trimmed, repeated, conflicts, reason: trimmed ? STALE.allDrawn : STALE.nothingNew };
  }
  const kept = { kind: s.kind, adds, removes, entities };
  const anchorKept = [...adds, ...removes, ...entities].some((c) => c.x === s.anchor.x && c.y === s.anchor.y);
  return {
    suggestion: { ...s, adds, removes, entities, anchor: anchorKept ? { ...s.anchor } : anchorOf(kept, s.anchor) },
    trimmed,
    repeated,
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// Offers: the "newer shown" rule
// ---------------------------------------------------------------------------

interface OfferEntry {
  seq: number;
  box: Box;
  at: number;
  /** offer: a verified answer was offered; decline: the model answered act:false for this window. */
  kind: "offer" | "decline";
}

/**
 * The answers the loop verified and offered (shown or held by the manager),
 * and the requests the model declined (act:false, keyed by their window),
 * by the sequence number of their request, so a late answer to an older
 * request can tell that a newer one already settled its area.
 */
export class OfferLedger {
  private entries: OfferEntry[] = [];

  constructor(private readonly cap = 32) {}

  get size(): number {
    return this.entries.length;
  }

  record(seq: number, s: Suggestion, at: number): void {
    this.push({ seq, box: suggestionBox(s), at, kind: "offer" });
  }

  /** The request `seq`, whose window is `window`, was answered act:false. */
  recordDecline(seq: number, window: Box, at: number): void {
    this.push({ seq, box: { ...window }, at, kind: "decline" });
  }

  private push(e: OfferEntry): void {
    this.entries.push(e);
    if (this.entries.length > this.cap) this.entries.splice(0, this.entries.length - this.cap);
  }

  /** Was an answer to a request newer than `seq`, overlapping `s` (with `margin` tiles), offered? */
  newerOverlapping(seq: number, s: Suggestion, margin: number): boolean {
    const box = suggestionBox(s);
    return this.entries.some((e) => e.kind === "offer" && e.seq > seq && boxesOverlap(e.box, box, margin));
  }

  /** Did a request newer than `seq`, whose window overlaps `s`, answer act:false? */
  newerDeclined(seq: number, s: Suggestion): boolean {
    const box = suggestionBox(s);
    return this.entries.some((e) => e.kind === "decline" && e.seq > seq && boxesOverlap(e.box, box, 0));
  }

  /**
   * Forget offers made before `t`. Safe with t = now - maxAnswerAgeMs: any
   * answer older than such an offer is itself older than maxAnswerAgeMs.
   */
  prune(t: number): void {
    if (this.entries.length) this.entries = this.entries.filter((e) => e.at >= t);
  }

  clear(): void {
    this.entries = [];
  }
}

// ---------------------------------------------------------------------------
// The whole check
// ---------------------------------------------------------------------------

export interface AnswerContext {
  /** Request sequence number (higher = built later). */
  seq: number;
  /** When the request was built (session clock). */
  requestedAt: number;
  /** Now (session clock). */
  now: number;
  ledger: OfferLedger;
  maxAgeMs: number;
  /** Tiles a newer offer's box is grown by when testing overlap (config.cooldownMarginTiles). */
  margin: number;
  /** The person's placements since the request, oldest first (step 5). Omitted or empty: no check. */
  placementsSince?: readonly Point[];
  /** Tiles the answer's box is grown by for step 5 (config.newStructureTiles). */
  localityTiles?: number;
}

/** Step 5: the person's latest placement since the request is away from the answer. */
export function areaLeft(s: Suggestion, placements: readonly Point[] | undefined, tiles: number): boolean {
  const p = placements?.[placements.length - 1];
  if (!p) return false;
  return !boxesOverlap(suggestionBox(s), { x0: p.x, y0: p.y, x1: p.x, y1: p.y }, Math.max(0, tiles));
}

/** Steps 1, 3, 4 and 5 (age, newer shown, newer declined, area left): the checks repeated just before an offer. */
export function freshness(s: Suggestion, c: AnswerContext): StaleReason | null {
  if (c.now - c.requestedAt > c.maxAgeMs) return STALE.tooOld;
  if (c.ledger.newerOverlapping(c.seq, s, c.margin)) return STALE.newerShown;
  if (c.ledger.newerDeclined(c.seq, s)) return STALE.newerDeclined;
  if (areaLeft(s, c.placementsSince, c.localityTiles ?? 0)) return STALE.areaLeft;
  return null;
}

/** All steps for an answer that just arrived: drop, trim, or keep as is. */
export function reconcileAnswer(s: Suggestion, then: CellReader, now: CellReader, c: AnswerContext): CellsReconcile {
  if (c.now - c.requestedAt > c.maxAgeMs) return { suggestion: null, trimmed: 0, repeated: 0, conflicts: [], reason: STALE.tooOld };
  const cells = reconcileCells(s, then, now);
  if (!cells.suggestion) return cells;
  const stale = freshness(cells.suggestion, c);
  return stale ? { ...cells, suggestion: null, reason: stale } : cells;
}
