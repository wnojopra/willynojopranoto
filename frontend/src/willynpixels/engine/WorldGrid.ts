import {
  CHUNKS_PER_SIDE,
  DamageRule,
  FLAG_DAMAGED,
  FLAG_EXPOSED,
  FLAG_POISONED,
  INITIAL_MINEABLE_PIXELS,
  MAX_GLINTS,
  NUM_CHUNKS,
  OVERVIEW_CELLS,
  OVERVIEW_SHIFT,
  OVERVIEW_SIZE,
  PIXEL_BASE_HP,
  PIXEL_PALETTE_RGB,
  PLAY_MAX,
  PLAY_MIN,
  PLAY_SPAN,
  POISON_DEFAULT_GEN,
  POISON_GEN_MASK,
  POISON_GEN_SHIFT,
  POISON_MAX_GEN,
  PixelType,
  SPAWN_CAVERN_PIXELS,
  WORLD_PIXELS,
  WORLD_SIZE,
  canDamageType,
  isMineableType,
  isPoisonableType,
  packRgba,
} from './types';

const CARDINAL_DX = [1, -1, 0, 0] as const;
const CARDINAL_DY = [0, 0, 1, -1] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2i(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2i(ix, iy, seed);
  const b = hash2i(ix + 1, iy, seed);
  const c = hash2i(ix, iy + 1, seed);
  const d = hash2i(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm2D(x: number, y: number, seed: number): number {
  let val = 0;
  let amp = 0.5;
  let freq = 1;
  for (let o = 0; o < 3; o++) {
    val += amp * valueNoise2D(x * freq, y * freq, seed + o * 101);
    freq *= 2.03;
    amp *= 0.5;
  }
  return val;
}

function isSpecialType(t: number): boolean {
  return t === PixelType.PURPLE_UPGRADE || t === PixelType.SILVER || t === PixelType.GOLDEN;
}

export class WorldGrid {
  readonly width = WORLD_SIZE;
  readonly height = WORLD_SIZE;
  readonly seed: number;

  // Authoritative CPU arrays (~41 MB)
  readonly pixelType = new Uint8Array(WORLD_PIXELS);
  readonly pixelHp = new Uint16Array(WORLD_PIXELS);
  readonly pixelFlags = new Uint8Array(WORLD_PIXELS);

  // Interleaved RG8 mirror uploaded directly via UNPACK_ROW_LENGTH (~20.5 MB)
  // Byte 0 (R): PixelType
  // Byte 1 (G): low 4 bits = flags (bit0 poisoned, bit1 exposed, bit2 damaged), high 4 bits = damage ratio 0..15
  readonly gpuMirror = new Uint8Array(WORLD_PIXELS * 2);

  // 64x64 dirty chunk bounding-box tracking (2,500 chunks)
  readonly dirtyFlags = new Uint8Array(NUM_CHUNKS);
  readonly dirtyList = new Uint16Array(NUM_CHUNKS);
  readonly dirtyMinX = new Uint8Array(NUM_CHUNKS);
  readonly dirtyMinY = new Uint8Array(NUM_CHUNKS);
  readonly dirtyMaxX = new Uint8Array(NUM_CHUNKS);
  readonly dirtyMaxY = new Uint8Array(NUM_CHUNKS);
  dirtyCount = 0;
  dirtyReadCursor = 0;
  fullUploadNeeded = true;

  // O(1) incremental 400x400 (1/8 scale) coarse overview
  readonly blockSumR = new Uint16Array(OVERVIEW_CELLS);
  readonly blockSumG = new Uint16Array(OVERVIEW_CELLS);
  readonly blockSumB = new Uint16Array(OVERVIEW_CELLS);
  readonly blockSolidCount = new Uint8Array(OVERVIEW_CELLS);
  readonly overviewRgba = new Uint8Array(OVERVIEW_CELLS * 4);
  overviewDirty = true;
  overviewMinY = 0;
  overviewMaxY = OVERVIEW_SIZE - 1;

  // Exposed special-pixel glints (for readability at full 0.2x zoom-out)
  readonly glintBuffer = new ArrayBuffer(MAX_GLINTS * 16);
  readonly glintFloats = new Float32Array(this.glintBuffer);
  readonly glintU32 = new Uint32Array(this.glintBuffer);
  readonly glintPixelIdx = new Int32Array(MAX_GLINTS);
  private readonly glintIndexMap = new Map<number, number>();
  glintCount = 0;

  // Counters
  totalMineableInitial = INITIAL_MINEABLE_PIXELS;
  pixelsRemaining = INITIAL_MINEABLE_PIXELS;
  pixelsMined = 0;
  purpleMined = 0;
  silverMined = 0;
  goldenMined = 0;
  goldenX = 0;
  goldenY = 0;

  constructor(seed = 20261216) {
    this.seed = seed;
    this.generate(seed);
  }

  private packGByte(type: number, hp: number, flags: number): number {
    let damageTier = 0;
    const baseHp = PIXEL_BASE_HP[type];
    if (baseHp > 1 && hp < baseHp) {
      damageTier = Math.min(15, Math.floor(((baseHp - hp) * 15) / baseHp));
    }
    return ((damageTier & 0x0f) << 4) | (flags & 0x0f);
  }

  private writeMirrorAndOverview(idx: number, x: number, y: number, oldType: number, newType: number, hp: number, flags: number): void {
    const m = idx << 1;
    this.gpuMirror[m] = newType;
    this.gpuMirror[m + 1] = this.packGByte(newType, hp, flags);

    if (oldType !== newType) {
      const bx = x >> OVERVIEW_SHIFT;
      const by = y >> OVERVIEW_SHIFT;
      const bIdx = by * OVERVIEW_SIZE + bx;
      const oldRgb = PIXEL_PALETTE_RGB[oldType];
      const newRgb = PIXEL_PALETTE_RGB[newType];

      this.blockSumR[bIdx] = this.blockSumR[bIdx] - oldRgb[0] + newRgb[0];
      this.blockSumG[bIdx] = this.blockSumG[bIdx] - oldRgb[1] + newRgb[1];
      this.blockSumB[bIdx] = this.blockSumB[bIdx] - oldRgb[2] + newRgb[2];

      if (oldType !== PixelType.EMPTY && newType === PixelType.EMPTY) {
        if (this.blockSolidCount[bIdx] > 0) this.blockSolidCount[bIdx]--;
      } else if (oldType === PixelType.EMPTY && newType !== PixelType.EMPTY) {
        if (this.blockSolidCount[bIdx] < 64) this.blockSolidCount[bIdx]++;
      }

      const o = bIdx << 2;
      this.overviewRgba[o] = this.blockSumR[bIdx] >> 6;
      this.overviewRgba[o + 1] = this.blockSumG[bIdx] >> 6;
      this.overviewRgba[o + 2] = this.blockSumB[bIdx] >> 6;
      this.overviewRgba[o + 3] = 255;

      if (!this.overviewDirty) {
        this.overviewDirty = true;
        this.overviewMinY = by;
        this.overviewMaxY = by;
      } else {
        if (by < this.overviewMinY) this.overviewMinY = by;
        if (by > this.overviewMaxY) this.overviewMaxY = by;
      }
    }

    this.markDirtyPixel(x, y);
  }

  markDirtyPixel(x: number, y: number): void {
    const cx = x >> 6;
    const cy = y >> 6;
    const cIdx = cy * CHUNKS_PER_SIDE + cx;
    const lx = x & 63;
    const ly = y & 63;

    if (this.dirtyFlags[cIdx] === 0) {
      this.dirtyFlags[cIdx] = 1;
      this.dirtyList[this.dirtyCount++] = cIdx;
      this.dirtyMinX[cIdx] = lx;
      this.dirtyMaxX[cIdx] = lx;
      this.dirtyMinY[cIdx] = ly;
      this.dirtyMaxY[cIdx] = ly;
    } else {
      if (lx < this.dirtyMinX[cIdx]) this.dirtyMinX[cIdx] = lx;
      if (lx > this.dirtyMaxX[cIdx]) this.dirtyMaxX[cIdx] = lx;
      if (ly < this.dirtyMinY[cIdx]) this.dirtyMinY[cIdx] = ly;
      if (ly > this.dirtyMaxY[cIdx]) this.dirtyMaxY[cIdx] = ly;
    }
  }

  private addGlint(idx: number, x: number, y: number, type: number): void {
    if (this.glintIndexMap.has(idx) || this.glintCount >= MAX_GLINTS) return;
    const slot = this.glintCount++;
    this.glintIndexMap.set(idx, slot);
    this.glintPixelIdx[slot] = idx;
    const f = slot << 2;
    this.glintFloats[f] = x + 0.5;
    this.glintFloats[f + 1] = y + 0.5;
    this.glintFloats[f + 2] = type === PixelType.GOLDEN ? 2.6 : type === PixelType.SILVER ? 2.1 : 1.5;
    const rgb = PIXEL_PALETTE_RGB[type];
    this.glintU32[f + 3] = packRgba(rgb[0], rgb[1], rgb[2], 255);
  }

  private removeGlint(idx: number): void {
    const slot = this.glintIndexMap.get(idx);
    if (slot === undefined) return;
    this.glintIndexMap.delete(idx);
    const last = --this.glintCount;
    if (slot !== last) {
      const movedIdx = this.glintPixelIdx[last];
      this.glintPixelIdx[slot] = movedIdx;
      this.glintIndexMap.set(movedIdx, slot);
      const dst = slot << 2;
      const src = last << 2;
      this.glintFloats[dst] = this.glintFloats[src];
      this.glintFloats[dst + 1] = this.glintFloats[src + 1];
      this.glintFloats[dst + 2] = this.glintFloats[src + 2];
      this.glintU32[dst + 3] = this.glintU32[src + 3];
    }
  }

  private checkExposeNeighbors(x: number, y: number): void {
    // When (x, y) becomes empty, mark orthogonal special pixels as exposed so glints light up
    for (let i = 0; i < 4; i++) {
      const nx = x + CARDINAL_DX[i];
      const ny = y + CARDINAL_DY[i];
      if (nx < 0 || nx >= WORLD_SIZE || ny < 0 || ny >= WORLD_SIZE) continue;
      const nIdx = ny * WORLD_SIZE + nx;
      const nt = this.pixelType[nIdx];
      if (isSpecialType(nt) && (this.pixelFlags[nIdx] & FLAG_EXPOSED) === 0) {
        this.pixelFlags[nIdx] |= FLAG_EXPOSED;
        this.gpuMirror[(nIdx << 1) + 1] = this.packGByte(nt, this.pixelHp[nIdx], this.pixelFlags[nIdx]);
        this.addGlint(nIdx, nx, ny, nt);
        this.markDirtyPixel(nx, ny);
      }
    }
  }

  /**
   * Apply damage to a single pixel. Returns true if the pixel broke.
   * Silver & Golden pixels resist normal balls/poison until targeted by their matching Seeker rule.
   */
  damagePixel(x: number, y: number, amount: number, rule: DamageRule = DamageRule.NORMAL): boolean {
    if (x < 0 || x >= WORLD_SIZE || y < 0 || y >= WORLD_SIZE) return false;
    const idx = y * WORLD_SIZE + x;
    const t = this.pixelType[idx];
    if (!canDamageType(t, rule)) return false;

    const hp = this.pixelHp[idx];
    if (hp > amount) {
      const nextHp = hp - amount;
      this.pixelHp[idx] = nextHp;
      this.pixelFlags[idx] |= FLAG_DAMAGED;
      this.gpuMirror[(idx << 1) + 1] = this.packGByte(t, nextHp, this.pixelFlags[idx]);
      this.markDirtyPixel(x, y);
      return false;
    }

    // Pixel breaks!
    this.pixelType[idx] = PixelType.EMPTY;
    this.pixelHp[idx] = 0;
    this.pixelFlags[idx] = 0;
    this.pixelsMined++;
    if (this.pixelsRemaining > 0) this.pixelsRemaining--;
    if (t === PixelType.PURPLE_UPGRADE) this.purpleMined++;
    else if (t === PixelType.SILVER) this.silverMined++;
    else if (t === PixelType.GOLDEN) this.goldenMined++;

    if (isSpecialType(t)) {
      this.removeGlint(idx);
    }

    this.writeMirrorAndOverview(idx, x, y, t, PixelType.EMPTY, 0, 0);
    this.checkExposeNeighbors(x, y);
    return true;
  }

  setPoisonFlag(idx: number, x: number, y: number, gen: number = POISON_DEFAULT_GEN): boolean {
    const t = this.pixelType[idx];
    if (!isPoisonableType(t)) return false;
    const clampedGen = Math.max(1, Math.min(POISON_MAX_GEN, gen | 0));
    const curFlags = this.pixelFlags[idx];
    if ((curFlags & FLAG_POISONED) !== 0) {
      const curGen = curFlags >>> POISON_GEN_SHIFT;
      if (clampedGen > curGen) {
        this.pixelFlags[idx] = (curFlags & 0x0f) | (clampedGen << POISON_GEN_SHIFT);
      }
      return false;
    }
    const nextFlags = (curFlags & 0x0f) | FLAG_POISONED | (clampedGen << POISON_GEN_SHIFT);
    this.pixelFlags[idx] = nextFlags;
    this.gpuMirror[(idx << 1) + 1] = this.packGByte(t, this.pixelHp[idx], nextFlags);
    this.markDirtyPixel(x, y);
    return true;
  }

  clearPoisonFlag(idx: number, x: number, y: number): void {
    const curFlags = this.pixelFlags[idx];
    if ((curFlags & (FLAG_POISONED | POISON_GEN_MASK)) === 0) return;
    const nextFlags = curFlags & ~(FLAG_POISONED | POISON_GEN_MASK);
    this.pixelFlags[idx] = nextFlags;
    const t = this.pixelType[idx];
    this.gpuMirror[(idx << 1) + 1] = this.packGByte(t, this.pixelHp[idx], nextFlags);
    this.markDirtyPixel(x, y);
  }

  /**
   * Rebuilds gpuMirror, coarse overview, glints, and counters from authoritative arrays.
   * Used after generation or loading a saved state.
   */
  rebuildDerivedState(): void {
    this.blockSumR.fill(0);
    this.blockSumG.fill(0);
    this.blockSumB.fill(0);
    this.blockSolidCount.fill(0);
    this.glintIndexMap.clear();
    this.glintCount = 0;
    this.dirtyFlags.fill(0);
    this.dirtyCount = 0;
    this.dirtyReadCursor = 0;

    let remaining = 0;
    for (let y = 0; y < WORLD_SIZE; y++) {
      const rowOff = y * WORLD_SIZE;
      const byOff = (y >> OVERVIEW_SHIFT) * OVERVIEW_SIZE;
      for (let x = 0; x < WORLD_SIZE; x++) {
        const idx = rowOff + x;
        const t = this.pixelType[idx];
        const hp = this.pixelHp[idx];
        const flags = this.pixelFlags[idx];
        const m = idx << 1;
        this.gpuMirror[m] = t;
        this.gpuMirror[m + 1] = this.packGByte(t, hp, flags);

        const bIdx = byOff + (x >> OVERVIEW_SHIFT);
        const rgb = PIXEL_PALETTE_RGB[t];
        this.blockSumR[bIdx] += rgb[0];
        this.blockSumG[bIdx] += rgb[1];
        this.blockSumB[bIdx] += rgb[2];
        if (t !== PixelType.EMPTY) {
          this.blockSolidCount[bIdx]++;
        }
        if (isMineableType(t)) {
          remaining++;
          if (isSpecialType(t) && (flags & FLAG_EXPOSED) !== 0) {
            this.addGlint(idx, x, y, t);
          }
        }
      }
    }

    for (let i = 0; i < OVERVIEW_CELLS; i++) {
      const o = i << 2;
      this.overviewRgba[o] = this.blockSumR[i] >> 6;
      this.overviewRgba[o + 1] = this.blockSumG[i] >> 6;
      this.overviewRgba[o + 2] = this.blockSumB[i] >> 6;
      this.overviewRgba[o + 3] = 255;
    }

    this.pixelsRemaining = remaining;
    this.pixelsMined = Math.max(0, this.totalMineableInitial - remaining);
    this.fullUploadNeeded = true;
    this.overviewDirty = true;
    this.overviewMinY = 0;
    this.overviewMaxY = OVERVIEW_SIZE - 1;
  }

  /**
   * Deterministically generate the 3200x3200 world with exact 10,000,000 mineable pixels.
   */
  generate(seed = this.seed): void {
    const rng = mulberry32(seed);
    this.pixelType.fill(PixelType.BORDER);
    this.pixelHp.fill(0);
    this.pixelFlags.fill(0);
    this.purpleMined = 0;
    this.silverMined = 0;
    this.goldenMined = 0;

    const cx = WORLD_SIZE * 0.5;
    const cy = WORLD_SIZE * 0.5;
    const maxR = (PLAY_SPAN * 0.5) * 1.41421356;

    // 1. Fill playable 3164 x 3164 square with radial strata + multi-octave noise
    for (let y = PLAY_MIN; y < PLAY_MAX; y++) {
      const dy = y - cy;
      const rowOff = y * WORLD_SIZE;
      const ny = y * 0.0085;
      for (let x = PLAY_MIN; x < PLAY_MAX; x++) {
        const dx = x - cx;
        const dist = Math.hypot(dx, dy);
        const normDist = dist / maxR;
        const n = fbm2D(x * 0.0085, ny, seed);
        const bandFloat = (normDist * 7.8 + (n - 0.5) * 1.35);
        const band = Math.max(0, Math.min(7, Math.floor(bandFloat)));
        const t = PixelType.STRATUM_0 + band;
        const idx = rowOff + x;
        this.pixelType[idx] = t;
        this.pixelHp[idx] = PIXEL_BASE_HP[t];
      }
    }

    // 2. Embed Purple Upgrade Pixel clusters distributed across radial bands
    const clusterCount = 420;
    for (let i = 0; i < clusterCount; i++) {
      const angle = rng() * Math.PI * 2;
      // Bias slightly so a few purple clusters sit close to spawn for early discovery
      const rNorm = i < 16 ? 0.05 + rng() * 0.07 : 0.08 + Math.sqrt(rng()) * 0.88;
      const r = rNorm * (PLAY_SPAN * 0.48);
      const px = Math.floor(cx + Math.cos(angle) * r);
      const py = Math.floor(cy + Math.sin(angle) * r);
      const rad = i < 16 ? 2 : 2 + Math.floor(rng() * 2);
      for (let oy = -rad; oy <= rad; oy++) {
        for (let ox = -rad; ox <= rad; ox++) {
          if (ox * ox + oy * oy > rad * rad + 1) continue;
          const gx = px + ox;
          const gy = py + oy;
          if (gx >= PLAY_MIN && gx < PLAY_MAX && gy >= PLAY_MIN && gy < PLAY_MAX) {
            const idx = gy * WORLD_SIZE + gx;
            this.pixelType[idx] = PixelType.PURPLE_UPGRADE;
            this.pixelHp[idx] = PIXEL_BASE_HP[PixelType.PURPLE_UPGRADE];
          }
        }
      }
    }

    // 3. Stamp a few handcrafted unbreakable Solid White geometric landmarks
    const stampSolid = (gx: number, gy: number) => {
      if (gx < PLAY_MIN + 4 || gx >= PLAY_MAX - 4 || gy < PLAY_MIN + 4 || gy >= PLAY_MAX - 4) return;
      const idx = gy * WORLD_SIZE + gx;
      this.pixelType[idx] = PixelType.SOLID_WHITE;
      this.pixelHp[idx] = 0;
    };

    // Place 8 geometric hollow rings / diamonds in mid-to-outer bands
    let solidCount = 0;
    const countAndStamp = (gx: number, gy: number) => {
      if (gx < PLAY_MIN + 4 || gx >= PLAY_MAX - 4 || gy < PLAY_MIN + 4 || gy >= PLAY_MAX - 4) return;
      const idx = gy * WORLD_SIZE + gx;
      if (this.pixelType[idx] !== PixelType.SOLID_WHITE) {
        stampSolid(gx, gy);
        solidCount++;
      }
    };

    for (let k = 0; k < 8; k++) {
      const ang = (k / 8) * Math.PI * 2 + 0.35;
      const dist = 460 + (k % 3) * 340;
      const ox = Math.floor(cx + Math.cos(ang) * dist);
      const oy = Math.floor(cy + Math.sin(ang) * dist);
      if (k % 2 === 0) {
        // Hollow ring with a gap
        for (let dy = -26; dy <= 26; dy++) {
          for (let dx = -26; dx <= 26; dx++) {
            const d2 = dx * dx + dy * dy;
            if (d2 >= 21 * 21 && d2 <= 26 * 26 && Math.abs(dx) > 6) {
              countAndStamp(ox + dx, oy + dy);
            }
          }
        }
      } else {
        // Hollow diamond frame
        for (let dy = -24; dy <= 24; dy++) {
          for (let dx = -24; dx <= 24; dx++) {
            const man = Math.abs(dx) + Math.abs(dy);
            if (man >= 20 && man <= 24 && Math.abs(dy) > 5) {
              countAndStamp(ox + dx, oy + dy);
            }
          }
        }
      }
    }

    // 4. Place 12 Silver Pixels (mid-to-outer bands) + 1 Golden Pixel (outer band)
    for (let s = 0; s < 12; s++) {
      const ang = (s / 12) * Math.PI * 2 + rng() * 0.3;
      const dist = 500 + rng() * 920;
      const sx = Math.max(PLAY_MIN + 8, Math.min(PLAY_MAX - 8, Math.floor(cx + Math.cos(ang) * dist)));
      const sy = Math.max(PLAY_MIN + 8, Math.min(PLAY_MAX - 8, Math.floor(cy + Math.sin(ang) * dist)));
      const idx = sy * WORLD_SIZE + sx;
      if (this.pixelType[idx] !== PixelType.SOLID_WHITE) {
        this.pixelType[idx] = PixelType.SILVER;
        this.pixelHp[idx] = PIXEL_BASE_HP[PixelType.SILVER];
      }
    }

    const goldAng = rng() * Math.PI * 2;
    const goldDist = 1150 + rng() * 320;
    this.goldenX = Math.max(PLAY_MIN + 16, Math.min(PLAY_MAX - 16, Math.floor(cx + Math.cos(goldAng) * goldDist)));
    this.goldenY = Math.max(PLAY_MIN + 16, Math.min(PLAY_MAX - 16, Math.floor(cy + Math.sin(goldAng) * goldDist)));
    const gIdx = this.goldenY * WORLD_SIZE + this.goldenX;
    if (this.pixelType[gIdx] === PixelType.SOLID_WHITE) {
      solidCount--;
    }
    this.pixelType[gIdx] = PixelType.GOLDEN;
    this.pixelHp[gIdx] = PIXEL_BASE_HP[PixelType.GOLDEN];

    // 5. Carve central spawn cavern so exact INITIAL_MINEABLE_PIXELS (10,000,000) remain!
    // Total playable cells = PLAY_SPAN * PLAY_SPAN (10,010,896).
    // Mineable cells right now = 10,010,896 - solidCount.
    // We need to clear `toClear = (10,010,896 - solidCount) - 10,000,000` pixels around center.
    const toClear = Math.max(2500, SPAWN_CAVERN_PIXELS - solidCount);
    const approxR = Math.ceil(Math.sqrt(toClear / Math.PI)) + 4;
    const candidates: Array<{ x: number; y: number; d2: number }> = [];
    for (let dy = -approxR; dy <= approxR; dy++) {
      for (let dx = -approxR; dx <= approxR; dx++) {
        const d2 = dx * dx + dy * dy;
        if (d2 <= approxR * approxR) {
          const gx = (cx | 0) + dx;
          const gy = (cy | 0) + dy;
          if (isMineableType(this.pixelType[gy * WORLD_SIZE + gx])) {
            candidates.push({ x: gx, y: gy, d2 });
          }
        }
      }
    }
    candidates.sort((a, b) => a.d2 - b.d2);
    const clearN = Math.min(toClear, candidates.length);
    for (let i = 0; i < clearN; i++) {
      const c = candidates[i];
      const idx = c.y * WORLD_SIZE + c.x;
      this.pixelType[idx] = PixelType.EMPTY;
      this.pixelHp[idx] = 0;
    }

    // Mark any special pixels touching the spawn cavern as exposed
    for (let i = 0; i < clearN; i++) {
      const c = candidates[i];
      this.checkExposeNeighbors(c.x, c.y);
    }

    // Verify exact initial mineable total (handles rare edge case if solidCount > SPAWN_CAVERN_PIXELS)
    this.totalMineableInitial = INITIAL_MINEABLE_PIXELS;
    this.rebuildDerivedState();
    this.totalMineableInitial = this.pixelsRemaining;
    this.pixelsMined = 0;
  }

  /**
   * Stress-test helper: carve a web of open channels across all 50x50 chunks
   * so thousands of balls can be scattered across the entire 10M world simultaneously.
   */
  carveExpandedStressChannels(): Array<{ x: number; y: number }> {
    const anchors: Array<{ x: number; y: number }> = [];
    const step = 320; // 9x9 grid of chambers across the entire 3200x3200 world
    for (let cy = 320; cy <= WORLD_SIZE - 320; cy += step) {
      for (let cx = 320; cx <= WORLD_SIZE - 320; cx += step) {
        anchors.push({ x: cx, y: cy });
        // Carve a 48x48 room at each anchor
        for (let dy = -24; dy <= 24; dy++) {
          for (let dx = -24; dx <= 24; dx++) {
            if (dx * dx + dy * dy > 24 * 24) continue;
            const gx = cx + dx;
            const gy = cy + dy;
            const idx = gy * WORLD_SIZE + gx;
            if (isMineableType(this.pixelType[idx])) {
              this.pixelType[idx] = PixelType.EMPTY;
              this.pixelHp[idx] = 0;
              this.pixelFlags[idx] = 0;
            }
          }
        }
      }
    }

    // Connect chambers with narrow horizontal & vertical shafts so balls roam across chunks
    for (let cy = 320; cy <= WORLD_SIZE - 320; cy += step) {
      for (let gx = 320; gx <= WORLD_SIZE - 320; gx++) {
        for (let dy = -4; dy <= 4; dy++) {
          const idx = (cy + dy) * WORLD_SIZE + gx;
          if (isMineableType(this.pixelType[idx])) {
            this.pixelType[idx] = PixelType.EMPTY;
            this.pixelHp[idx] = 0;
            this.pixelFlags[idx] = 0;
          }
        }
      }
    }
    for (let cx = 320; cx <= WORLD_SIZE - 320; cx += step) {
      for (let gy = 320; gy <= WORLD_SIZE - 320; gy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const idx = gy * WORLD_SIZE + (cx + dx);
          if (isMineableType(this.pixelType[idx])) {
            this.pixelType[idx] = PixelType.EMPTY;
            this.pixelHp[idx] = 0;
            this.pixelFlags[idx] = 0;
          }
        }
      }
    }

    this.rebuildDerivedState();
    return anchors;
  }

  /**
   * Smart Frontier Snap: if (wx, wy) is empty, return it; otherwise search outward up to maxRadius
   * for the nearest empty pixel so frontier clicking stays forgiving and responsive.
   */
  findNearestEmpty(wx: number, wy: number, maxRadius: number): { x: number; y: number } | null {
    const ix = Math.floor(wx);
    const iy = Math.floor(wy);
    if (ix >= PLAY_MIN && ix < PLAY_MAX && iy >= PLAY_MIN && iy < PLAY_MAX) {
      if (this.pixelType[iy * WORLD_SIZE + ix] === PixelType.EMPTY) {
        return { x: wx, y: wy };
      }
    }

    const rMax = Math.max(1, Math.min(48, Math.ceil(maxRadius)));
    for (let r = 1; r <= rMax; r++) {
      // Sample perimeter of square ring of radius r
      for (let dx = -r; dx <= r; dx++) {
        const x1 = ix + dx;
        const yTop = iy - r;
        if (x1 >= PLAY_MIN && x1 < PLAY_MAX && yTop >= PLAY_MIN && yTop < PLAY_MAX) {
          if (this.pixelType[yTop * WORLD_SIZE + x1] === PixelType.EMPTY) {
            return { x: x1 + 0.5, y: yTop + 0.5 };
          }
        }
        const yBot = iy + r;
        if (x1 >= PLAY_MIN && x1 < PLAY_MAX && yBot >= PLAY_MIN && yBot < PLAY_MAX) {
          if (this.pixelType[yBot * WORLD_SIZE + x1] === PixelType.EMPTY) {
            return { x: x1 + 0.5, y: yBot + 0.5 };
          }
        }
      }
      for (let dy = -r + 1; dy <= r - 1; dy++) {
        const y1 = iy + dy;
        const xLeft = ix - r;
        if (xLeft >= PLAY_MIN && xLeft < PLAY_MAX && y1 >= PLAY_MIN && y1 < PLAY_MAX) {
          if (this.pixelType[y1 * WORLD_SIZE + xLeft] === PixelType.EMPTY) {
            return { x: xLeft + 0.5, y: y1 + 0.5 };
          }
        }
        const xRight = ix + r;
        if (xRight >= PLAY_MIN && xRight < PLAY_MAX && y1 >= PLAY_MIN && y1 < PLAY_MAX) {
          if (this.pixelType[y1 * WORLD_SIZE + xRight] === PixelType.EMPTY) {
            return { x: xRight + 0.5, y: y1 + 0.5 };
          }
        }
      }
    }
    return null;
  }

  /**
   * Build compact damageTaken (Uint16Array) for high-ratio gzip saving:
   * untouched pixels serialize as 0!
   */
  extractDamageTaken(): Uint16Array {
    const out = new Uint16Array(WORLD_PIXELS);
    for (let i = 0; i < WORLD_PIXELS; i++) {
      const t = this.pixelType[i];
      if (isMineableType(t)) {
        const base = PIXEL_BASE_HP[t];
        const hp = this.pixelHp[i];
        out[i] = hp < base ? base - hp : 0;
      }
    }
    return out;
  }

  /**
   * Restore from saved pixelType + damageTaken + pixelFlags arrays.
   */
  restoreFromSnapshot(savedType: Uint8Array, savedDamage: Uint16Array, savedFlags: Uint8Array): void {
    this.pixelType.set(savedType);
    this.pixelFlags.set(savedFlags);
    for (let i = 0; i < WORLD_PIXELS; i++) {
      const t = this.pixelType[i];
      if (isMineableType(t)) {
        const base = PIXEL_BASE_HP[t];
        const dmg = savedDamage[i];
        this.pixelHp[i] = dmg < base ? base - dmg : 1;
      } else {
        this.pixelHp[i] = 0;
      }
    }
    this.rebuildDerivedState();
  }
}
