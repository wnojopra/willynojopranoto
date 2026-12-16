import {
  BALL_TYPES,
  BallType,
  DamageRule,
  FIXED_DT,
  FLAG_POISONED,
  MAX_BALLS,
  MAX_PARTICLES,
  MAX_POISON_ACTIVE,
  PIXEL_PALETTE_RGB,
  POISON_DEFAULT_GEN,
  POISON_GEN_SHIFT,
  PixelType,
  WORLD_PIXELS,
  WORLD_SIZE,
  canDamageType,
  isPoisonableType,
  packRgba,
} from './types';
import { WorldGrid } from './WorldGrid';

const MAX_BOUNCES_PER_TICK = 3;

export interface StepEvents {
  hits: number;
  breaks: number;
  smashHits: number;
}

export class BallSim {
  // Structure-of-Arrays ball pool (zero per-frame GC)
  readonly bx = new Float32Array(MAX_BALLS);
  readonly by = new Float32Array(MAX_BALLS);
  readonly bvx = new Float32Array(MAX_BALLS);
  readonly bvy = new Float32Array(MAX_BALLS);
  readonly bRadius = new Float32Array(MAX_BALLS);
  readonly bType = new Uint8Array(MAX_BALLS);
  readonly bDamage = new Uint16Array(MAX_BALLS);
  readonly bBounces = new Int32Array(MAX_BALLS);
  readonly bColor = new Uint32Array(MAX_BALLS);
  activeBalls = 0;

  // Packed GPU instancing buffer for balls: [x, y, radius, packedRGBA]
  readonly ballInstanceBuffer = new ArrayBuffer(MAX_BALLS * 16);
  readonly ballInstanceFloats = new Float32Array(this.ballInstanceBuffer);
  readonly ballInstanceU32 = new Uint32Array(this.ballInstanceBuffer);

  // Fixed-size particle ring buffer
  readonly px = new Float32Array(MAX_PARTICLES);
  readonly py = new Float32Array(MAX_PARTICLES);
  readonly pvx = new Float32Array(MAX_PARTICLES);
  readonly pvy = new Float32Array(MAX_PARTICLES);
  readonly pLife = new Float32Array(MAX_PARTICLES);
  readonly pMaxLife = new Float32Array(MAX_PARTICLES);
  readonly pColor = new Uint32Array(MAX_PARTICLES);
  particleWriteCursor = 0;
  activeParticles = 0;

  // Packed GPU instancing buffer for particles: [x, y, size, packedRGBA]
  readonly particleInstanceBuffer = new ArrayBuffer(MAX_PARTICLES * 16);
  readonly particleInstanceFloats = new Float32Array(this.particleInstanceBuffer);
  readonly particleInstanceU32 = new Uint32Array(this.particleInstanceBuffer);

  // Deduplicated ring queue for active poisoned pixels (fixed per-frame tick budget)
  readonly poisonQueue = new Int32Array(MAX_POISON_ACTIVE);
  poisonHead = 0;
  poisonTail = 0;
  poisonCount = 0;

  private rngState = 0x9e3779b9;
  private normX = 0;
  private normY = 0;
  private readonly events: StepEvents = { hits: 0, breaks: 0, smashHits: 0 };

  private fastRand(): number {
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return ((x >>> 0) & 0x00ffffff) / 0x01000000;
  }

  clear(): void {
    this.activeBalls = 0;
    this.activeParticles = 0;
    this.particleWriteCursor = 0;
    this.pLife.fill(0);
    this.poisonHead = 0;
    this.poisonTail = 0;
    this.poisonCount = 0;
  }

  spawnBall(x: number, y: number, angleRad: number, type: BallType, bounceOverride?: number): boolean {
    if (this.activeBalls >= MAX_BALLS) return false;
    const meta = BALL_TYPES[type];
    let ang = angleRad;
    if (type === BallType.DIRECTIONAL) {
      // Snap strictly to nearest cardinal axis (0, PI/2, PI, -PI/2)
      ang = Math.round(ang / (Math.PI * 0.5)) * (Math.PI * 0.5);
    }

    const i = this.activeBalls++;
    this.bx[i] = x;
    this.by[i] = y;
    this.bvx[i] = Math.cos(ang) * meta.speed;
    this.bvy[i] = Math.sin(ang) * meta.speed;
    this.bRadius[i] = meta.radius;
    this.bType[i] = type;
    this.bDamage[i] = meta.damage;
    this.bBounces[i] = bounceOverride ?? meta.bounces;
    this.bColor[i] = packRgba(meta.rgba[0], meta.rgba[1], meta.rgba[2], meta.rgba[3]);
    return true;
  }

