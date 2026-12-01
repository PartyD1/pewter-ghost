/**
 * Pewter Ghost — shared contracts.
 *
 * Every module builds against these shapes. Change them only with a note in
 * docs/decisions.md (see "Definition of Done" in the build plan).
 *
 * Changelog
 *  - v1 (week 1): initial shapes from the build plan §7.
 *
 * Coordinate convention everywhere: x grows right, y grows DOWN, both in tiles,
 * origin at the level's top-left. A level is LEVEL_W x LEVEL_H tiles of TILE_PX.
 */

export const LEVEL_W = 200;
export const LEVEL_H = 20;
export const TILE_PX = 16;

// ---------------------------------------------------------------------------
// Tiles and entities
// ---------------------------------------------------------------------------

/**
 * Solid/terrain tile ids. These keep the old Pewter tileset indices so saved
 * v1 levels map directly. 0 means empty. Collectables and enemies are NOT
 * tiles any more; they are entities.
 */
export const TILE = {
  EMPTY: 0,
  BLOCK: 1, // "Block 1"
  GRASS_HALF: 4, // "Grass-Half Block": a one-way platform (ONE_WAY_TILES)
  DIRT: 5,
  GRASS: 6,
  QUESTION: 7,
} as const;
export type TileId = (typeof TILE)[keyof typeof TILE];

export const SOLID_TILES: ReadonlySet<number> = new Set([
  TILE.BLOCK,
  TILE.GRASS_HALF,
  TILE.DIRT,
  TILE.GRASS,
  TILE.QUESTION,
]);

/**
 * Terrain tiles that are one-way platforms in Play: the knight jumps up and
 * walks sideways through them, stands on their top, and drops through by
 * holding down (player/oneWay.ts). They are still in SOLID_TILES: terrain
 * that can be stood on.
 */
export const ONE_WAY_TILES: ReadonlySet<number> = new Set([TILE.GRASS_HALF]);

/** Names used in model I/O and the ASCII window legend. */
export type TileName = "block" | "grass_half" | "dirt" | "grass" | "question";
export const TILE_BY_NAME: Record<TileName, TileId> = {
  block: TILE.BLOCK,
  grass_half: TILE.GRASS_HALF,
  dirt: TILE.DIRT,
  grass: TILE.GRASS,
  question: TILE.QUESTION,
};
export const NAME_BY_TILE: Record<number, TileName> = {
  [TILE.BLOCK]: "block",
  [TILE.GRASS_HALF]: "grass_half",
  [TILE.DIRT]: "dirt",
  [TILE.GRASS]: "grass",
  [TILE.QUESTION]: "question",
};

export type EntityKind =
  | "coin"
  | "fruit"
  | "slime"
  | "ultraslime"
  | "flag"
  | "sign"
  /** Respawn point in Play (editor/checkpoints.ts). */
  | "checkpoint";

export const COLLECTABLE_KINDS: ReadonlySet<EntityKind> = new Set(["coin", "fruit"]);
export const ENEMY_KINDS: ReadonlySet<EntityKind> = new Set(["slime", "ultraslime"]);

export interface Entity {
  id: string;
  kind: EntityKind;
  x: number;
  y: number;
  /** Enemies only: inclusive patrol range in tiles, computed from the floor. */
  patrol?: [number, number];
  /** Signs only. */
  text?: string;
}

export type Point = { x: number; y: number };

// ---------------------------------------------------------------------------
// Authorship
// ---------------------------------------------------------------------------

export const AUTHOR = { NONE: 0, PERSON: 1, GHOST: 2 } as const;
export type Author = (typeof AUTHOR)[keyof typeof AUTHOR];

// ---------------------------------------------------------------------------
// Level (serialisable snapshot; the live model is level/LevelModel.ts)
// ---------------------------------------------------------------------------

export interface LevelSnapshot {
  w: number;
  h: number;
  /** Row-major, length w*h, TileId per cell. */
  cells: number[];
  /** Row-major, length w*h, Author per cell. */
  authors: number[];
  /** cell index -> suggestion id that placed it (accepted ghost cells only). */
  provenance: Record<number, string>;
  entities: Entity[];
  /** Entity id -> author. */
  entityAuthors: Record<string, Author>;
  start: Point;
  goal?: Point;
}

export const cellIndex = (x: number, y: number, w = LEVEL_W) => y * w + x;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface PlacementEvent {
  /** ms since session start (performance.now() based). */
  t: number;
  x: number;
  y: number;
  /** TileId for terrain, or `entity:<kind>` for entities, or 0 for erase. */
  tile: number | `entity:${EntityKind}`;
  author: Author;
  stroke: string;
  tool: "paint" | "erase";
}

