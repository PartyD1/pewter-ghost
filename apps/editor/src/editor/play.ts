/**
 * Play mode: the fork's knight (player/playerController.ts, unchanged) in the
 * level being edited, with live enemies, collectables and the goal flag.
 *
 * - Reaching the flag ends Play with reachedGoal = true.
 * - Deaths (health gone or a fall) are counted; the knight respawns at the
 *   last checkpoint touched (else the start) and enemies/collectables reset.
 * - Question blocks are roulette blocks (rouletteBlock.ts): hit one from below
 *   and it pays out the face it is showing.
 * - Emits play.start / play.end through the injected logger.
 *
 * Play never writes to the level model or the tile layer; it reads the
 * renderer's layer for collisions and creates its own live objects.
 */
import Phaser from "phaser";
import { COLLECTABLE_KINDS, ENEMY_KINDS, ONE_WAY_TILES, TILE, type Entity } from "../contracts";
import { computePatrol } from "../level/entities";
import type { LevelModel } from "../level/LevelModel";
import { configurePlayerSprite, PlayerController, WORLD_GRAVITY_Y } from "../player/playerController";
import { oneWayCatches } from "../player/oneWay";
import { JUMP_VELOCITY_PX, MAX_RUN_SPEED_PX, TERMINAL_VELOCITY_PX } from "../player/playerPhysics";
import { isStomp } from "../entities/brains";
import type { EnemyHost, EnemySprite, PelletSpec } from "../entities/EnemySprite";
import { Slime } from "../entities/Slime";
import { UltraSlime } from "../entities/UltraSlime";
import type { EditorLogger, PlayResult } from "./api";
import type { CameraController } from "./camera";
import { CheckpointTracker } from "./checkpoints";
import { ASSET, DEPTH, ENTITY_FRAME, FRAME, TILE_PX } from "./constants";
import { MotionInterpolator } from "./motionSmoothing";
import type { Renderer } from "./render";
import { bumpTarget, faceAt, RouletteBlocks, slimeCell, type BumpCounts, type RouletteFace } from "./rouletteBlock";

export const MAX_HEALTH = 5;
/** Keys PlayerController registers (createCursorKeys + W,A,S,D). */
const PLAYER_KEY_CODES = [
  Phaser.Input.Keyboard.KeyCodes.UP,
  Phaser.Input.Keyboard.KeyCodes.DOWN,
  Phaser.Input.Keyboard.KeyCodes.LEFT,
  Phaser.Input.Keyboard.KeyCodes.RIGHT,
  Phaser.Input.Keyboard.KeyCodes.SPACE,
  Phaser.Input.Keyboard.KeyCodes.SHIFT,
  Phaser.Input.Keyboard.KeyCodes.W,
  Phaser.Input.Keyboard.KeyCodes.A,
  Phaser.Input.Keyboard.KeyCodes.S,
  Phaser.Input.Keyboard.KeyCodes.D,
];
/**
 * Tile collider processCallback: one-way platforms (player/oneWay.ts) stop a
 * body only while it lands on them from above, and not while the knight
 * drops through. physsim's sim.ts collide() applies the same rule.
 */
function oneWayProcess(dropping: () => boolean): Phaser.Types.Physics.Arcade.ArcadePhysicsCallback {
  return (obj, tileObj) => {
    const tile = tileObj as Phaser.Tilemaps.Tile;
    if (!ONE_WAY_TILES.has(tile.index)) return true;
    const body = (obj as Phaser.Types.Physics.Arcade.GameObjectWithBody).body as Phaser.Physics.Arcade.Body;
    return oneWayCatches(body.prev.y + body.height, body.deltaY(), tile.pixelY, dropping());
  };
}

