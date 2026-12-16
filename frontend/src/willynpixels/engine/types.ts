export const WORLD_SIZE = 3200;
export const WORLD_PIXELS = WORLD_SIZE * WORLD_SIZE; // 10,240,000

export const CHUNK_SIZE = 64;
export const CHUNKS_PER_SIDE = WORLD_SIZE / CHUNK_SIZE; // 50
export const NUM_CHUNKS = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE; // 2,500

export const OVERVIEW_SHIFT = 3; // 1/8 scale
export const OVERVIEW_SCALE = 1 << OVERVIEW_SHIFT; // 8
export const OVERVIEW_SIZE = WORLD_SIZE >> OVERVIEW_SHIFT; // 400
export const OVERVIEW_CELLS = OVERVIEW_SIZE * OVERVIEW_SIZE; // 160,000

// Centered 3164 x 3164 playable square (10,010,896 px) minus 10,896 cleared spawn cavern = 10,000,000 exact mineable pixels.
export const PLAY_MIN = 18;
export const PLAY_MAX = 3182; // exclusive
export const PLAY_SPAN = PLAY_MAX - PLAY_MIN; // 3164
export const SPAWN_CAVERN_PIXELS = PLAY_SPAN * PLAY_SPAN - 10_000_000; // 10,896
export const INITIAL_MINEABLE_PIXELS = 10_000_000;

export const MAX_BALLS = 25_000;
export const MAX_PARTICLES = 16_384;
export const MAX_POISON_ACTIVE = 262_144;
export const MAX_GLINTS = 8_192;

export const FIXED_DT = 1 / 60;

export const enum PixelType {
  EMPTY = 0,
  BORDER = 1,
  SOLID_WHITE = 2,
  STRATUM_0 = 3,
  STRATUM_1 = 4,
  STRATUM_2 = 5,
  STRATUM_3 = 6,
  STRATUM_4 = 7,
  STRATUM_5 = 8,
  STRATUM_6 = 9,
  STRATUM_7 = 10,
  PURPLE_UPGRADE = 11,
  SILVER = 12,
  GOLDEN = 13,
}

export const FLAG_POISONED = 1 << 0;
export const FLAG_EXPOSED = 1 << 1;
export const FLAG_DAMAGED = 1 << 2;

// Upper 4 bits of CPU pixelFlags store remaining poison generation/TTL (1..15) so poison erodes bounded pockets
export const POISON_GEN_SHIFT = 4;
export const POISON_GEN_MASK = 0xf0;
export const POISON_MAX_GEN = 15;
export const POISON_DEFAULT_GEN = 6;

export const enum DamageRule {
  NORMAL = 0,
  SILVER_SEEKER = 1,
  GOLDEN_SEEKER = 2,
}

export const enum BallType {
  BASIC = 0,
  SMASH = 1,
  DIRECTIONAL = 2,
  POISON = 3,
}

export interface BallTypeMeta {
  type: BallType;
  name: string;
  hotkey: string;
  description: string;
  cssColor: string;
  rgba: [number, number, number, number];
  radius: number;
  speed: number;
  damage: number;
  bounces: number;
}

export const BALL_TYPES: readonly BallTypeMeta[] = [
  {
    type: BallType.BASIC,
    name: 'Basic',
    hotkey: '1',
    description: 'Fast, reliable multi-bounce ball',
    cssColor: '#f8fafc',
    rgba: [248, 250, 252, 255],
    radius: 2.0,
    speed: 220,
    damage: 1,
    bounces: 40,
  },
  {
    type: BallType.SMASH,
    name: 'Smash',
    hotkey: '2',
    description: 'Radial AoE shockwave on impact',
    cssColor: '#fb5660',
    rgba: [251, 86, 96, 255],
    radius: 2.8,
    speed: 190,
    damage: 2,
    bounces: 32,
  },
  {
    type: BallType.DIRECTIONAL,
    name: 'Directional',
    hotkey: '3',
    description: 'Strict horizontal/vertical tunnel carver',
    cssColor: '#38bdf8',
    rgba: [56, 189, 248, 255],
    radius: 2.1,
    speed: 280,
    damage: 2,
    bounces: 48,
  },
  {
    type: BallType.POISON,
    name: 'Poison',
    hotkey: '4',
    description: 'Infects terrain; spreads erosion over time',
    cssColor: '#4ade80',
    rgba: [74, 222, 128, 255],
    radius: 2.2,
    speed: 205,
    damage: 1,
    bounces: 34,
  },
];

