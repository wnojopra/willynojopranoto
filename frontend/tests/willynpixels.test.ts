import { BallSim } from '../src/willynpixels/engine/BallSim';
import { WorldGrid } from '../src/willynpixels/engine/WorldGrid';
import {
  BallType,
  DamageRule,
  FLAG_EXPOSED,
  FLAG_POISONED,
  INITIAL_MINEABLE_PIXELS,
  OVERVIEW_CELLS,
  PIXEL_BASE_HP,
  POISON_DEFAULT_GEN,
  POISON_GEN_SHIFT,
  PixelType,
  WORLD_PIXELS,
  WORLD_SIZE,
  isMineableType,
} from '../src/willynpixels/engine/types';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

function assertEq<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${msg}): expected ${String(expected)}, got ${String(actual)}`);
  }
}

function testWorldgenExact10MAndOverview(grid: WorldGrid): void {
  assertEq(grid.pixelsRemaining, INITIAL_MINEABLE_PIXELS, 'initial pixelsRemaining === 10,000,000');
  assertEq(grid.pixelsMined, 0, 'initial pixelsMined === 0');

  let mineable = 0;
  let nonEmpty = 0;
  let whiteCount = 0;
  let silverCount = 0;
  let goldenCount = 0;

  for (let i = 0; i < WORLD_PIXELS; i++) {
    const t = grid.pixelType[i];
    if (t !== PixelType.EMPTY) nonEmpty++;
    if (isMineableType(t)) mineable++;
    if (t === PixelType.SOLID_WHITE) whiteCount++;
    else if (t === PixelType.SILVER) silverCount++;
    else if (t === PixelType.GOLDEN) goldenCount++;
  }

  assertEq(mineable, INITIAL_MINEABLE_PIXELS, 'counted mineable pixels === 10,000,000');
  assert(whiteCount > 1000, `expected buried SOLID_WHITE landmarks, got ${whiteCount}`);
  assertEq(silverCount, 12, '12 Silver Pixels generated');
  assertEq(goldenCount, 1, '1 Golden Pixel generated');

  let overviewSolidSum = 0;
  for (let b = 0; b < OVERVIEW_CELLS; b++) {
    overviewSolidSum += grid.blockSolidCount[b];
  }
  assertEq(overviewSolidSum, nonEmpty, '400x400 overview blockSolidCount sum matches exact non-empty pixels');
}

function testSpecialPixelProtectionAndGlints(grid: WorldGrid): void {
  const sim = new BallSim();
  const gx = grid.goldenX;
  const gy = grid.goldenY;
  const gIdx = gy * WORLD_SIZE + gx;
  assertEq(grid.pixelType[gIdx], PixelType.GOLDEN, 'golden pixel at (goldenX, goldenY)');

  // Normal balls and poison must NOT damage or infect the Golden Pixel
  assertEq(grid.damagePixel(gx, gy, 999, DamageRule.NORMAL), false, 'normal rule cannot damage Golden Pixel');
  assertEq(grid.damagePixel(gx, gy, 999, DamageRule.SILVER_SEEKER), false, 'silver rule cannot damage Golden Pixel');
  assertEq(sim.enqueuePoison(grid, gx, gy, 10), false, 'poison cannot infect Golden Pixel');
  assertEq(grid.pixelHp[gIdx], PIXEL_BASE_HP[PixelType.GOLDEN], 'Golden Pixel HP intact');

  // Breaking an adjacent regular pixel exposes the Golden Pixel glint
  const adjX = gx - 1;
  const adjIdx = gy * WORLD_SIZE + adjX;
  grid.pixelType[adjIdx] = PixelType.STRATUM_0;
  grid.pixelHp[adjIdx] = 1;
  const glintsBefore = grid.glintCount;
  assertEq(grid.damagePixel(adjX, gy, 5, DamageRule.NORMAL), true, 'adjacent rock breaks');
  assert((grid.pixelFlags[gIdx] & FLAG_EXPOSED) !== 0, 'Golden Pixel marked FLAG_EXPOSED');
  assertEq(grid.glintCount, glintsBefore + 1, 'Golden Pixel added to glint buffer');

  // Golden Seeker rule shatters the Golden Pixel and removes its glint in O(1)
  assertEq(grid.damagePixel(gx, gy, 999, DamageRule.GOLDEN_SEEKER), true, 'golden seeker shatters Golden Pixel');
  assertEq(grid.goldenMined, 1, 'goldenMined incremented');
  assertEq(grid.glintCount, glintsBefore, 'Golden Pixel glint removed on break');
}

function cloneFromBaseline(
  baseGrid: WorldGrid,
  baseType: Uint8Array,
  baseHp: Uint16Array,
): WorldGrid {
  baseGrid.pixelType.set(baseType);
  baseGrid.pixelHp.set(baseHp);
  baseGrid.pixelFlags.fill(0);
  baseGrid.purpleMined = 0;
  baseGrid.silverMined = 0;
  baseGrid.goldenMined = 0;
  baseGrid.rebuildDerivedState();
  return baseGrid;
}

function testBoundedPoisonDecayAndToughRock(grid: WorldGrid): void {
  const sim = new BallSim();

  // Fill a 60x60 test slab of 1-HP STRATUM_0 rock to verify poison cannot percolate infinitely
  const cx = 600;
  const cy = 600;
  for (let dy = -30; dy <= 30; dy++) {
    for (let dx = -30; dx <= 30; dx++) {
      const idx = (cy + dy) * WORLD_SIZE + (cx + dx);
      grid.pixelType[idx] = PixelType.STRATUM_0;
      grid.pixelHp[idx] = 1;
      grid.pixelFlags[idx] = 0;
    }
  }
  grid.rebuildDerivedState();

  const startRemaining = grid.pixelsRemaining;
  assertEq(sim.enqueuePoison(grid, cx, cy, POISON_DEFAULT_GEN), true, 'seed single poison pixel');

  for (let tick = 0; tick < 500 && sim.poisonCount > 0; tick++) {
    sim.step(grid, 1.0);
  }

  assertEq(sim.poisonCount, 0, 'poison frontier terminates cleanly to 0');
  const eroded = startRemaining - grid.pixelsRemaining;
  assert(eroded >= 1 && eroded < 250, `expected bounded local poison pocket (1..249 px), got ${eroded}`);

  // Verify poison wears off on high-HP STRATUM_7 (32 HP) and clears FLAG_POISONED so it can be re-infected
  const tx = 650;
  const ty = 650;
  const tIdx = ty * WORLD_SIZE + tx;
  grid.pixelType[tIdx] = PixelType.STRATUM_7;
  grid.pixelHp[tIdx] = 32;
  grid.pixelFlags[tIdx] = 0;

  assertEq(sim.enqueuePoison(grid, tx, ty, 3), true, 'infect 32-HP rock with gen=3');
  for (let tick = 0; tick < 200 && sim.poisonCount > 0; tick++) {
    sim.step(grid, 1.0);
  }
  assertEq(sim.poisonCount, 0, 'tough-rock poison decayed to 0');
  assertEq(grid.pixelHp[tIdx], 29, 'gen=3 dealt exactly 3 poison damage before expiring');
  assertEq(grid.pixelFlags[tIdx] & FLAG_POISONED, 0, 'FLAG_POISONED cleared on expiry');
  assertEq(sim.enqueuePoison(grid, tx, ty, 4), true, 'expired rock can be re-poisoned');
}

function testSaveLoadSnapshotRebuildsActivePoison(grid: WorldGrid): void {
  const sim = new BallSim();

  // Seed 10 poisoned pixels (plus 1 legacy v1 save pixel with gen=0 in upper nibble)
  const coords: Array<[number, number]> = [];
  for (let k = 0; k < 10; k++) {
    const x = 1400 + k;
    const y = 1400;
    const idx = y * WORLD_SIZE + x;
    grid.pixelType[idx] = PixelType.STRATUM_1;
    grid.pixelHp[idx] = 2;
    grid.pixelFlags[idx] = 0;
    assertEq(sim.enqueuePoison(grid, x, y, 5), true, `enqueue poison #${k}`);
    coords.push([x, y]);
  }
  // Simulate legacy v1 flag without generation bits
  const legacyIdx = 1400 * WORLD_SIZE + 1420;
  grid.pixelType[legacyIdx] = PixelType.STRATUM_0;
  grid.pixelHp[legacyIdx] = 1;
  grid.pixelFlags[legacyIdx] = FLAG_POISONED;

  const savedType = new Uint8Array(grid.pixelType);
  const savedDamage = grid.extractDamageTaken();
  const savedFlags = new Uint8Array(grid.pixelFlags);

  // Restore onto grid + cleared BallSim (mirroring GameEngine.loadSavedState)
  grid.pixelType.fill(PixelType.BORDER);
  grid.pixelHp.fill(0);
  grid.pixelFlags.fill(0);
  grid.restoreFromSnapshot(savedType, savedDamage, savedFlags);
  sim.clear();
  const rebuilt = sim.rebuildPoisonFromGrid(grid);
  assertEq(rebuilt, 11, 'rebuilt all 11 poisoned pixels into active queue');
  assert((grid.pixelFlags[legacyIdx] >>> POISON_GEN_SHIFT) === POISON_DEFAULT_GEN, 'backfilled default gen on legacy pixel');

  for (let tick = 0; tick < 400 && sim.poisonCount > 0; tick++) {
    sim.step(grid, 1.0);
  }
  assertEq(sim.poisonCount, 0, 'restored poison finished ticking instead of freezing');
  for (const [x, y] of coords) {
    assertEq(grid.pixelType[y * WORLD_SIZE + x], PixelType.EMPTY, `restored poisoned pixel (${x},${y}) eroded cleanly`);
  }
}