const INVULNERABLE_MS = 1000;
const RESPAWN_DELAY_MS = 700;
// Was -360 when the Jump power slider (then defaulting to 1) scaled it; the
// feel retune baked in 90% (-360 * 0.9), so the bounce keeps the same feel.
const STOMP_BOUNCE_PX = -324;
const FALL_MARGIN_PX = 3 * TILE_PX;
/** Alpha of a checkpoint the knight has not activated (the active one is opaque). */
const CHECKPOINT_IDLE_ALPHA = 0.45;
/** A slime leaves the top of a roulette block with this little hop. */
const SLIME_HOP_PX = -140;
/** The window in a roulette block that shows its face: a dark square over the "?". */
const FACE_PLATE = { sizePx: 12, color: 0x2a1a12 } as const;
const FACE_FRAME: Record<RouletteFace, number> = { coin: FRAME.COIN, fruit: FRAME.FRUIT, slime: FRAME.SLIME };
/** The slime art sits in the lower part of its frame: lift it to the middle of the plate. */
const FACE_LIFT_PX: Record<RouletteFace, number> = { coin: 0, fruit: 0, slime: 3 };
/** A block that has paid out is dimmed by this much black. */
const SPENT_ALPHA = 0.5;
/** A coin or fruit that came out of a block rises this far while it fades. */
const POP = { risePx: 20, ms: 450 } as const;

/** The live face of one question block: a plate with the current icon on it. */
interface BlockFace {
  x: number;
  y: number;
  plate: Phaser.GameObjects.Rectangle;
  icon: Phaser.GameObjects.Image;
  /** What the icon shows now; undefined once the block is spent. */
  showing: RouletteFace | undefined;
}

type Knight = Phaser.Types.Physics.Arcade.SpriteWithDynamicBody & { isFalling?: boolean };

export interface PlayHud {
  health: number;
  maxHealth: number;
  coins: number;
  coinsTotal: number;
  deaths: number;
  timeMs: number;
  hasGoal: boolean;
  /** Text of a sign the knight is standing at. */
  sign?: string;
  dying: boolean;
}

export interface PlayDeps {
  scene: Phaser.Scene;
  model: LevelModel;
  renderer: Renderer;
  camera: CameraController;
  log: EditorLogger;
  clock?: () => number;
  onHud?: (hud: PlayHud) => void;
  onEnd?: (result: PlayResult) => void;
}

export class PlayController implements EnemyHost {
  private active = false;
  private knight: Knight | null = null;
  private controller: PlayerController | null = null;
  private enemies: EnemySprite[] = [];
  private enemyGroup: Phaser.Physics.Arcade.Group | null = null;
  private pellets: Phaser.Physics.Arcade.Group | null = null;
  private pickups: Phaser.Physics.Arcade.StaticGroup | null = null;
  private colliders: Phaser.Physics.Arcade.Collider[] = [];
  private entities: Entity[] = [];
  private health = MAX_HEALTH;
  private coins = 0;
  private coinsTotal = 0;
  private deaths = 0;
  private elapsedMs = 0;
  private invulnerableMs = 0;
  private dyingMs = -1;
  private signText: string | undefined;
  private signs: Phaser.GameObjects.Image[] = [];
  private goalReached = false;
  private checkpoints = new CheckpointTracker({ x: 0, y: 0 }, []);
  private roulette = new RouletteBlocks();
  private blockFaces: BlockFace[] = [];
  /** Short-lived pictures (a coin leaving a block), moved by the Play clock; removed with the world. */
  private pops: { img: Phaser.GameObjects.Image; fromY: number; ageMs: number }[] = [];
  private startedAt = 0;
  private readonly clock: () => number;
  private readonly motion = new MotionInterpolator<Phaser.GameObjects.GameObject & { x: number; y: number }>();
  private stepsSinceDraw = 0;

  private readonly onWorldStep = (): void => {
    this.stepsSinceDraw++;
  };

  /** Runs before the camera's follow, which then tracks the knight's drawn position. */
  private readonly onPreRender = (): void => {
    const world = this.deps.scene.physics.world as unknown as { _elapsed: number; _frameTimeMS: number; timeScale: number };
    const alpha = world._elapsed / (world._frameTimeMS * world.timeScale);
    this.motion.beginDraw(this.movingObjects(), this.stepsSinceDraw, alpha);
    this.stepsSinceDraw = 0;
  };

