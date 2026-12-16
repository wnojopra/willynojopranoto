import { PixelAudio } from './Audio';
import { BallSim } from './BallSim';
import { Camera } from './Camera';
import { Renderer, ReticleState } from './Renderer';
import { loadWorld, runSaveLoadBenchmark, saveWorld } from './Storage';
import {
  BallType,
  FIXED_DT,
  HudSnapshot,
  MAX_BALLS,
  OVERVIEW_SIZE,
  SaveBenchmarkResult,
  WORLD_SIZE,
} from './types';
import { WorldGrid } from './WorldGrid';

type HudListener = (snapshot: HudSnapshot) => void;

interface PerfMemory {
  usedJSHeapSize: number;
}

export class GameEngine {
  readonly grid: WorldGrid;
  readonly sim: BallSim;
  readonly camera: Camera;
  readonly audio: PixelAudio;
  readonly renderer: Renderer;

  private readonly canvas: HTMLCanvasElement;
  private readonly onHud: HudListener;

  private rafId = 0;
  private running = false;
  private lastFrameTs = 0;
  private accumulator = 0;
  private elapsedSec = 0;

  // Input state
  private selectedBall: BallType = BallType.BASIC;
  private pointerInside = false;
  private pointerScreenX = 0;
  private pointerScreenY = 0;
  private pointerDownLeft = false;
  private leftDownAnchorValid = false;
  private leftDownScreenX = 0;
  private leftDownScreenY = 0;
  private draggingAim = false;
  private aimAngle = -Math.PI * 0.25;
  private fireCooldown = 0;

  private panning = false;
  private panLastX = 0;
  private panLastY = 0;
  private readonly keysDown = new Set<string>();

  // Stress test & telemetry state
  private zoomSweepActive = false;
  private zoomSweepPhase = 0;
  private expandedAnchors: Array<{ x: number; y: number }> | null = null;
  private statusMessage = 'Milestone 0 Sandbox — Left-click/drag in open space to fire, scroll to zoom.';
  private lastBenchmark: SaveBenchmarkResult | null = null;

  private fpsSmoothed = 60;
  private frameMsSmoothed = 16.6;
  private simMsSmoothed = 0;
  private uploadMsSmoothed = 0;
  private drawMsSmoothed = 0;
  private lastDirtyUploaded = 0;
  private lastPendingDirty = 0;
  private lastUploadBytes = 0;
  private lastHudPushTs = 0;

  private readonly reticle: ReticleState = {
    active: false,
    worldX: WORLD_SIZE * 0.5,
    worldY: WORLD_SIZE * 0.5,
    valid: true,
    aimAngle: -Math.PI * 0.25,
    draggingAim: false,
  };

  constructor(canvas: HTMLCanvasElement, onHud: HudListener) {
    this.canvas = canvas;
    this.onHud = onHud;

    this.grid = new WorldGrid(20261216);
    this.sim = new BallSim();
    this.camera = new Camera();
    this.audio = new PixelAudio();
    this.renderer = new Renderer(canvas, (lost) => {
      if (lost) {
        this.statusMessage = 'WebGL2 context lost — waiting for browser restore...';
      } else {
        // Re-upload authoritative CPU state cleanly after context restore (Hole C)
        this.grid.fullUploadNeeded = true;
        this.grid.overviewDirty = true;
        this.grid.overviewMinY = 0;
        this.grid.overviewMaxY = OVERVIEW_SIZE - 1;
        this.statusMessage = `WebGL2 context restored cleanly (#${this.renderer.contextLossCount}) — 0 pixels lost.`;
      }
      this.pushHud(true);
    });

    this.handleResize();
    this.attachEvents();
  }