/** Emitted by LevelModel after every command (do or undo). */
export interface LevelChange {
  cells: { x: number; y: number; tile: number; author: Author }[];
  entitiesAdded: Entity[];
  entitiesRemoved: string[];
  source: "person" | "ghost" | "undo" | "redo" | "load";
}

// ---------------------------------------------------------------------------
// The autofill call
// ---------------------------------------------------------------------------

export type SuggestionKind = "finish" | "extend" | "fix";
export type FillMode = "auto" | "requested" | "patrol" | "tidy";

export interface KnightLimits {
  /** Widest gap (empty tiles between surfaces) clearable from standing. */
  maxGapStand: number;
  /** Widest gap clearable with a full run-up. */
  maxGapRun: number;
  /** Highest rise (tiles) reachable from flat ground. */
  maxRise: number;
}

export interface MeasuredNumbers {
  density: number;
  /** Gap widths as fractions of maxGapRun, histogram of 5 bins [0..0.2..1.0+]. */
  gapHist: number[];
  verticality: number;
  /** Mean tiles between collectables along the route; 0 if none. */
  rewardSpacing: number;
  /** Enemies within 3 tiles of a landing / landings. */
  pressure: number;
  difficulty?: number;
  patterns?: string[];
}

export interface RecentPlacement {
  /** ms since previous placement. */
  dt: number;
  x: number;
  y: number;
  tile: string;
  tool: "paint" | "erase";
}

export interface GhostHistoryItem {
  kind: SuggestionKind;
  label: string;
  outcome: GhostOutcome;
  patterns?: string[];
}

export interface FillRequest {
  /** ASCII window with rulers and legend (see fill/window.ts). */
  grid: string;
  /** Window top-left in level coordinates. */
  origin: Point;
  /** Window size in tiles. */
  size: { w: number; h: number };
  recent: RecentPlacement[];
  frontier: { x: number; y: number; idleMs: number };
  knight: KnightLimits;
  measured: MeasuredNumbers;
  /** Design brief text (fill/brief.ts), versioned. */
  brief: string;
  briefVersion: string;
  lastGhosts: GhostHistoryItem[];
  mode: FillMode;
  /** Present on send-back after a failed verification. */
  previousFailure?: { reason: string; stage: VerdictStage };
  /** Present for patrol: where the agent got stuck, window-relative. */
  blockedAt?: Point;
  /** Short one-line summary of the level outside the window. */
  summary?: string;
  /** Deterministic anomaly/reachability hints (also rendered in the user prompt). */
  computedContext?: string;
}

/** What the model returns (window-relative coordinates, names not ids). */
export interface ModelAnswer {
  act: boolean;
  kind: SuggestionKind;
  adds: { x: number; y: number; tile: TileName }[];
  removes: { x: number; y: number }[];
  entities: { kind: EntityKind; x: number; y: number }[];
  confidence: number;
  label: string;
  /** The model's guess at what the level is trying to be, e.g. "parkour". */
  levelGuess?: string;
}

/** Suggestion in LEVEL coordinates, after parsing and conversion. */
export interface Suggestion {
  id: string;
  kind: SuggestionKind;
  adds: { x: number; y: number; tile: TileId }[];
  removes: Point[];
  entities: { kind: EntityKind; x: number; y: number }[];
  confidence: number;
  label: string;
  levelGuess?: string;
  /** Anchor for camera/caption: first add, or the fix point. */
  anchor: Point;
  requestHash: string;
  filler: FillerName;
  latencyMs: number;
  mode: FillMode;
  /** Set by the verifier. */
  verified: boolean;
  path?: Point[];
  /** Number of model attempts (1, or 2 after a send-back). */
  attempts: number;
}

/** A suggestion that has passed validation and playability. The manager accepts only these. */
export type VerifiedSuggestion = Suggestion & { verified: true; __verified: true };

export type FillerName = "llm" | "algo" | "markov" | "stub" | "jev";

