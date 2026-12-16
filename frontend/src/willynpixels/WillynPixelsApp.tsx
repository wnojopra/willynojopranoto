import { useEffect, useRef, useState } from 'react';
import { GameEngine } from './engine/GameEngine';
import {
  BALL_TYPES,
  BallType,
  HudSnapshot,
  INITIAL_MINEABLE_PIXELS,
} from './engine/types';
import './willynpixels.css';

const INITIAL_HUD: HudSnapshot = {
  fps: 60,
  frameMs: 16.6,
  simMs: 0,
  uploadMs: 0,
  drawMs: 0,
  dirtyChunksLastFrame: 0,
  pendingDirtyChunks: 0,
  uploadBytesLastFrame: 0,
  activeBalls: 0,
  activeParticles: 0,
  activePoison: 0,
  pixelsMined: 0,
  pixelsRemaining: INITIAL_MINEABLE_PIXELS,
  purpleMined: 0,
  zoom: 3.2,
  cursorWorldX: 1600,
  cursorWorldY: 1600,
  cursorValid: true,
  selectedBall: BallType.BASIC,
  muted: false,
  zoomSweepActive: false,
  contextLost: false,
  contextLossCount: 0,
  jsHeapMb: null,
  lastBenchmark: null,
  statusMessage: 'Initializing 10,000,000-pixel world...',
};