  private readonly onPostRender = (): void => {
    this.motion.endDraw();
  };

  constructor(private readonly deps: PlayDeps) {
    this.clock = deps.clock ?? (() => performance.now());
  }

  get isActive(): boolean {
    return this.active;
  }

  get stats(): { deaths: number; coins: number; health: number; timeMs: number } {
    return { deaths: this.deaths, coins: this.coins, health: this.health, timeMs: this.elapsedMs };
  }

  /** What the question blocks have paid out in this Play, by face. */
  get bumps(): BumpCounts {
    return this.roulette.counts;
  }

  /** The live knight sprite (e2e tests). */
  get knightSprite(): Knight | null {
    return this.knight;
  }

  // EnemyHost
  spawnPellet(p: PelletSpec): void {
    if (!this.pellets) return;
    // Old pellets (Slime.ts:130-131, UltraSlime.ts:146-161): "pellets" frame 1
    // (Slime), 0 (Ultra Slime) or 2 (mega), drawn at setScale(2). The body
    // size is halved to cancel the scale, so hit boxes stay 4 / 6 px.
    const frame = p.mega ? 2 : p.kind === "ultraslime" ? 0 : 1;
    const s = this.pellets.create(p.x, p.y, ASSET.pellets, frame) as Phaser.Types.Physics.Arcade.SpriteWithDynamicBody;
    s.setScale(2);
    s.setDepth(DEPTH.pellets);
    s.body.setAllowGravity(false);
    s.body.setSize(p.mega ? 3 : 2, p.mega ? 3 : 2, true);
    s.setVelocityX(p.speed * p.dir);
    s.setData("damage", p.damage);
    s.setData("lifeMs", p.lifeMs);
  }

  start(): boolean {
    if (this.active) return false;
    const { scene, model, renderer, camera } = this.deps;
    this.active = true;
    this.goalReached = false;
    this.dyingMs = -1;
    this.invulnerableMs = 0;
    this.deaths = 0;
    this.elapsedMs = 0;
    this.startedAt = this.clock();
    this.entities = model.entities.map((e) => ({ ...e, patrol: e.patrol ? [e.patrol[0], e.patrol[1]] : undefined }));
    this.checkpoints = new CheckpointTracker(model.start, this.entities);
    this.roulette = new RouletteBlocks();

    renderer.setEditView(false);
    // Side walls at the level's edges (the knight collides with world bounds).
    scene.physics.world.setBounds(0, 0, renderer.widthPx, renderer.heightPx);
    scene.physics.world.setBoundsCollision(true, true, false, false);
    scene.physics.world.gravity.y = WORLD_GRAVITY_Y;

    const start = model.start;
    const knight = scene.physics.add.sprite(
      start.x * TILE_PX + TILE_PX / 2,
      start.y * TILE_PX + TILE_PX / 2,
      ASSET.tiles,
      FRAME.KNIGHT,
    ) as Knight;
    knight.setDepth(DEPTH.player);
    configurePlayerSprite(knight);
    this.knight = knight;
    knight.setMaxVelocity(MAX_RUN_SPEED_PX, Math.max(TERMINAL_VELOCITY_PX, Math.abs(JUMP_VELOCITY_PX) + 1));
    this.controller = new PlayerController(scene, knight);

    this.pellets = scene.physics.add.group({ allowGravity: false });
    this.enemyGroup = scene.physics.add.group();
    this.pickups = scene.physics.add.staticGroup();
    const layer = renderer.collisionLayer;
    const knightOneWay = oneWayProcess(() => this.controller?.dropping ?? false);
    const othersOneWay = oneWayProcess(() => false);
    this.colliders.push(
      scene.physics.add.collider(knight, layer, undefined, knightOneWay),
      scene.physics.add.collider(this.enemyGroup, layer, undefined, othersOneWay),
      scene.physics.add.collider(this.pellets, layer, (p) => (p as Phaser.GameObjects.GameObject).destroy(), othersOneWay),
      scene.physics.add.overlap(knight, this.pellets, (_k, p) => this.onPellet(p as Phaser.Physics.Arcade.Sprite)),
      scene.physics.add.overlap(knight, this.enemyGroup, (_k, e) => this.onEnemy(e as EnemySprite)),
      scene.physics.add.overlap(knight, this.pickups, (_k, o) => this.onPickup(o as Phaser.Physics.Arcade.Image)),
    );
    this.spawnWorld();

    camera.follow(knight, (dx, dy) => this.motion.shiftDrawn(knight, dx, dy));
    this.stepsSinceDraw = 0;
    scene.physics.world.on(Phaser.Physics.Arcade.Events.WORLD_STEP, this.onWorldStep);
    scene.game.events.on(Phaser.Core.Events.PRE_RENDER, this.onPreRender);
    scene.game.events.on(Phaser.Core.Events.POST_RENDER, this.onPostRender);
    this.deps.log({ type: "play.start", t: this.startedAt });
    this.emitHud();
    return true;
  }