export interface Filler {
  readonly name: FillerName;
  /**
   * Return a suggestion (level coordinates, unverified) or null for "nothing
   * worth suggesting". Must honour the abort signal.
   */
  fill(request: FillRequest, signal?: AbortSignal): Promise<Suggestion | null>;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type VerdictStage = "shape" | "measure" | "repeat" | "rules" | "agent";

export interface Verdict {
  ok: boolean;
  stage: VerdictStage;
  /** Written for the model to read on send-back. */
  reason?: string;
  path?: Point[];
  ms: number;
}

// ---------------------------------------------------------------------------
// Ghost lifecycle
// ---------------------------------------------------------------------------

export type ShownBecause = "now" | "pause" | "longPause" | "requested" | "patrol";

export type GhostOutcome =
  | "accepted"
  | "partial"
  | "esc"
  | "drawn-over"
  | "replaced"
  | "timeout"
  | "pending";

// ---------------------------------------------------------------------------
// Log events (research/log.ts)
// ---------------------------------------------------------------------------

export type LogEvent =
  | {
      type: "session";
      t: number;
      sessionId: string;
      commit: string;
      promptVersion: string;
      briefVersion: string;
      model: string;
      filler: FillerName | "none";
      config: Record<string, unknown>;
      /** Replay log version (absent in logs from before the replay work). */
      replay?: number;
      /** Wall clock (epoch ms) when the session began, so replays can be listed by date. */
      startedAt?: number;
    }
  | ({ type: "place" | "erase" } & PlacementEvent)
  | {
      type: "fill.call";
      t: number;
      requestHash: string;
      mode: FillMode;
      superseded: boolean;
      latencyMs: number;
      act: boolean | null;
      kind?: SuggestionKind;
      confidence?: number;
      tiles?: number;
      verdictStage?: VerdictStage | "ok";
      reason?: string;
      sendBack?: boolean;
      error?: string;
    }
  | {
      type: "ghost.show";
      t: number;
      suggestionId: string;
      kind: SuggestionKind;
      confidence: number;
      shownBecause: ShownBecause;
      cells: number;
      label: string;
      /** The proposed cells, so a replay can draw the ghost (replay log v1+). Level coordinates. */
      adds?: [x: number, y: number, tile: number][];
      removes?: [x: number, y: number][];
      entities?: [kind: EntityKind, x: number, y: number][];
    }
  | {
      type: "ghost.end";
      t: number;
      suggestionId: string;
      outcome: GhostOutcome;
      dwellMs: number;
      acceptedCells?: number;
    }
  | { type: "patrol"; t: number; beatable: boolean; blockedAt?: Point; ms: number }
  | { type: "play.start"; t: number }
  | {
      type: "play.end";
      t: number;
      reachedGoal: boolean;
      deaths: number;
      /** What question blocks paid out in this Play (absent in logs from before roulette blocks, 2026-11-19). */
      bumps?: { coin: number; fruit: number; slime: number };
    }
  | { type: "undo" | "redo"; t: number; what: "own" | "ghost" | "mixed" }
  | { type: "save"; t: number; snapshotId: string }
  | VariantEvent
  | TimingEvent
  | ReplayEvent;

/** Current replay log version (`session.replay`). */
export const REPLAY_VERSION = 1;

/** A level snapshot with its two big arrays run-length encoded (research/rle.ts). */
export interface PackedSnapshot extends Omit<LevelSnapshot, "cells" | "authors"> {
  cells: number[];
  authors: number[];
  packed: true;
}

/**
 * Raw interaction events for session replay. Times are ms since session start
 * (the same clock as every other event). Pointer positions are canvas pixels;
 * the replay maps them to tiles with the nearest `camera` event.
 */
export type ReplayEvent =
  | {
      /** A batch of pointer-move samples: sample i is at t + dt[i], pixel (x[i], y[i]). */
      type: "pointer.path";
      t: number;
      dt: number[];
      x: number[];
      y: number[];
    }
  | { type: "pointer.btn"; t: number; x: number; y: number; down: boolean; button: number }
  | { type: "pointer.edge"; t: number; inside: boolean }
  | { type: "wheel"; t: number; x: number; y: number; dx: number; dy: number; ctrl: boolean }
  | { type: "key"; t: number; code: string; down: boolean }
  | { type: "focus"; t: number; focused: boolean }
  | { type: "camera"; t: number; x: number; y: number; w: number; h: number; zoom: number }
  | { type: "tool"; t: number; mode: string; brush: string }
  | {
      /**
       * One level change (person stroke cell, ghost accept, undo, redo), exactly as
       * the model applied it. `place` / `erase` stay for analytics; the replay
       * rebuilds the level from snapshot + deltas.
       */
      type: "delta";
      t: number;
      source: "person" | "ghost" | "undo" | "redo";
      cells: [x: number, y: number, tile: number, author: number][];
      entitiesAdded?: Entity[];
      entitiesRemoved?: string[];
      start?: Point;
      /** null = goal cleared. */
      goal?: Point | null;
    }
  | {
      /** Whole level at `t`: at session start, after a load, and every checkpoint. */
      type: "snapshot";
      t: number;
      reason: "start" | "load" | "checkpoint";
      level: PackedSnapshot;
    };

/**
 * The filler or timing policy was switched mid-session (dev variant switch,
 * ui/VariantSwitch.ts). Events after it run under the new pair; the session
 * event holds the pair the session started with.
 */
export interface VariantEvent {
  type: "variant";
  t: number;
  filler: FillerName | "none";
  timing: TimingPolicyName;
}

// ---------------------------------------------------------------------------
// Timing policies (suggest/timing): when a verified ghost may appear
// ---------------------------------------------------------------------------

/**
 * Which policy decides when ghosts appear (config.timing):
 *  - "llm": the filler's own call (act + stated confidence, ConfidenceTimer);
 *  - "cdhf": an acceptance predictor gates calls and shows (Mozannar et al. 2023);
 *  - "jev": a cheap model polled every few seconds says suggest / wait;
 *  - "always": every verified ghost shows at once (no timing; a baseline).
 */
export type TimingPolicyName = "llm" | "cdhf" | "jev" | "always";

/**
 * One timing decision. Logged for every shown ghost under every policy
 * (stage "show", with the features, so any condition trains the predictor),
 * for every CDHF call skipped before the model ("gate"), and for every Jev
 * verdict ("jev").
 */
export interface TimingEvent {
  type: "timing";
  t: number;
  policy: TimingPolicyName;
  stage: "gate" | "show" | "jev";
  decision: "skip" | "show" | "suggest" | "wait" | "error";
  /** Predicted acceptance (CDHF) or the Jev's stated probability. */
  p?: number;
  /** Shannon entropy (bits) of the CDHF context-only prediction. */
  entropy?: number;
  suggestionId?: string;
  mode?: FillMode;
  /** Feature vector the prediction used (suggest/timing/features.ts names). */
  features?: Record<string, number>;
  /** Jev round trip. */
  latencyMs?: number;
  why?: string;
}

/** What the Jev sees each poll (window-relative like a FillRequest). */
export interface JevRequest {
  grid: string;
  origin: Point;
  size: { w: number; h: number };
  recent: RecentPlacement[];
  activity: {
    idleMs: number;
    placements2s: number;
    placements10s: number;
    eraseShare: number;
    dismissRun: number;
    acceptRate5: number;
  };
  /** The verified ghost waiting for its moment, if any (anchor window-relative). */
  held: { kind: SuggestionKind; label: string; confidence: number; cells: number; anchor: Point } | null;
  /** A ghost is on screen now. */
  showing: boolean;
  lastGhosts: GhostHistoryItem[];
}

export interface JevVerdict {
  suggest: boolean;
  /** 0..1, how sure a ghost now would be welcome. */
  p: number;
  why: string;
}

/** POST /when (Authorization: Bearer <session token>) */
export interface ProxyWhenBody {
  sessionId: string;
  request: JevRequest;
}

export interface ProxyWhenResponse {
  verdict: JevVerdict | null;
  latencyMs: number;
  model: string;
  promptVersion: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Prompt rendering (owned by fill/prompt.ts; used by the proxy and eval)
// ---------------------------------------------------------------------------

/**
 * `apps/editor/src/fill/prompt.ts` must export:
 *   PROMPT_VERSION: string
 *   renderFillPrompt(req: FillRequest): RenderedPrompt
 *   parseModelAnswer(raw: unknown): ModelAnswer | null   // strict validation, null on garbage
 */
export interface RenderedPrompt {
  system: string;
  user: string;
  /** JSON schema for the model's structured output (Gemini responseSchema subset). */
  responseSchema: Record<string, unknown>;
  promptVersion: string;
}

// ---------------------------------------------------------------------------
// Proxy HTTP API (proxy/src)
// ---------------------------------------------------------------------------

/** POST /fill  (Authorization: Bearer <session token>) */
export interface ProxyFillBody {
  sessionId: string;
  request: FillRequest;
  /** 2 = two samples for twoSample confidence or variety. Default 1. */
  samples?: 1 | 2;
  temperature?: number;
}

export interface ProxyFillResponse {
  /** First (or only) parsed answer; null when the model declined or output was unusable. */
  answer: ModelAnswer | null;
  /** All parsed answers when samples = 2. */
  answers?: (ModelAnswer | null)[];
  /** Mean token log-probability of the answer when the upstream exposes it. */
  logprob?: number;
  latencyMs: number;
  model: string;
  promptVersion: string;
  requestHash: string;
  error?: string;
}

/** POST /log */
export interface ProxyLogBody {
  sessionId: string;
  events: LogEvent[];
}

/** GET /session?token=...  -> per-token condition and config overrides */
export interface ProxySessionResponse {
  sessionId: string;
  condition: "llm" | "algo" | "markov" | "none" | "stub";
  overrides: Record<string, unknown>;
}

/** One line of proxy/.data/recordings/<sessionId>.jsonl — what the offline suite replays. */
export interface Recording {
  t: string; // ISO time
  sessionId: string;
  requestHash: string;
  request: FillRequest;
  answer: ModelAnswer | null;
  answers?: (ModelAnswer | null)[];
  logprob?: number;
  latencyMs: number;
  model: string;
  promptVersion: string;
  error?: string;
  /** Sampling temperature sent upstream (added by proxy, G-09). */
  temperature?: number;
  /** Sample count requested (added by proxy, G-09). */
  samples?: 1 | 2;
  /** Raw model text per sample, kept only when a sample failed to parse (added by proxy, G-09). */
  raw?: (string | null)[];
}