function testDdaIsolatedSpeckAndMultiBounceShaft(grid: WorldGrid): void {
  const sim = new BallSim();

  // 1. Isolated 1px SOLID_WHITE speck in center of spawn cavern (zero 3x3 gradient fallback test)
  const cx = WORLD_SIZE >> 1;
  const cy = WORLD_SIZE >> 1;
  grid.pixelType[cy * WORLD_SIZE + cx] = PixelType.SOLID_WHITE;
  grid.pixelHp[cy * WORLD_SIZE + cx] = 0;

  assertEq(sim.spawnBall(cx - 4.5, cy + 0.5, 0, BallType.BASIC, 10), true, 'spawn ball aimed at isolated 1px speck');
  for (let tick = 0; tick < 10; tick++) {
    sim.step(grid, 2.0);
  }
  assertEq(sim.activeBalls, 1, 'ball survived bounce off 1px isolated speck');
  assert(!Number.isNaN(sim.bx[0]) && !Number.isNaN(sim.by[0]), 'no NaN position after 1px speck bounce');
  assert(sim.bvx[0] < 0, 'ball reflected backward off 1px speck');

  // 2. High-speed ball inside a tight 2px-wide SOLID_WHITE corridor reflects multiple times in 1 tick
  sim.clear();
  for (let dx = -10; dx <= 10; dx++) {
    grid.pixelType[(cy - 12) * WORLD_SIZE + (cx + dx)] = PixelType.SOLID_WHITE;
    grid.pixelType[(cy - 9) * WORLD_SIZE + (cx + dx)] = PixelType.SOLID_WHITE;
  }
  sim.spawnBall(cx, cy - 10.5, Math.PI * 0.35, BallType.BASIC, 20);
  sim.bvx[0] = 600;
  sim.bvy[0] = 900; // ~18 px total movement in 1 tick across a 2px gap -> exercises multi-bounce cap
  const ev = sim.step(grid, 2.0);
  assert(ev.hits >= 2 && ev.hits <= 3, `expected 2..3 bounces in single high-speed tick, got ${ev.hits}`);
  assertEq(grid.pixelType[(sim.by[0] | 0) * WORLD_SIZE + (sim.bx[0] | 0)], PixelType.EMPTY, 'ball remained in valid empty corridor cell');
}

function runAll(): void {
  const t0 = performance.now();
  const grid = new WorldGrid(20261216);
  const baseType = new Uint8Array(grid.pixelType);
  const baseHp = new Uint16Array(grid.pixelHp);

  testWorldgenExact10MAndOverview(grid);
  testSpecialPixelProtectionAndGlints(grid);
  testBoundedPoisonDecayAndToughRock(cloneFromBaseline(grid, baseType, baseHp));
  testSaveLoadSnapshotRebuildsActivePoison(cloneFromBaseline(grid, baseType, baseHp));
  testDdaIsolatedSpeckAndMultiBounceShaft(cloneFromBaseline(grid, baseType, baseHp));
  const elapsed = (performance.now() - t0).toFixed(0);
  console.log(`✓ All 5 willyn-pixels engine test suites passed in ${elapsed}ms`);
}

runAll();