  /** End Play. reachedGoal = the knight touched the flag. */
  stop(reachedGoal = false): PlayResult | undefined {
    if (!this.active) return undefined;
    const { scene, renderer, camera } = this.deps;
    this.active = false;
    scene.physics.world.off(Phaser.Physics.Arcade.Events.WORLD_STEP, this.onWorldStep);
    scene.game.events.off(Phaser.Core.Events.PRE_RENDER, this.onPreRender);
    scene.game.events.off(Phaser.Core.Events.POST_RENDER, this.onPostRender);
    this.motion.endDraw();
    for (const c of this.colliders) c.destroy();
    this.colliders = [];
    this.clearWorld();
    this.pellets?.destroy(true);
    this.enemyGroup?.destroy(true);
    this.pickups?.destroy(true);
    this.pellets = this.enemyGroup = null;
    this.pickups = null;
    this.knight?.destroy();
    this.knight = null;
    this.controller = null;
    scene.physics.world.gravity.y = 0;
    // The controller registered cursor and WASD keys (with capture); release them
    // so Space and arrows work in the editor and in text fields again.
    // Only the controller's keys are removed: other modules' Phaser keys stay.
    const kb = scene.input.keyboard;
    if (kb) for (const code of PLAYER_KEY_CODES) kb.removeKey(code, true, true);
    camera.stopFollow();
    renderer.setEditView(true);
    const bumps = this.roulette.counts;
    const result: PlayResult = { reachedGoal, deaths: this.deaths, coins: this.coins, timeMs: Math.round(this.elapsedMs), bumps };
    this.deps.log({ type: "play.end", t: this.clock(), reachedGoal, deaths: this.deaths, bumps });
    this.deps.onEnd?.(result);
    return result;
  }

  update(deltaMs: number): void {
    if (!this.active || !this.knight || !this.controller) return;
    this.deps.camera.setFollowFrame(deltaMs);
    if (this.goalReached) {
      this.stop(true);
      return;
    }
    const knight = this.knight;
    this.elapsedMs += deltaMs;

    if (this.dyingMs >= 0) {
      this.dyingMs += deltaMs;
      knight.setAlpha(Math.floor(this.dyingMs / 80) % 2 ? 0.2 : 0.8);
      if (this.dyingMs >= RESPAWN_DELAY_MS) this.respawn();
      this.emitHud();
      return;
    }

    this.controller.update(deltaMs);
    this.checkHeadBump();
    this.drawBlockFaces();
    this.stepPops(deltaMs);

    const target = { x: knight.x, y: knight.y };
    for (const e of this.enemies) e.step(deltaMs, target);

    if (this.pellets) {
      for (const p of [...this.pellets.getChildren()] as Phaser.Physics.Arcade.Sprite[]) {
        const life = (p.getData("lifeMs") as number) - deltaMs;
        if (life <= 0) p.destroy();
        else p.setData("lifeMs", life);
      }
    }

    if (this.invulnerableMs > 0) {
      this.invulnerableMs = Math.max(0, this.invulnerableMs - deltaMs);
      knight.setAlpha(this.invulnerableMs > 0 && Math.floor(this.invulnerableMs / 100) % 2 ? 0.4 : 1);
    }

    this.signText = undefined;
    for (const e of this.entities) {
      if (e.kind !== "sign" || !e.text) continue;
      const cx = e.x * TILE_PX + TILE_PX / 2;
      const cy = e.y * TILE_PX + TILE_PX / 2;
      if (Math.abs(knight.x - cx) < TILE_PX && Math.abs(knight.y - cy) < TILE_PX) this.signText = e.text;
    }

    const fell = knight.y > this.deps.renderer.heightPx + FALL_MARGIN_PX;
    if (fell || this.health <= 0) this.die();
    if (this.active) this.emitHud();
  }