// Base HP per PixelType (0 = non-mineable or empty)
export const PIXEL_BASE_HP = new Uint16Array(16);
PIXEL_BASE_HP[PixelType.EMPTY] = 0;
PIXEL_BASE_HP[PixelType.BORDER] = 0;
PIXEL_BASE_HP[PixelType.SOLID_WHITE] = 0;
PIXEL_BASE_HP[PixelType.STRATUM_0] = 1;
PIXEL_BASE_HP[PixelType.STRATUM_1] = 2;
PIXEL_BASE_HP[PixelType.STRATUM_2] = 3;
PIXEL_BASE_HP[PixelType.STRATUM_3] = 5;
PIXEL_BASE_HP[PixelType.STRATUM_4] = 8;
PIXEL_BASE_HP[PixelType.STRATUM_5] = 12;
PIXEL_BASE_HP[PixelType.STRATUM_6] = 20;
PIXEL_BASE_HP[PixelType.STRATUM_7] = 32;
PIXEL_BASE_HP[PixelType.PURPLE_UPGRADE] = 3;
PIXEL_BASE_HP[PixelType.SILVER] = 10;
PIXEL_BASE_HP[PixelType.GOLDEN] = 20;

// Calm, low-saturation mineral palette (must match Renderer.ts fragment shader palette)
export const PIXEL_PALETTE_RGB: ReadonlyArray<[number, number, number]> = [
  [10, 12, 18],     // 0 EMPTY (deep dark void)
  [22, 24, 34],     // 1 BORDER
  [222, 228, 238],  // 2 SOLID_WHITE (buried handcrafted objects)
  [54, 74, 92],     // 3 STRATUM_0 (inner slate-blue)
  [48, 82, 84],     // 4 STRATUM_1 (deep teal-basalt)
  [66, 86, 68],     // 5 STRATUM_2 (mossy shale)
  [98, 86, 62],     // 6 STRATUM_3 (warm ochre stone)
  [108, 72, 66],    // 7 STRATUM_4 (muted terracotta)
  [92, 62, 86],     // 8 STRATUM_5 (dusty plum)
  [64, 56, 98],     // 9 STRATUM_6 (deep indigo)
  [46, 42, 74],     // 10 STRATUM_7 (outer obsidian-violet)
  [196, 92, 255],   // 11 PURPLE_UPGRADE
  [208, 224, 244],  // 12 SILVER
  [255, 206, 64],   // 13 GOLDEN
];

export function packRgba(r: number, g: number, b: number, a: number): number {
  return ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff);
}

export function isMineableType(t: number): boolean {
  return t >= PixelType.STRATUM_0 && t <= PixelType.GOLDEN;
}

export function canDamageType(t: number, rule: DamageRule = DamageRule.NORMAL): boolean {
  if (t >= PixelType.STRATUM_0 && t <= PixelType.PURPLE_UPGRADE) return true;
  if (t === PixelType.SILVER) return rule === DamageRule.SILVER_SEEKER;
  if (t === PixelType.GOLDEN) return rule === DamageRule.GOLDEN_SEEKER;
  return false;
}

export function isPoisonableType(t: number): boolean {
  return t >= PixelType.STRATUM_0 && t <= PixelType.PURPLE_UPGRADE;
}

export interface SaveBenchmarkResult {
  saveMs: number;
  loadMs: number;
  compressedBytes: number;
  verifiedMatch: boolean;
  timestamp: number;
}

export interface HudSnapshot {
  fps: number;
  frameMs: number;
  simMs: number;
  uploadMs: number;
  drawMs: number;
  dirtyChunksLastFrame: number;
  pendingDirtyChunks: number;
  uploadBytesLastFrame: number;
  activeBalls: number;
  activeParticles: number;
  activePoison: number;
  pixelsMined: number;
  pixelsRemaining: number;
  purpleMined: number;
  zoom: number;
  cursorWorldX: number;
  cursorWorldY: number;
  cursorValid: boolean;
  selectedBall: BallType;
  muted: boolean;
  zoomSweepActive: boolean;
  contextLost: boolean;
  contextLossCount: number;
  jsHeapMb: number | null;
  lastBenchmark: SaveBenchmarkResult | null;
  statusMessage: string;
}