export function WillynPixelsApp() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const [hud, setHud] = useState<HudSnapshot>(INITIAL_HUD);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [busyBench, setBusyBench] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);

  useEffect(() => {
    if (!resetArmed) return undefined;
    const t = window.setTimeout(() => setResetArmed(false), 3500);
    return () => window.clearTimeout(t);
  }, [resetArmed]);

  useEffect(() => {
    document.title = 'willyn-pixels (WIP) — Willy Nojopranoto';
    const canvas = canvasRef.current;
    if (!canvas) return;

    try {
      const engine = new GameEngine(canvas, (snap) => {
        setHud(snap);
      });
      engineRef.current = engine;
      engine.start();

      return () => {
        engine.dispose();
        engineRef.current = null;
      };
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }, []);

  const pctCleared = ((hud.pixelsMined / INITIAL_MINEABLE_PIXELS) * 100).toFixed(3);
  const fpsTone = hud.fps >= 55 ? 'good' : hud.fps >= 38 ? 'warn' : 'bad';

  const handleBenchmark = async () => {
    const engine = engineRef.current;
    if (!engine || busyBench) return;
    setBusyBench(true);
    try {
      await engine.runSaveBenchmark();
    } finally {
      setBusyBench(false);
    }
  };

  const handleReset = () => {
    if (!resetArmed) {
      setResetArmed(true);
      return;
    }
    setResetArmed(false);
    engineRef.current?.resetWorld();
  };

  return (
    <div className="wp-root">
      <canvas ref={canvasRef} className="wp-canvas" aria-label="willyn-pixels 10 million pixel canvas" />

      {errorMsg && (
        <div className="wp-error-backdrop" role="alert">
          <div className="wp-error-card">
            <h2>WebGL2 Unavailable</h2>
            <p>{errorMsg}</p>
            <a className="wp-btn wp-btn--primary" href="/">
              ← Back to willynojopranoto.com
            </a>
          </div>
        </div>
      )}

      {hud.contextLost && (
        <div className="wp-context-banner" role="status">
          WebGL2 context lost — restoring 10,000,000-pixel mirror from CPU memory…
        </div>
      )}

      {/* Top-Left: Title & 10M Counter */}
      <header className="wp-topbar">
        <div className="wp-brand-row">
          <a className="wp-home-link" href="/" title="Back to homepage">
            ← Home
          </a>
          <h1 className="wp-title">willyn-pixels</h1>
          <span className="wp-badge">WIP · M0</span>
        </div>

        <div className="wp-counter-card">
          <div className="wp-counter-main">
            <span className="wp-counter-value">{hud.pixelsRemaining.toLocaleString()}</span>
            <span className="wp-counter-label">pixels remaining</span>
          </div>
          <div className="wp-counter-sub">
            <span>Mined: {hud.pixelsMined.toLocaleString()} ({pctCleared}%)</span>
            <span className="wp-purple-stat">◆ {hud.purpleMined.toLocaleString()} purple</span>
          </div>
          <div className="wp-progress-track" aria-hidden="true">
            <div
              className="wp-progress-fill"
              style={{ width: `${Math.min(100, (hud.pixelsMined / INITIAL_MINEABLE_PIXELS) * 100)}%` }}
            />
          </div>
        </div>
      </header>

      {/* Top-Right: Collapsible Telemetry & Stress Test Drawer */}
      <aside className={`wp-drawer ${drawerOpen ? 'wp-drawer--open' : 'wp-drawer--closed'}`}>
        <div className="wp-drawer-head">
          <div className="wp-fps-pill" data-tone={fpsTone}>
            <span className="wp-fps-dot" />
            <strong>{Math.round(hud.fps)} FPS</strong>
            <span className="wp-fps-ms">{hud.frameMs.toFixed(1)} ms</span>
          </div>
          <button
            type="button"
            className="wp-drawer-toggle"
            onClick={() => setDrawerOpen((v) => !v)}
            aria-expanded={drawerOpen}
          >
            {drawerOpen ? 'Hide Lab ▾' : 'Stress Lab ▸'}
          </button>
        </div>

        {drawerOpen && (
          <div className="wp-drawer-body">
            <section className="wp-section">
              <div className="wp-section-title">Live Telemetry</div>
              <div className="wp-metrics">
                <div className="wp-metric">
                  <span>Sim</span>
                  <strong>{hud.simMs.toFixed(2)} ms</strong>
                </div>
                <div className="wp-metric">
                  <span>GPU Upload</span>
                  <strong>{hud.uploadMs.toFixed(2)} ms</strong>
                </div>
                <div className="wp-metric">
                  <span>GPU Draw</span>
                  <strong>{hud.drawMs.toFixed(2)} ms</strong>
                </div>
                <div className="wp-metric">
                  <span>Dirty Chunks</span>
                  <strong>
                    {hud.dirtyChunksLastFrame}
                    {hud.pendingDirtyChunks > 0 ? ` (+${hud.pendingDirtyChunks})` : ''}
                  </strong>
                </div>
                <div className="wp-metric">
                  <span>Upload / f</span>
                  <strong>{(hud.uploadBytesLastFrame / 1024).toFixed(0)} KB</strong>
                </div>
                <div className="wp-metric">
                  <span>Active Balls</span>
                  <strong>{hud.activeBalls.toLocaleString()}</strong>
                </div>
                <div className="wp-metric">
                  <span>Poison Queue</span>
                  <strong>{hud.activePoison.toLocaleString()}</strong>
                </div>
                <div className="wp-metric">
                  <span>Zoom</span>
                  <strong>{hud.zoom.toFixed(2)}×</strong>
                </div>
                <div className="wp-metric">
                  <span>JS Heap</span>
                  <strong>{hud.jsHeapMb !== null ? `${hud.jsHeapMb.toFixed(0)} MB` : 'N/A'}</strong>
                </div>
              </div>
            </section>

            <section className="wp-section">
              <div className="wp-section-title">1. Localized Swarm (Center)</div>
              <div className="wp-btn-grid wp-btn-grid--4">
                <button type="button" className="wp-btn" onClick={() => engineRef.current?.spawnSwarm(1000)}>
                  +1k
                </button>
                <button type="button" className="wp-btn" onClick={() => engineRef.current?.spawnSwarm(5000)}>
                  +5k
                </button>
                <button type="button" className="wp-btn" onClick={() => engineRef.current?.spawnSwarm(10000)}>
                  +10k
                </button>
                <button type="button" className="wp-btn" onClick={() => engineRef.current?.spawnSwarm(25000)}>
                  +25k
                </button>
              </div>
            </section>

            <section className="wp-section">
              <div className="wp-section-title">2. Fully Expanded Board Tests</div>
              <div className="wp-btn-stack">
                <button
                  type="button"
                  className="wp-btn wp-btn--accent"
                  onClick={() => engineRef.current?.runExpandedMapChurn(15000)}
                >
                  Expanded Map Churn (15k Balls · 81 Chambers)
                </button>
                <button
                  type="button"
                  className="wp-btn wp-btn--danger"
                  onClick={() => engineRef.current?.runExpandedMapChurn(25000)}
                >
                  Max Map Churn (25k Balls · Full Cap)
                </button>
                <button
                  type="button"
                  className="wp-btn wp-btn--poison"
                  onClick={() => engineRef.current?.runPoisonSmashStorm()}
                >
                  Poison + Smash Storm (50k+ Frontier)
                </button>
              </div>
            </section>

            <section className="wp-section">
              <div className="wp-section-title">3. Resilience & Persistence</div>
              <div className="wp-btn-grid wp-btn-grid--2">
                <button
                  type="button"
                  className={`wp-btn ${hud.zoomSweepActive ? 'wp-btn--active' : ''}`}
                  onClick={() => engineRef.current?.toggleZoomSweep()}
                >
                  {hud.zoomSweepActive ? 'Stop Zoom Sweep' : 'Zoom Sweep'}
                </button>
                <button
                  type="button"
                  className="wp-btn"
                  onClick={() => engineRef.current?.triggerContextLossTest()}
                >
                  Test Context Loss
                </button>
              </div>
              <div className="wp-btn-stack">
                <button
                  type="button"
                  className="wp-btn wp-btn--primary"
                  disabled={busyBench}
                  onClick={() => void handleBenchmark()}
                >
                  {busyBench ? 'Benchmarking IndexedDB…' : 'Save/Load Benchmark (10M Gzip)'}
                </button>
                <div className="wp-btn-grid wp-btn-grid--2">
                  <button type="button" className="wp-btn" onClick={() => void engineRef.current?.saveCurrentState()}>
                    Save Slot
                  </button>
                  <button type="button" className="wp-btn" onClick={() => void engineRef.current?.loadSavedState()}>
                    Load Slot
                  </button>
                </div>
              </div>
              {hud.lastBenchmark && (
                <div className="wp-bench-result" data-ok={hud.lastBenchmark.verifiedMatch}>
                  <span>
                    {hud.lastBenchmark.verifiedMatch ? '✓ Verified' : '✗ Mismatch'} ·{' '}
                    {(hud.lastBenchmark.compressedBytes / 1024).toFixed(1)} KB
                  </span>
                  <span>
                    Save {hud.lastBenchmark.saveMs.toFixed(0)}ms · Load {hud.lastBenchmark.loadMs.toFixed(0)}ms
                  </span>
                </div>
              )}
            </section>

            <div className="wp-status-line">{hud.statusMessage}</div>
          </div>
        )}
      </aside>

      {/* Bottom-Center: Ball Hotbar & Camera/Recall Controls */}
      <footer className="wp-hotbar" aria-label="Ball selector and controls">
        <div className="wp-ball-group">
          {BALL_TYPES.map((b) => {
            const active = hud.selectedBall === b.type;
            return (
              <button
                key={b.type}
                type="button"
                className={`wp-ball-btn ${active ? 'wp-ball-btn--active' : ''}`}
                onClick={() => engineRef.current?.setSelectedBall(b.type)}
                title={`${b.name} [${b.hotkey}] — ${b.description}`}
              >
                <span className="wp-ball-swatch" style={{ backgroundColor: b.cssColor }} />
                <span className="wp-ball-name">{b.name}</span>
                <kbd className="wp-kbd">{b.hotkey}</kbd>
              </button>
            );
          })}
        </div>

        <div className="wp-divider" aria-hidden="true" />

        <div className="wp-tool-group">
          <button
            type="button"
            className="wp-tool-btn"
            onClick={() => engineRef.current?.recallAllBalls()}
            title="Recall / clear active balls [R]"
          >
            Recall <kbd className="wp-kbd">R</kbd>
          </button>
          <button
            type="button"
            className="wp-tool-btn"
            onClick={() => engineRef.current?.fitWholeWorld()}
            title="Fit full 10M world [0]"
          >
            Full Map <kbd className="wp-kbd">0</kbd>
          </button>
          <button
            type="button"
            className="wp-tool-btn"
            onClick={() => engineRef.current?.resetCameraCenter()}
            title="Center on spawn [C]"
          >
            Center <kbd className="wp-kbd">C</kbd>
          </button>
          <button
            type="button"
            className={`wp-tool-btn ${hud.muted ? 'wp-tool-btn--muted' : ''}`}
            onClick={() => engineRef.current?.toggleMute()}
            title="Toggle procedural audio [M]"
          >
            {hud.muted ? 'Muted' : 'Audio'} <kbd className="wp-kbd">M</kbd>
          </button>
          <button
            type="button"
            className={`wp-tool-btn wp-tool-btn--reset ${resetArmed ? 'wp-btn--danger' : ''}`}
            onClick={handleReset}
            title="Regenerate fresh 10,000,000-pixel world (click twice to confirm)"
          >
            {resetArmed ? 'Confirm Reset?' : 'Reset'}
          </button>
        </div>

        <div className="wp-hint">
          Left-click / drag to aim &amp; stream · Scroll to zoom · Right-drag, Space-drag, or WASD to pan
        </div>
      </footer>
    </div>
  );
}