  /** Everything physics moves. Pickups and signs stand still. */
  private movingObjects(): (Phaser.GameObjects.GameObject & { x: number; y: number })[] {
    const pellets = (this.pellets?.getChildren() ?? []) as Phaser.Physics.Arcade.Sprite[];
    return [...(this.knight ? [this.knight] : []), ...this.enemies, ...pellets];
  }

  private spawnWorld(): void {
    const { scene } = this.deps;
    this.health = MAX_HEALTH;
    this.coins = 0;
    this.coinsTotal = 0;
    this.roulette.refill();
    for (const e of this.entities) {
      if (ENEMY_KINDS.has(e.kind)) {
        this.addEnemy(e);
      } else if (COLLECTABLE_KINDS.has(e.kind) || e.kind === "flag" || e.kind === "checkpoint") {
        const img = this.pickups!.create(e.x * TILE_PX + TILE_PX / 2, e.y * TILE_PX + TILE_PX / 2, ASSET.tiles, ENTITY_FRAME[e.kind]) as Phaser.Physics.Arcade.Image;
        img.setDepth(DEPTH.entities);
        img.setData("kind", e.kind);
        img.setData("id", e.id);
        const body = img.body as Phaser.Physics.Arcade.StaticBody;
        if (e.kind === "checkpoint") img.setAlpha(this.checkpoints.isActive(e.id) ? 1 : CHECKPOINT_IDLE_ALPHA);
        if (e.kind === "flag" || e.kind === "checkpoint") body.setSize(8, 16, true);
        else body.setSize(10, 10, true);
        if (e.kind === "coin") this.coinsTotal++;
      } else if (e.kind === "sign") {
        const img = scene.add.image(e.x * TILE_PX, e.y * TILE_PX, ASSET.tiles, ENTITY_FRAME.sign).setOrigin(0, 0);
        img.setDepth(DEPTH.entities);
        img.setData("playObject", true);
        this.signs.push(img);
      }
    }
    this.spawnBlockFaces();
  }

  /** One face per question block in the level. */
  private spawnBlockFaces(): void {
    const { scene, model } = this.deps;
    for (let y = 0; y < model.h; y++) {
      for (let x = 0; x < model.w; x++) {
        if (model.tileAt(x, y) !== TILE.QUESTION) continue;
        const cx = x * TILE_PX + TILE_PX / 2;
        const cy = y * TILE_PX + TILE_PX / 2;
        const plate = scene.add.rectangle(cx, cy, FACE_PLATE.sizePx, FACE_PLATE.sizePx, FACE_PLATE.color).setDepth(DEPTH.tiles + 1);
        const face = faceAt(this.elapsedMs, x, y);
        const icon = scene.add.image(cx, cy - FACE_LIFT_PX[face], ASSET.tiles, FACE_FRAME[face]).setDepth(DEPTH.tiles + 2);
        this.blockFaces.push({ x, y, plate, icon, showing: face });
      }
    }
  }