  /**
   * Pick up / recall active balls within radius (or all if radius <= 0).
   * Returns count recalled.
   */
  recallBalls(wx: number, wy: number, radius: number): number {
    if (radius <= 0) {
      const n = this.activeBalls;
      this.activeBalls = 0;
      return n;
    }
    const r2 = radius * radius;
    let recalled = 0;
    let i = 0;
    while (i < this.activeBalls) {
      const dx = this.bx[i] - wx;
      const dy = this.by[i] - wy;
      if (dx * dx + dy * dy <= r2) {
        this.removeBall(i);
        recalled++;
      } else {
        i++;
      }
    }
    return recalled;
  }

  private removeBall(i: number): void {
    const last = --this.activeBalls;
    if (i !== last) {
      this.bx[i] = this.bx[last];
      this.by[i] = this.by[last];
      this.bvx[i] = this.bvx[last];
      this.bvy[i] = this.bvy[last];
      this.bRadius[i] = this.bRadius[last];
      this.bType[i] = this.bType[last];
      this.bDamage[i] = this.bDamage[last];
      this.bBounces[i] = this.bBounces[last];
      this.bColor[i] = this.bColor[last];
    }
  }

  private spawnParticle(x: number, y: number, colorPacked: number, zoom: number): void {
    // Zoom-scaled particle suppression (Hole L): avoid TV static when zoomed far out
    if (zoom < 1.2) {
      const keepChance = Math.max(0.06, zoom * 0.75);
      if (this.fastRand() > keepChance) return;
    }

    const idx = this.particleWriteCursor;
    this.particleWriteCursor = (idx + 1) & (MAX_PARTICLES - 1);
    const ang = this.fastRand() * Math.PI * 2;
    const spd = 28 + this.fastRand() * 90;
    this.px[idx] = x;
    this.py[idx] = y;
    this.pvx[idx] = Math.cos(ang) * spd;
    this.pvy[idx] = Math.sin(ang) * spd;
    const life = 0.22 + this.fastRand() * 0.26;
    this.pLife[idx] = life;
    this.pMaxLife[idx] = life;
    this.pColor[idx] = colorPacked;
  }

  enqueuePoison(grid: WorldGrid, x: number, y: number, gen: number = POISON_DEFAULT_GEN): boolean {
    if (x < 0 || x >= WORLD_SIZE || y < 0 || y >= WORLD_SIZE) return false;
    const idx = y * WORLD_SIZE + x;
    if ((grid.pixelFlags[idx] & FLAG_POISONED) !== 0) {
      // Refresh generation if stronger without adding a duplicate queue entry
      grid.setPoisonFlag(idx, x, y, gen);
      return false;
    }
    if (this.poisonCount >= MAX_POISON_ACTIVE) return false;
    // Strict deduplication via FLAG_POISONED at enqueue time (Hole F)
    if (!grid.setPoisonFlag(idx, x, y, gen)) return false;
    this.poisonQueue[this.poisonTail] = idx;
    this.poisonTail = (this.poisonTail + 1) & (MAX_POISON_ACTIVE - 1);
    this.poisonCount++;
    return true;
  }

  /**
   * Reconstructs poisonQueue from grid.pixelFlags after loading a saved snapshot
   * so active poisoned pixels resume ticking instead of freezing with FLAG_POISONED set.
   */
  rebuildPoisonFromGrid(grid: WorldGrid): number {
    this.poisonHead = 0;
    this.poisonTail = 0;
    this.poisonCount = 0;
    const pt = grid.pixelType;
    const pf = grid.pixelFlags;
    for (let idx = 0; idx < WORLD_PIXELS; idx++) {
      const flags = pf[idx];
      if ((flags & FLAG_POISONED) === 0) continue;
      const x = idx % WORLD_SIZE;
      const y = (idx / WORLD_SIZE) | 0;
      if (!isPoisonableType(pt[idx]) || this.poisonCount >= MAX_POISON_ACTIVE) {
        grid.clearPoisonFlag(idx, x, y);
        continue;
      }
      if ((flags >>> POISON_GEN_SHIFT) === 0) {
        pf[idx] = (flags & 0x0f) | (POISON_DEFAULT_GEN << POISON_GEN_SHIFT);
      }
      this.poisonQueue[this.poisonTail] = idx;
      this.poisonTail = (this.poisonTail + 1) & (MAX_POISON_ACTIVE - 1);
      this.poisonCount++;
    }
    return this.poisonCount;
  }