  private attachEvents(): void {
    window.addEventListener('resize', this.handleResize);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleInputReset);

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handleInputReset);
    this.canvas.addEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this.handleContextMenu);
  }

  private detachEvents(): void {
    window.removeEventListener('resize', this.handleResize);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleInputReset);

    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handleInputReset);
    this.canvas.removeEventListener('pointerleave', this.handlePointerLeave);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    this.canvas.removeEventListener('contextmenu', this.handleContextMenu);
  }

  private readonly handleInputReset = () => {
    this.keysDown.clear();
    this.pointerDownLeft = false;
    this.leftDownAnchorValid = false;
    this.draggingAim = false;
    this.panning = false;
  };

  private readonly handleResize = () => {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, rect.width || window.innerWidth);
    const h = Math.max(1, rect.height || window.innerHeight);
    this.camera.setViewport(w, h);
    this.renderer.resize(w, h);
  };

  private readonly handleContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  private updateReticleFromScreen(sx: number, sy: number): void {
    const [wx, wy] = this.camera.screenToWorld(sx, sy);
    // Smart Frontier Snap (Hole I): snap within ~20 screen px of open space
    const snapRadiusWorld = Math.max(2, Math.min(36, 20 / this.camera.zoom));
    const snapped = this.grid.findNearestEmpty(wx, wy, snapRadiusWorld);
    if (snapped) {
      this.reticle.worldX = snapped.x;
      this.reticle.worldY = snapped.y;
      this.reticle.valid = true;
    } else {
      this.reticle.worldX = wx;
      this.reticle.worldY = wy;
      this.reticle.valid = false;
    }
    this.reticle.active = this.pointerInside && !this.panning;
    this.reticle.aimAngle = this.aimAngle;
    this.reticle.draggingAim = this.draggingAim;
  }

  private readonly handlePointerDown = (e: PointerEvent) => {
    this.audio.unlock();
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    this.pointerInside = true;
    this.pointerScreenX = sx;
    this.pointerScreenY = sy;

    if (e.button === 1 || e.button === 2 || (e.button === 0 && (e.shiftKey || this.keysDown.has(' ')))) {
      this.panning = true;
      this.panLastX = sx;
      this.panLastY = sy;
      this.reticle.active = false;
      return;
    }

    if (e.button === 0) {
      this.pointerDownLeft = true;
      this.leftDownScreenX = sx;
      this.leftDownScreenY = sy;
      this.draggingAim = false;
      this.updateReticleFromScreen(sx, sy);
      this.leftDownAnchorValid = this.reticle.valid;
      // Immediate first shot on click for crisp feel
      this.tryFireFromReticle(0.08);
      this.fireCooldown = 0.085;
    }
  };

  private readonly handlePointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    this.pointerScreenX = sx;
    this.pointerScreenY = sy;

    if (this.panning) {
      const dx = sx - this.panLastX;
      const dy = sy - this.panLastY;
      this.panLastX = sx;
      this.panLastY = sy;
      this.camera.panByScreenDelta(dx, dy);
      return;
    }

    const inside = sx >= 0 && sx <= rect.width && sy >= 0 && sy <= rect.height;
    this.pointerInside = inside;

    if (this.pointerDownLeft) {
      if (!this.leftDownAnchorValid) {
        // Initial click landed deep in rock: let cursor slide into valid open space before locking aim origin
        this.leftDownScreenX = sx;
        this.leftDownScreenY = sy;
        this.updateReticleFromScreen(sx, sy);
        this.leftDownAnchorValid = this.reticle.valid;
        return;
      }

      const ddx = sx - this.leftDownScreenX;
      const ddy = sy - this.leftDownScreenY;
      if (ddx * ddx + ddy * ddy > 64) {
        // Hybrid Aim-Stream (Hole I): dragging sets explicit aim vector while origin stays frontier-snapped
        this.draggingAim = true;
        this.aimAngle = Math.atan2(ddy, ddx);
      }
      // Keep origin anchored near initial click while dragging aim, or follow cursor if not dragging
      if (this.draggingAim) {
        this.updateReticleFromScreen(this.leftDownScreenX, this.leftDownScreenY);
      } else {
        this.updateReticleFromScreen(sx, sy);
      }
    } else if (inside) {
      this.updateReticleFromScreen(sx, sy);
    }
  };

  private readonly handlePointerUp = (e: PointerEvent) => {
    if (e.button === 0) {
      this.pointerDownLeft = false;
      this.leftDownAnchorValid = false;
      this.draggingAim = false;
    }
    if (e.button === 1 || e.button === 2 || e.button === 0) {
      this.panning = false;
    }
    this.updateReticleFromScreen(this.pointerScreenX, this.pointerScreenY);
  };

  private readonly handlePointerLeave = () => {
    if (!this.pointerDownLeft) {
      this.pointerInside = false;
      this.reticle.active = false;
    }
  };

  private readonly handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const zoomFactor = Math.exp(-e.deltaY * 0.0014);
    this.zoomSweepActive = false;
    this.camera.zoomAtScreenPoint(zoomFactor, sx, sy);
    this.updateReticleFromScreen(sx, sy);
  };

  private readonly handleKeyDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    const k = e.key.toLowerCase();
    this.keysDown.add(k);

    if (k === '1') this.setSelectedBall(BallType.BASIC);
    else if (k === '2') this.setSelectedBall(BallType.SMASH);
    else if (k === '3') this.setSelectedBall(BallType.DIRECTIONAL);
    else if (k === '4') this.setSelectedBall(BallType.POISON);
    else if (k === 'm') {
      this.audio.toggleMute();
      this.pushHud(true);
    } else if (k === 'r') {
      this.recallAllBalls();
    } else if (k === '0') {
      this.camera.fitWholeWorld();
      this.zoomSweepActive = false;
    } else if (k === 'c') {
      this.camera.resetToCenter();
      this.zoomSweepActive = false;
    }
  };

  private readonly handleKeyUp = (e: KeyboardEvent) => {
    this.keysDown.delete(e.key.toLowerCase());
  };

  private tryFireFromReticle(spreadRad: number): void {
    if (!this.reticle.valid) return;
    const jitter = (Math.random() - 0.5) * spreadRad;
    this.sim.spawnBall(this.reticle.worldX, this.reticle.worldY, this.aimAngle + jitter, this.selectedBall);
  }

  setSelectedBall(type: BallType): void {
    this.selectedBall = type;
    this.pushHud(true);
  }

  toggleMute(): void {
    this.audio.toggleMute();
    this.pushHud(true);
  }

  fitWholeWorld(): void {
    this.zoomSweepActive = false;
    this.camera.fitWholeWorld();
    this.pushHud(true);
  }

  resetCameraCenter(): void {
    this.zoomSweepActive = false;
    this.camera.resetToCenter();
    this.pushHud(true);
  }

  recallAllBalls(): void {
    const n = this.sim.recallBalls(0, 0, -1);
    this.statusMessage = `Recalled ${n.toLocaleString()} active balls.`;
    this.pushHud(true);
  }

  // ---- Milestone 0 Stress Test Harness --------------------------------------

  spawnSwarm(count: number, type?: BallType): void {
    this.audio.unlock();
    const t = type ?? this.selectedBall;
    const cx = WORLD_SIZE * 0.5;
    const cy = WORLD_SIZE * 0.5;
    let spawned = 0;
    const available = MAX_BALLS - this.sim.activeBalls;
    const target = Math.min(count, available);

    for (let i = 0; i < target; i++) {
      const ang = (i / Math.max(1, target)) * Math.PI * 2 + Math.random() * 0.1;
      const r = Math.sqrt(Math.random()) * 36;
      const sx = cx + Math.cos(ang) * r;
      const sy = cy + Math.sin(ang) * r;
      const fireAng = Math.random() * Math.PI * 2;
      if (this.sim.spawnBall(sx, sy, fireAng, t, 240)) {
        spawned++;
      }
    }
    this.statusMessage = `Spawned ${spawned.toLocaleString()} balls (${this.sim.activeBalls.toLocaleString()} active).`;
    this.pushHud(true);
  }

  /**
   * Worst-case late-game test: carve channels across all 50x50 chunks and scatter balls
   * across all 81 chambers so hundreds of chunks mutate simultaneously every frame.
   */
  runExpandedMapChurn(ballCount = 15_000): void {
    this.audio.unlock();
    if (!this.expandedAnchors) {
      this.expandedAnchors = this.grid.carveExpandedStressChannels();
    }
    this.sim.clear();

    const anchors = this.expandedAnchors;
    const target = Math.min(ballCount, MAX_BALLS);
    const types = [BallType.BASIC, BallType.SMASH, BallType.DIRECTIONAL, BallType.POISON];
    let spawned = 0;

    for (let i = 0; i < target; i++) {
      const a = anchors[i % anchors.length];
      const rx = (Math.random() - 0.5) * 28;
      const ry = (Math.random() - 0.5) * 28;
      const bType = types[i & 3];
      const ang = Math.random() * Math.PI * 2;
      if (this.sim.spawnBall(a.x + rx, a.y + ry, ang, bType, 400)) {
        spawned++;
      }
    }

    this.camera.fitWholeWorld();
    this.statusMessage = `Expanded Churn active: ${spawned.toLocaleString()} balls across ${anchors.length} map-wide chambers.`;
    this.pushHud(true);
  }

  /**
   * Poison + Smash Storm: ignite 50k+ active poison frontier cells + 4,000 Smash/Poison balls.
   */
  runPoisonSmashStorm(): void {
    this.audio.unlock();
    if (!this.expandedAnchors) {
      this.expandedAnchors = this.grid.carveExpandedStressChannels();
    }

    // Ignite thick rings of poison around every chamber wall
    let ignited = 0;
    for (const a of this.expandedAnchors) {
      for (let dy = -34; dy <= 34; dy++) {
        for (let dx = -34; dx <= 34; dx++) {
          const d2 = dx * dx + dy * dy;
          if (d2 >= 24 * 24 && d2 <= 34 * 34) {
            if (this.sim.enqueuePoison(this.grid, a.x + dx, a.y + dy, 10)) {
              ignited++;
            }
          }
        }
      }
    }

    // Launch 4,000 Smash + Poison balls across chambers
    const target = Math.min(4000, MAX_BALLS - this.sim.activeBalls);
    for (let i = 0; i < target; i++) {
      const a = this.expandedAnchors[i % this.expandedAnchors.length];
      const bType = (i & 1) === 0 ? BallType.SMASH : BallType.POISON;
      this.sim.spawnBall(a.x + (Math.random() - 0.5) * 20, a.y + (Math.random() - 0.5) * 20, Math.random() * Math.PI * 2, bType, 300);
    }

    this.camera.fitWholeWorld();
    this.statusMessage = `Poison + Smash Storm: +${ignited.toLocaleString()} poisoned cells, ${this.sim.activeBalls.toLocaleString()} balls.`;
    this.pushHud(true);
  }

  toggleZoomSweep(): void {
    this.zoomSweepActive = !this.zoomSweepActive;
    if (this.zoomSweepActive) {
      this.zoomSweepPhase = 0;
      this.statusMessage = 'Zoom Torture Sweep running (0.2x ↔ 16x).';
    } else {
      this.statusMessage = 'Zoom Torture Sweep stopped.';
    }
    this.pushHud(true);
  }

  triggerContextLossTest(): void {
    const ok = this.renderer.simulateContextLoss();
    if (!ok) {
      this.statusMessage = 'WEBGL_lose_context extension unavailable in this browser.';
      this.pushHud(true);
    }
  }

  async runSaveBenchmark(): Promise<void> {
    this.statusMessage = 'Running IndexedDB gzip Save/Load benchmark (10M pixels)...';
    this.pushHud(true);
    try {
      const res = await runSaveLoadBenchmark(this.grid);
      this.lastBenchmark = res;
      const kb = (res.compressedBytes / 1024).toFixed(1);
      this.statusMessage = `Benchmark ${res.verifiedMatch ? 'PASSED' : 'MISMATCH'}: save ${res.saveMs.toFixed(0)}ms, load ${res.loadMs.toFixed(0)}ms, ${kb} KB gzip.`;
    } catch (err) {
      this.statusMessage = `Save benchmark failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.pushHud(true);
  }

  async saveCurrentState(): Promise<void> {
    this.statusMessage = 'Saving world to IndexedDB...';
    this.pushHud(true);
    try {
      const res = await saveWorld(this.grid, 'main');
      this.statusMessage = `Saved in ${res.saveMs.toFixed(0)}ms (${(res.compressedBytes / 1024).toFixed(1)} KB gzip).`;
    } catch (err) {
      this.statusMessage = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.pushHud(true);
  }

  async loadSavedState(): Promise<void> {
    this.statusMessage = 'Loading world from IndexedDB...';
    this.pushHud(true);
    try {
      const res = await loadWorld(this.grid, 'main');
      this.sim.clear();
      const restoredPoison = res.loaded ? this.sim.rebuildPoisonFromGrid(this.grid) : 0;
      this.expandedAnchors = null;
      this.statusMessage = res.loaded
        ? `Loaded saved world in ${res.loadMs.toFixed(0)}ms${restoredPoison > 0 ? ` (${restoredPoison.toLocaleString()} poisoned px resumed)` : ''}.`
        : 'No saved world found in IndexedDB yet.';
    } catch (err) {
      this.statusMessage = `Load failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.pushHud(true);
  }

  resetWorld(): void {
    this.sim.clear();
    this.expandedAnchors = null;
    this.zoomSweepActive = false;
    this.grid.generate(this.grid.seed);
    this.camera.resetToCenter();
    this.statusMessage = 'Reset world to exact 10,000,000 mineable pixels.';
    this.pushHud(true);
  }

  // ---- Main Loop ------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrameTs = performance.now();
    this.pushHud(true);
    this.rafId = requestAnimationFrame(this.loop);
  }

  stop(): void {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  dispose(): void {
    this.stop();
    this.detachEvents();
    this.audio.dispose();
    this.renderer.dispose();
  }

  private readonly loop = (now: number) => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.loop);

    const rawDtMs = now - this.lastFrameTs;
    this.lastFrameTs = now;
    // Clamp frame dt to 50ms so tab switches never cause tunneling
    const dt = Math.min(0.05, Math.max(0.001, rawDtMs / 1000));
    this.elapsedSec += dt;

    if (rawDtMs > 0 && rawDtMs < 500) {
      const instFps = 1000 / rawDtMs;
      this.fpsSmoothed = this.fpsSmoothed * 0.9 + instFps * 0.1;
      this.frameMsSmoothed = this.frameMsSmoothed * 0.9 + rawDtMs * 0.1;
    }

    // Pause sim & render while WebGL context is lost (Hole C)
    if (this.renderer.contextLost) {
      this.pushHud(false);
      return;
    }

    // Keyboard WASD / Arrow panning
    let panX = 0;
    let panY = 0;
    if (this.keysDown.has('w') || this.keysDown.has('arrowup')) panY += 1;
    if (this.keysDown.has('s') || this.keysDown.has('arrowdown')) panY -= 1;
    if (this.keysDown.has('a') || this.keysDown.has('arrowleft')) panX += 1;
    if (this.keysDown.has('d') || this.keysDown.has('arrowright')) panX -= 1;
    if (panX !== 0 || panY !== 0) {
      const speed = 560 * dt;
      this.camera.panByScreenDelta(panX * speed, panY * speed);
    }

    // Optional Zoom Torture Sweep
    if (this.zoomSweepActive) {
      this.zoomSweepPhase += dt * 0.85;
      const t = 0.5 - 0.5 * Math.cos(this.zoomSweepPhase); // 0..1 smooth
      const logMin = Math.log(this.camera.minZoom);
      const logMax = Math.log(this.camera.maxZoom);
      this.camera.zoom = Math.exp(logMin + t * (logMax - logMin));
    }

    // Hold-to-stream cursor firing
    if (this.pointerDownLeft && !this.panning) {
      this.fireCooldown -= dt;
      while (this.fireCooldown <= 0) {
        this.tryFireFromReticle(this.draggingAim ? 0.12 : 0.24);
        this.fireCooldown += 0.045;
      }
    }

    // Refresh reticle in case terrain eroded underneath or camera panned
    if (this.pointerInside && !this.panning) {
      if (this.pointerDownLeft && this.draggingAim) {
        this.updateReticleFromScreen(this.leftDownScreenX, this.leftDownScreenY);
      } else {
        this.updateReticleFromScreen(this.pointerScreenX, this.pointerScreenY);
      }
    }

    // Fixed 60Hz simulation accumulator
    const tSim0 = performance.now();
    this.accumulator += dt;
    let steps = 0;
    let totalBreaks = 0;
    let totalSmash = 0;
    while (this.accumulator >= FIXED_DT && steps < 3) {
      const ev = this.sim.step(this.grid, this.camera.zoom);
      totalBreaks += ev.breaks;
      totalSmash += ev.smashHits;
      this.accumulator -= FIXED_DT;
      steps++;
    }
    if (steps === 3 && this.accumulator > FIXED_DT) {
      this.accumulator = 0;
    }
    const simMs = performance.now() - tSim0;
    this.simMsSmoothed = this.simMsSmoothed * 0.85 + simMs * 0.15;

    if (totalBreaks > 0 || totalSmash > 0) {
      this.audio.onStepEvents(totalBreaks, totalSmash, this.camera.zoom);
    }

    // Render frame
    const rt = this.renderer.render(
      this.grid,
      this.camera,
      this.elapsedSec,
      this.reticle,
      this.sim.ballInstanceFloats,
      this.sim.activeBalls,
      this.sim.particleInstanceFloats,
      this.sim.activeParticles,
    );

    this.uploadMsSmoothed = this.uploadMsSmoothed * 0.85 + rt.uploadMs * 0.15;
    this.drawMsSmoothed = this.drawMsSmoothed * 0.85 + rt.drawMs * 0.15;
    this.lastDirtyUploaded = rt.dirtyChunksUploaded;
    this.lastPendingDirty = rt.pendingDirtyChunks;
    this.lastUploadBytes = rt.uploadBytes;

    this.pushHud(false);
  };

  private pushHud(force: boolean): void {
    const now = performance.now();
    if (!force && now - this.lastHudPushTs < 85) return; // ~12 Hz React HUD snapshots
    this.lastHudPushTs = now;

    const perfMem = (performance as unknown as { memory?: PerfMemory }).memory;
    const jsHeapMb = perfMem ? perfMem.usedJSHeapSize / (1024 * 1024) : null;

    this.onHud({
      fps: this.fpsSmoothed,
      frameMs: this.frameMsSmoothed,
      simMs: this.simMsSmoothed,
      uploadMs: this.uploadMsSmoothed,
      drawMs: this.drawMsSmoothed,
      dirtyChunksLastFrame: this.lastDirtyUploaded,
      pendingDirtyChunks: this.lastPendingDirty,
      uploadBytesLastFrame: this.lastUploadBytes,
      activeBalls: this.sim.activeBalls,
      activeParticles: this.sim.activeParticles,
      activePoison: this.sim.poisonCount,
      pixelsMined: this.grid.pixelsMined,
      pixelsRemaining: this.grid.pixelsRemaining,
      purpleMined: this.grid.purpleMined,
      zoom: this.camera.zoom,
      cursorWorldX: Math.floor(this.reticle.worldX),
      cursorWorldY: Math.floor(this.reticle.worldY),
      cursorValid: this.reticle.valid,
      selectedBall: this.selectedBall,
      muted: this.audio.isMuted(),
      zoomSweepActive: this.zoomSweepActive,
      contextLost: this.renderer.contextLost,
      contextLossCount: this.renderer.contextLossCount,
      jsHeapMb,
      lastBenchmark: this.lastBenchmark,
      statusMessage: this.statusMessage,
    });
  }
}