  /** Turn each live block's icon to the face the clock says it shows. */
  private drawBlockFaces(): void {
    for (const b of this.blockFaces) {
      if (b.showing === undefined) continue;
      const face = faceAt(this.elapsedMs, b.x, b.y);
      if (face === b.showing) continue;
      b.showing = face;
      b.icon.setFrame(FACE_FRAME[face]).setY(b.y * TILE_PX + TILE_PX / 2 - FACE_LIFT_PX[face]);
    }
  }

  /** The block at (x, y) has paid out: no icon, and the whole block goes dark. */
  private showSpent(x: number, y: number): void {
    const b = this.blockFaces.find((f) => f.x === x && f.y === y);
    if (!b) return;
    b.showing = undefined;
    b.icon.setVisible(false);
    b.plate.setSize(TILE_PX, TILE_PX).setOrigin(0.5).setFillStyle(0x000000, SPENT_ALPHA);
  }

  /** A picture of what came out, rising from the block and fading. */
  private pop(face: RouletteFace, x: number, y: number): void {
    const fromY = y * TILE_PX - TILE_PX / 2;
    const img = this.deps.scene.add.image(x * TILE_PX + TILE_PX / 2, fromY, ASSET.tiles, FACE_FRAME[face]);
    img.setDepth(DEPTH.player + 1);
    this.pops.push({ img, fromY, ageMs: 0 });
  }

  private stepPops(deltaMs: number): void {
    for (const p of this.pops) {
      p.ageMs += deltaMs;
      const k = Math.min(1, p.ageMs / POP.ms);
      // Fast at first, slowing to a stop (ease-out), fading as it goes.
      p.img.setY(p.fromY - POP.risePx * (1 - (1 - k) * (1 - k))).setAlpha(1 - k);
      if (k >= 1) p.img.destroy();
    }
    this.pops = this.pops.filter((p) => p.ageMs < POP.ms);
  }

  private addEnemy(e: Entity): EnemySprite {
    const { scene } = this.deps;
    const enemy = e.kind === "slime" ? new Slime(scene, e, this) : new UltraSlime(scene, e, this);
    this.enemyGroup!.add(enemy);
    enemy.body.setAllowGravity(true);
    this.enemies.push(enemy);
    return enemy;
  }

  private clearWorld(): void {
    for (const e of this.enemies) e.destroy();
    this.enemies = [];
    this.pickups?.clear(true, true);
    this.pellets?.clear(true, true);
    for (const s of this.signs) s.destroy();
    this.signs = [];
    for (const b of this.blockFaces) {
      b.plate.destroy();
      b.icon.destroy();
    }
    this.blockFaces = [];
    for (const p of this.pops) p.img.destroy();
    this.pops = [];
  }

  private onPellet(p: Phaser.Physics.Arcade.Sprite): void {
    if (this.dyingMs >= 0) return;
    const dmg = (p.getData("damage") as number) ?? 1;
    p.destroy();
    this.damage(dmg);
  }

  private onEnemy(e: EnemySprite): void {
    if (!this.knight || this.dyingMs >= 0 || !e.alive) return;
    const body = this.knight.body;
    if (isStomp({ bottom: body.bottom, prevBottom: body.prev.y + body.height, vy: body.velocity.y }, e.headY)) {
      e.stomp();
      body.velocity.y = STOMP_BOUNCE_PX;
      return;
    }
    if (this.invulnerableMs > 0) return;
    this.damage(1);
    body.velocity.x = (this.knight.x < e.x ? -1 : 1) * 160;
    body.velocity.y = -200;
  }

  private onPickup(o: Phaser.Physics.Arcade.Image): void {
    if (this.dyingMs >= 0) return;
    const kind = o.getData("kind") as Entity["kind"];
    if (kind === "flag") {
      // Never tear the world down inside a physics callback: finish in update().
      this.goalReached = true;
      return;
    }
    if (kind === "checkpoint") {
      // Stays in the world; activating it only moves the respawn point.
      if (this.checkpoints.activate(o.getData("id") as string)) this.showActiveCheckpoint();
      return;
    }
    if (kind === "coin") this.coins++;
    if (kind === "fruit") this.health = Math.min(MAX_HEALTH, this.health + 1);
    o.destroy();
  }