  private applySmashAoE(grid: WorldGrid, cx: number, cy: number, damage: number, zoom: number): number {
    const r = 4;
    const r2 = r * r;
    let broken = 0;
    for (let dy = -r; dy <= r; dy++) {
      const gy = cy + dy;
      if (gy < 0 || gy >= WORLD_SIZE) continue;
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r2) continue;
        const gx = cx + dx;
        if (gx < 0 || gx >= WORLD_SIZE) continue;
        const t = grid.pixelType[gy * WORLD_SIZE + gx];
        if (canDamageType(t, DamageRule.NORMAL) && grid.damagePixel(gx, gy, damage, DamageRule.NORMAL)) {
          broken++;
          if ((broken & 3) === 0) {
            const rgb = PIXEL_PALETTE_RGB[t];
            this.spawnParticle(gx + 0.5, gy + 0.5, packRgba(rgb[0], rgb[1], rgb[2], 235), zoom);
          }
        }
      }
    }
    return broken;
  }

  /**
   * Estimate surface normal from 3x3 occupancy grid around hit pixel (hx, hy) into this.normX/normY
   * (zero heap allocations), ALWAYS falling back to exact DDA axis-entry normal when gradient is near zero.
   */
  private computeNormal(
    grid: WorldGrid,
    hx: number,
    hy: number,
    fallbackNx: number,
    fallbackNy: number,
  ): void {
    let gx = 0;
    let gy = 0;
    const pt = grid.pixelType;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = hy + dy;
      if (ny < 0 || ny >= WORLD_SIZE) continue;
      const row = ny * WORLD_SIZE;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = hx + dx;
        if (nx < 0 || nx >= WORLD_SIZE) continue;
        // Occupied cells push normal away from solid mass
        if (pt[row + nx] !== PixelType.EMPTY) {
          gx -= dx;
          gy -= dy;
        }
      }
    }
    const len2 = gx * gx + gy * gy;
    if (len2 < 0.01) {
      this.normX = fallbackNx;
      this.normY = fallbackNy;
      return;
    }
    const invLen = 1 / Math.sqrt(len2);
    // Blend 70% local 3x3 normal + 30% exact DDA entry normal to prevent grazing tunneling
    const nx = gx * invLen * 0.7 + fallbackNx * 0.3;
    const ny = gy * invLen * 0.7 + fallbackNy * 0.3;
    const blen = Math.hypot(nx, ny);
    if (blen < 1e-4) {
      this.normX = fallbackNx;
      this.normY = fallbackNy;
      return;
    }
    this.normX = nx / blen;
    this.normY = ny / blen;
  }

  private stepPoison(grid: WorldGrid, zoom: number): number {
    if (this.poisonCount === 0) return 0;
    // Budgeted round-robin tick so even 100k active poison cells never stall 60 FPS
    const budget = Math.min(this.poisonCount, 6000);
    let broken = 0;
    const pt = grid.pixelType;
    const pf = grid.pixelFlags;

    for (let k = 0; k < budget; k++) {
      const idx = this.poisonQueue[this.poisonHead];
      this.poisonHead = (this.poisonHead + 1) & (MAX_POISON_ACTIVE - 1);
      this.poisonCount--;

      const t = pt[idx];
      const curFlags = pf[idx];
      if (!isPoisonableType(t) || (curFlags & FLAG_POISONED) === 0) continue;

      const x = idx % WORLD_SIZE;
      const y = (idx / WORLD_SIZE) | 0;
      const gen = Math.max(1, curFlags >>> POISON_GEN_SHIFT);

      // Probabilistic tick so poison visually pulses/erodes organically
      if (this.fastRand() < 0.22) {
        const broke = grid.damagePixel(x, y, 1, DamageRule.NORMAL);
        if (broke) {
          broken++;
          if ((broken & 7) === 0) {
            this.spawnParticle(x + 0.5, y + 0.5, packRgba(74, 222, 128, 210), zoom);
          }
          // Bounded generation decay prevents infinite percolation across all 10M pixels
          if (gen > 1) {
            const nextGen = gen - 1;
            if (this.fastRand() < 0.55) this.enqueuePoison(grid, x + 1, y, nextGen);
            if (this.fastRand() < 0.55) this.enqueuePoison(grid, x - 1, y, nextGen);
            if (this.fastRand() < 0.55) this.enqueuePoison(grid, x, y + 1, nextGen);
            if (this.fastRand() < 0.55) this.enqueuePoison(grid, x, y - 1, nextGen);
          }
          continue;
        }

        // High-HP pixel survived a poison tick: consume 1 generation so early poison wears off
        if (gen <= 1) {
          grid.clearPoisonFlag(idx, x, y);
          continue;
        }
        pf[idx] = (pf[idx] & 0x0f) | ((gen - 1) << POISON_GEN_SHIFT);
      }

      // Still alive and poisoned: re-enqueue at tail
      if (this.poisonCount < MAX_POISON_ACTIVE) {
        this.poisonQueue[this.poisonTail] = idx;
        this.poisonTail = (this.poisonTail + 1) & (MAX_POISON_ACTIVE - 1);
        this.poisonCount++;
      } else {
        grid.clearPoisonFlag(idx, x, y);
      }
    }

    return broken;
  }

  /**
   * Fixed 60Hz simulation step.
   */
  step(grid: WorldGrid, zoom: number): StepEvents {
    let hits = 0;
    let breaks = 0;
    let smashHits = 0;

    const pt = grid.pixelType;
    const dt = FIXED_DT;

    // 1. Step all active balls via compact integer DDA ray-march
    let i = 0;
    while (i < this.activeBalls) {
      let x = this.bx[i];
      let y = this.by[i];
      let vx = this.bvx[i];
      let vy = this.bvy[i];
      const type = this.bType[i];
      const dmg = this.bDamage[i];

      const dx = vx * dt;
      const dy = vy * dt;
      const dist = Math.hypot(dx, dy);
      const steps = Math.max(1, Math.ceil(dist * 1.15));
      let sx = dx / steps;
      let sy = dy / steps;

      let alive = true;
      let bouncesThisTick = 0;
      for (let s = 0; s < steps; s++) {
        const prevIx = x | 0;
        const prevIy = y | 0;
        const nx = x + sx;
        const ny = y + sy;
        const ix = nx | 0;
        const iy = ny | 0;

        if (ix < 0 || ix >= WORLD_SIZE || iy < 0 || iy >= WORLD_SIZE) {
          alive = false;
          break;
        }

        const hitType = pt[iy * WORLD_SIZE + ix];
        if (hitType !== PixelType.EMPTY) {
          hits++;
          // Determine exact axis-entry fallback normal
          let fNx = 0;
          let fNy = 0;
          if (ix !== prevIx && iy !== prevIy) {
            // Diagonal entry: test which cardinal neighbor is open
            const horizBlocked = pt[prevIy * WORLD_SIZE + ix] !== PixelType.EMPTY;
            const vertBlocked = pt[iy * WORLD_SIZE + prevIx] !== PixelType.EMPTY;
            if (horizBlocked && !vertBlocked) {
              fNx = prevIx < ix ? -1 : 1;
            } else if (!horizBlocked && vertBlocked) {
              fNy = prevIy < iy ? -1 : 1;
            } else {
              fNx = prevIx < ix ? -0.7071 : 0.7071;
              fNy = prevIy < iy ? -0.7071 : 0.7071;
            }
          } else if (ix !== prevIx) {
            fNx = prevIx < ix ? -1 : 1;
          } else if (iy !== prevIy) {
            fNy = prevIy < iy ? -1 : 1;
          } else {
            // Spawned/pushed inside solid cell: reverse velocity
            const vLen = Math.hypot(vx, vy) || 1;
            fNx = -vx / vLen;
            fNy = -vy / vLen;
          }

          // Apply impact damage / ability (Silver & Golden resist normal balls)
          if (canDamageType(hitType, DamageRule.NORMAL)) {
            if (type === BallType.SMASH) {
              smashHits++;
              breaks += this.applySmashAoE(grid, ix, iy, dmg, zoom);
            } else {
              if (grid.damagePixel(ix, iy, dmg, DamageRule.NORMAL)) {
                breaks++;
                const rgb = PIXEL_PALETTE_RGB[hitType];
                this.spawnParticle(ix + 0.5, iy + 0.5, packRgba(rgb[0], rgb[1], rgb[2], 230), zoom);
              }
              if (type === BallType.POISON) {
                const splashGen = Math.max(1, POISON_DEFAULT_GEN - 1);
                this.enqueuePoison(grid, ix, iy, POISON_DEFAULT_GEN);
                this.enqueuePoison(grid, ix + 1, iy, splashGen);
                this.enqueuePoison(grid, ix - 1, iy, splashGen);
                this.enqueuePoison(grid, ix, iy + 1, splashGen);
                this.enqueuePoison(grid, ix, iy - 1, splashGen);
              }
            }
          }

          // Reflect velocity
          if (type === BallType.DIRECTIONAL) {
            // Pure cardinal bounce
            if (Math.abs(vx) > Math.abs(vy)) {
              vx = -vx;
              vy = 0;
            } else {
              vy = -vy;
              vx = 0;
            }
          } else {
            this.computeNormal(grid, ix, iy, fNx, fNy);
            const dot = vx * this.normX + vy * this.normY;
            if (dot < -0.02) {
              vx -= 2 * dot * this.normX;
              vy -= 2 * dot * this.normY;
            } else {
              const fDot = vx * fNx + vy * fNy;
              if (fDot < 0) {
                vx -= 2 * fDot * fNx;
                vy -= 2 * fDot * fNy;
              } else {
                vx = -vx;
                vy = -vy;
              }
            }
            // Subtle angular micro-jitter (1 deg) to prevent infinite trapped ping-pong
            const jitter = (this.fastRand() - 0.5) * 0.035;
            const c = Math.cos(jitter);
            const sn = Math.sin(jitter);
            const rvx = vx * c - vy * sn;
            const rvy = vx * sn + vy * c;
            vx = rvx;
            vy = rvy;
          }

          // Decrement finite bounce lifetime (Option A)
          const left = this.bBounces[i] - 1;
          if (left <= 0) {
            alive = false;
            break;
          }
          this.bBounces[i] = left;

          // Continue remaining sub-steps along reflected direction up to MAX_BOUNCES_PER_TICK
          // so fast upgraded balls maintain speed inside narrow shafts
          bouncesThisTick++;
          if (bouncesThisTick >= MAX_BOUNCES_PER_TICK) {
            break;
          }
          sx = (vx * dt) / steps;
          sy = (vy * dt) / steps;
        } else {
          x = nx;
          y = ny;
        }
      }

      if (!alive || Number.isNaN(x) || Number.isNaN(y)) {
        this.removeBall(i);
      } else {
        this.bx[i] = x;
        this.by[i] = y;
        this.bvx[i] = vx;
        this.bvy[i] = vy;
        i++;
      }
    }

    // 2. Step budgeted poison frontier
    breaks += this.stepPoison(grid, zoom);

    // 3. Step particles & pack active particles into GPU buffer
    let pOut = 0;
    const pSize = zoom < 0.7 ? 1.1 : 1.5;
    for (let k = 0; k < MAX_PARTICLES; k++) {
      const life = this.pLife[k];
      if (life <= 0) continue;
      const nextLife = life - dt;
      this.pLife[k] = nextLife;
      if (nextLife <= 0) continue;
      const nx = this.px[k] + this.pvx[k] * dt;
      const ny = this.py[k] + this.pvy[k] * dt;
      this.px[k] = nx;
      this.py[k] = ny;
      this.pvx[k] *= 0.94;
      this.pvy[k] *= 0.94;

      const alphaRatio = Math.max(0, Math.min(1, nextLife / this.pMaxLife[k]));
      const baseCol = this.pColor[k];
      const a = Math.round(((baseCol >>> 24) & 0xff) * alphaRatio * (zoom < 0.5 ? 0.55 : 0.9));
      const f = pOut << 2;
      this.particleInstanceFloats[f] = nx;
      this.particleInstanceFloats[f + 1] = ny;
      this.particleInstanceFloats[f + 2] = pSize;
      this.particleInstanceU32[f + 3] = (baseCol & 0x00ffffff) | (a << 24);
      pOut++;
    }
    this.activeParticles = pOut;

    // 4. Pack active balls into GPU instance buffer
    const nBalls = this.activeBalls;
    for (let k = 0; k < nBalls; k++) {
      const f = k << 2;
      this.ballInstanceFloats[f] = this.bx[k];
      this.ballInstanceFloats[f + 1] = this.by[k];
      this.ballInstanceFloats[f + 2] = this.bRadius[k];
      this.ballInstanceU32[f + 3] = this.bColor[k];
    }

    this.events.hits = hits;
    this.events.breaks = breaks;
    this.events.smashHits = smashHits;
    return this.events;
  }
}