  /**
   * The knight's head stopped against a tile on the last physics step: if that
   * tile is a question block that has not paid out yet, it pays out now. The
   * flag can still be set on a frame with no step; a spent block ignores it.
   */
  private checkHeadBump(): void {
    const body = this.knight?.body;
    if (!body || !body.blocked.up) return;
    const { model } = this.deps;
    const hit = bumpTarget(body, (x, y) => model.tileAt(x, y) === TILE.QUESTION, TILE_PX);
    if (!hit) return;
    const face = this.roulette.bump(hit.x, hit.y, this.elapsedMs);
    if (face) this.payOut(face, hit.x, hit.y);
  }

  private payOut(face: RouletteFace, x: number, y: number): void {
    this.showSpent(x, y);
    if (face === "coin") this.coins++;
    else if (face === "fruit") this.health = Math.min(MAX_HEALTH, this.health + 1);
    else this.dropSlime(x, y);
    if (face !== "slime") this.pop(face, x, y);
  }

  /**
   * A slime comes out of the top of the block at (x, y) and walks the floor it
   * lands on. It is not part of the level, so it is gone at the next respawn.
   * When the top is covered it has nowhere to go and bites the knight instead.
   */
  private dropSlime(x: number, y: number): void {
    const { model } = this.deps;
    const cell = slimeCell(x, y, (cx, cy) => model.isSolid(cx, cy));
    if (!cell) {
      this.damage(1);
      return;
    }
    let floorY = cell.y;
    while (floorY + 1 < model.h && !model.isSolid(cell.x, floorY + 1)) floorY++;
    const slime = this.addEnemy({
      id: `roulette-${x}-${y}`,
      kind: "slime",
      x: cell.x,
      y: cell.y,
      patrol: computePatrol(model, cell.x, floorY),
    });
    slime.body.setVelocityY(SLIME_HOP_PX);
  }

  private showActiveCheckpoint(): void {
    for (const o of (this.pickups?.getChildren() ?? []) as Phaser.Physics.Arcade.Image[]) {
      if (o.getData("kind") !== "checkpoint") continue;
      o.setAlpha(this.checkpoints.isActive(o.getData("id") as string) ? 1 : CHECKPOINT_IDLE_ALPHA);
    }
  }

  private damage(n: number): void {
    if (this.invulnerableMs > 0) return;
    this.health -= n;
    this.invulnerableMs = INVULNERABLE_MS;
  }

  private die(): void {
    if (this.dyingMs >= 0 || !this.knight) return;
    this.deaths++;
    this.dyingMs = 0;
    this.knight.body.setVelocity(0, 0);
    this.knight.body.setAllowGravity(false);
    this.knight.body.enable = false;
  }

  private respawn(): void {
    const knight = this.knight;
    if (!knight) return;
    this.dyingMs = -1;
    this.invulnerableMs = 0;
    const st = this.checkpoints.respawn;
    knight.body.enable = true;
    knight.body.setAllowGravity(true);
    knight.body.reset(st.x * TILE_PX + TILE_PX / 2, st.y * TILE_PX + TILE_PX / 2);
    knight.setAlpha(1);
    this.controller?.reset();
    // Fresh attempt: enemies and collectables come back.
    this.clearWorld();
    this.spawnWorld();
  }

  private emitHud(): void {
    this.deps.onHud?.({
      health: Math.max(0, this.health),
      maxHealth: MAX_HEALTH,
      coins: this.coins,
      coinsTotal: this.coinsTotal,
      deaths: this.deaths,
      timeMs: this.elapsedMs,
      hasGoal: this.entities.some((e) => e.kind === "flag"),
      sign: this.signText,
      dying: this.dyingMs >= 0,
    });
  }
}
