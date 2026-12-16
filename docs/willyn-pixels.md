# 🟡 willyn-pixels *(Working Title — WIP)*

A browser-based "Breakout incremental" pixel-mining game built as a standalone client-side experience inside `willynojopranoto.com`.

> **Prototype Design Principle:** Until an end-to-end playable version is complete, default every gameplay design decision to stay as faithful as possible to [*10 Million Pixels*](https://store.steampowered.com/app/4738100/10_Million_Pixels/) (by BATTLE LAB). Original twists and extra modes are intentionally deferred to the post-prototype backlog.

| Route | Purpose |
|---|---|
| `/willyn-pixels` | Full-viewport WebGL2 game canvas + HUD (lazy-loaded client-side chunk; zero backend WebSocket/RAM usage) |
| `/` (Homepage) | Listed under **Games** (`06`) with a **`WIP`** badge linking to `/willyn-pixels` |

---

## Core Gameplay Loop

1. **Explore & Erode:** Start zoomed into a small cleared pocket in the center of a massive **10,000,000-pixel** square world.
2. **Cursor-Based Spawning (Frontier-Friendly):** Aim and shoot bouncing balls from anywhere inside cleared (empty) space.
   - **Smart Frontier Snap:** If the cursor drifts slightly into solid rock (within ~20 screen pixels of open space), the spawn origin snaps to the nearest cleared pixel so frontier clicking stays responsive.
   - **Hybrid Aim-Stream:** Left-click + drag sets an aim vector and streams balls continuously along that direction (with tight spread); quick click/hold fires along the current aim direction (zero hand fatigue, full precision for Directional/Seeker balls).
3. **Finite-Shot Economy + Ball Pick-Up / Recall:**
   - Firing a ball costs mined pixels; each ball lives for a finite number of bounces (or duration), upgradable in the skill tree.
   - **Pick-Up / Recall Ability (Upgradeable):** Inspired by *10 Million Pixels*, players unlock the ability to pick up / recall stray or active balls (within a cursor vacuum radius or globally) to reset and re-launch them directly on the active frontier—solving both wasted-shot recovery and late-game "dead air" drift across huge caverns.
   - **Early-Game Softlock Floor:** Before Pick-Up/Recall is unlocked, if `pixels < basicCost && activeBalls === 0`, the player can always fire a free Basic ball so a run can never softlock.
4. **Unlock & Merge:** Digging outward uncovers **Purple Upgrade Pixels**, spent in the skill tree to unlock **7 distinct ball types**, scale speed/bounces/AoE aggressively with cleared area, and **merge** abilities onto hybrid balls.
5. **Seek & Finish:** Deep in the world lie handcrafted **solid (unbreakable) objects**, rare **Silver Pixels**, and the single **Golden Pixel**:
   - **Silver Balls** home toward the nearest Silver Pixel when launched in open space and are the only balls able to shatter Silver Pixels.
   - Destroying Silver Pixels unlocks the **Silver & Gold** upgrade branch and grants **Golden Balls**, which track and destroy the **Golden Pixel** (with 100% full-map clearing supported as an optional completionist goal).

### Controls

| Input | Action |
|---|---|
| **Left-click / Drag / Hold** | Spawn & stream selected ball from cursor (frontier-snapped in cleared space) |
| **Scroll wheel / Pinch** | Smooth zoom toward cursor (`~0.2×` full world overview to `16×` individual pixels) |
| **Right-click drag / Middle-click drag / `Space`-drag / `WASD` / Arrows** | Pan camera |
| **`R` / Recall tool** *(when unlocked)* | Pick up & reset active/stray balls for re-launching at the frontier |
| **`1`–`9` / Hotbar** | Switch active ball type |
| **`M`** | Toggle procedural Web Audio mute |

---

## Pixel Types & World Layout

- **Backing Grid:** `3200 × 3200` (`50 × 50 = 2,500` chunks of `64 × 64` pixels).
- **Exact 10M Mineable Count:** Inside the `3200 × 3200` grid, an unbreakable border frames a centered `3164 × 3164` playable square (`10,010,896` pixels) minus buried unbreakable `SOLID_WHITE` landmarks and the remaining central spawn cavern pixels = **exact `10,000,000` mineable pixels**.
- **Deterministic Seeded Worldgen:**
  - **Concentric Strata + Noise:** Terrain HP and calm, low-saturation palettes scale outward radially from the center, modulated by multi-octave value/simplex noise to form veins, soft pockets, and dense bands. Static per-pixel shade variation is computed deterministically in the fragment shader from `(x, y)` (zero extra RAM or save bytes).
  - **Purple Upgrade Pixels:** Distributed in small clusters across radial bands so progression paces smoothly from early to late game.
  - **Solid Handcrafted Objects (White):** Unbreakable pixel-art / geometric silhouettes embedded in the terrain to act as landmarks and ricochet structures.
  - **Silver Pixels:** Hidden across mid-to-outer bands; only breakable by Silver Balls.
  - **Golden Pixel (1 total):** Placed in the outer radial band (`75%–95%` distance from center); only breakable by a Golden Ball.

---

## Ball Roster (Planned Full Set)

Milestone 1 starts with the first 4 core archetypes and expands to all 7 + seekers:

| # | Ball | Role / Ability |
|---|---|---|
| 1 | **Basic / Speed** | Cheap, fast, reliable multi-bounce workhorse |
| 2 | **Smash (Red)** | Radial AoE shockwave damage on impact |
| 3 | **Directional (Blue)** | Moves strictly horizontally/vertically, carving long exploration shafts |
| 4 | **Poison (Green)** | Infects hit pixels; active frontier spreads and erodes neighbors over time |
| 5 | **Piercing** | Slices through multiple pixels before losing momentum / bouncing |
| 6 | **Lightning** | Arcs chain damage across nearby solid pixels on impact |
| 7 | **Gravity** | Curved trajectory pulled by gravity to sweep floors/edges |
| S | **Silver Ball** | Homes toward nearest Silver Pixel; shatters Silver Pixels |
| G | **Golden Ball** | Homes toward the Golden Pixel; shatters the Golden Pixel |

**Ball Merging:** Higher-tier upgrades allow fusing secondary ball abilities onto a base ball (Tier 1 / 2 / 3 merge slots).

---

## Technical Architecture & Data Structures

Runs 100% client-side in **React 19 + TypeScript + Vite 8 + Raw WebGL2** (zero new npm dependencies, compliant with `backend/app/main.py`'s strict CSP: `script-src 'self'`, `style-src 'self'`). The engine lives in pure TypeScript with no React coupling inside `engine/`, pushing throttled HUD snapshots (~10–15 Hz) to React so UI never touches the 60 FPS loop.

### Memory Budget (Pre-Allocated, Zero Per-Frame GC)

| Structure | Backing TypedArrays | Size |
|---|---|---|
| **World State (CPU)** | `pixelType: Uint8Array` (10.24M), `pixelHp: Uint16Array` (10.24M), `pixelFlags: Uint8Array` (10.24M: low 4 bits = `POISONED`, `EXPOSED`, `DAMAGED`; high 4 bits = bounded poison generation/TTL `1..15`) | ~41 MB RAM |
| **GPU Mirror Buffer (CPU)** | Interleaved `RG8` mirror (`Uint8Array`, 2 bytes/px: `R = pixelType`, `G = packed(hpTier_4bit, flags_4bit)`) updated in O(1) when a pixel mutates | ~20.5 MB RAM |
| **World Texture (GPU)** | Single `3200 × 3200` `RG8` WebGL2 texture (`NEAREST` up close). Colors, static `(x, y)` grain, animated poison pulse, and Silver/Golden shimmer are computed in the fragment shader | ~20.5 MB VRAM |
| **Coarse Overview (CPU + GPU)** | `400 × 400` (`1/8` scale) `RGBA8` texture (`LINEAR`) backed by `blockSolidCount` + `blockSumR/G/B` updated in **O(1)** per broken pixel (zero chunk rescanning) | ~0.8 MB VRAM |
| **Dirty Chunk Tracker** | `2,500` chunks (`64 × 64` each) storing per-chunk tight dirty bounding rects (`minX, minY, maxX, maxY`). Uploaded directly from the `RG8` mirror via `UNPACK_ALIGNMENT = 2` + `UNPACK_ROW_LENGTH` (`<= 2 MB/frame`), automatically coalescing into a single contiguous row-band `texSubImage2D` call when `> 256` chunks mutate in one frame | ~25 KB |
| **Special-Pixel Glints** | Compact coordinate list of exposed/discovered Purple, Silver, and Golden pixels rendered as minimum-size emissive glints so they never vanish at `0.2×` zoom | < 16 KB |
| **Ball Pool (SoA)** | Pre-allocated `MAX_BALLS = 25_000`: `x, y, vx, vy, radius, timer: Float32Array`; `baseType, mergeA, mergeB: Uint8Array`; `bouncesLeft: Int32Array`; O(1) swap-with-last removal | ~1.2 MB |
| **Particle Pool (Ring Buffer)** | Pre-allocated `MAX_PARTICLES = 16_384` SoA; overwrites oldest when full; spawn rate & size scale down at low zoom to prevent visual clutter | ~0.6 MB |
| **Poison Frontier** | Single circular `Int32Array` ring queue (`MAX_POISON_ACTIVE = 262_144`) with strict `POISONED`-bit deduplication, bounded generation decay, fixed per-frame processing budget, and post-load reconstruction from `pixelFlags` | ~1 MB |

### Simulation, Visuals, Audio & Resilience

- **Fixed-Timestep Physics (`60 Hz`):** Frame delta clamped (`<= 50 ms`) so tab switches never cause tunneling; identical feel across 60/120/144 Hz displays.
- **DDA Collision + Safe 3×3 Surface Normal:** Balls use compact physical collision footprints (1–2 px core, or 4-point perimeter check for oversized balls) stepped via integer DDA. On impact, estimate the bounce normal from the surrounding 3×3 occupancy grid, **falling back to the exact DDA axis-entry normal (`-stepX, 0` / `0, -stepY`) whenever gradient magnitude `< epsilon`** (prevents `NaN` on isolated 1px specks or thin walls).
- **Visual Readability & Hierarchy:**
  - Calm, muted stratified terrain against a deep dark void; bright, crisp balls carry visual focus.
  - Instanced SDF ball vertex shader enforces a **minimum screen-space radius** (`max(worldRadius * zoom, 1.5px)`) so swarms remain legible at full `0.2×` zoom-out.
  - Particle density/alpha scales down smoothly as zoom decreases so 10k+ balls look like hypnotic erosion rather than TV static.
  - Exposed special pixels (Purple, Silver, Golden) render subtle minimum-size glints above the overview texture.
- **3–4 Draw Calls per Frame:**
  1. Fullscreen world quad (shader palette + `(x, y)` grain + `1/8` coarse overview blend by zoom).
  2. Instanced special-pixel glints (tiny pass).
  3. Instanced `drawArraysInstanced` pass for all active balls.
  4. Instanced `drawArraysInstanced` pass for active particles.
- **WebGL2 Context Loss Recovery:** Because all game state is CPU-authoritative, `Renderer` listens for `webglcontextlost` (`e.preventDefault()`, pauses render/sim) and `webglcontextrestored` (recompiles shaders, recreates buffers/textures, and re-uploads the `20.5 MB` `RG8` mirror + overview texture in ~5–10 ms). Verified directly in Milestone 0 using `WEBGL_lose_context`.
- **Procedural Web Audio (Early Prototype Juice):** Lightweight (~60-line) Web Audio synth included starting in Milestone 0/1—rate-limited voice pool producing soft pitched chisel/marimba pops on breaks up close, crossfading/attenuating into a gentle ambient wash when zoomed far out, with a one-click / `M` mute toggle.
- **Streaming Persistence (IndexedDB):** Saves metadata + gzip-compressed `pixelType` and **`damageTaken` (`maxHp - currentHp`)** via `CompressionStream('gzip')`. Untouched regions serialize as zeros, shrinking a 10M-pixel map to ~100 KB–2 MB, streamed in sliced chunks (or a small module Web Worker) so auto-saves never drop frames.

---

## Milestones

### Milestone 0 — Engine Foundation, Homepage WIP Card & Browser Stress Test
**Goal:** Prove the browser can sustain 60 FPS, bounded memory/VRAM, and clean WebGL recovery under **fully expanded late-game load** before building economy/menus.
- Build `WorldGrid` (`RG8` mirror + `64×64` dirty sub-rect tracker + O(1) `400×400` overview), `BallSim` (SoA + DDA + safe 3×3 normals + deduplicated poison frontier + particles), `Camera`, `Renderer` (WebGL2 + context-loss recovery + min screen radius + glints), `Audio` (minimal rate-limited procedural pops + zoom curve), `Storage` (sliced IndexedDB gzip `damageTaken`), and `GameEngine`.
- Implement cursor-based frontier-snapped hybrid aim-stream spawning, smooth pan/zoom, and exact 10,000,000-pixel seeded worldgen.
- Register `/willyn-pixels` in [`App.tsx`](../frontend/src/App.tsx) and [`backend/app/main.py`](../backend/app/main.py), plus add the **`WIP`** card (`06`) and thumbnail to [`HomePage.tsx`](../frontend/src/home/HomePage.tsx).
- **Explicit Browser Stress-Test Suite** (toggleable Stress Test drawer in the HUD):
  1. **Localized Swarm:** Spawn `1,000` / `5,000` / `10,000` / `25,000` balls in the starting cavern (CPU collision + instanced draw test).
  2. **Fully Expanded Map Churn:** Carve channels across the whole `3200 × 3200` map and scatter `10,000`–`25,000` balls everywhere so hundreds of `64×64` chunks mutate every frame (worst-case `UNPACK_ROW_LENGTH` sub-rect upload + frame-budget throttling + O(1) overview test).
  3. **Poison + Smash Storm:** Fire AoE Smash bursts + ignite `50,000+` active poison frontier cells + saturate particle ring buffer.
  4. **Zoom Torture Sweep:** Oscillate continuously between `16×` close-up and `0.2×` full-map overview while chaos runs (verify zero shimmer, legible min-radius balls, calm particle suppression, steady VRAM).
  5. **Context Loss & Recovery Test:** Trigger `WEBGL_lose_context` (`loseContext()` → `restoreContext()`) mid-chaos and verify zero state loss and instant visual restoration.
  6. **Save/Load Benchmark:** Serialize (`damageTaken` + `pixelType`), gzip-compress, write to IndexedDB, and reload a fully expanded 10M-pixel world; report latency (ms) and compressed blob size (KB).
- **Telemetry Overlay:** Live `FPS`, `Sim ms`, `Upload ms`, `Draw ms`, `Dirty chunks/frame`, `Upload KB/frame`, `Active balls`, `Active poison`, `Pixels remaining`, `JS Heap MB`, and `Last save ms / KB`.
- **Pass Criteria:** Smooth ~60 FPS with `>= 10,000` balls + heavy map-wide dirty-chunk churn, flat JS heap without GC spikes, seamless context-loss recovery, and non-blocking IndexedDB saves. *(If CPU simulation bottlenecks, move `BallSim.step()` into a module Web Worker or Rust/WASM before Milestone 1.)*

### Milestone 1 — Core Incremental Loop
- Pixel currency + ball firing costs + finite bounce/shot lifetimes + early-game zero-ball softlock floor.
- **Ball Pick-Up / Recall** upgrade & active tool to reset/re-launch stray balls onto the frontier.
- Purple Upgrade Pixels embedded in terrain.
- Starter 4 ball types (Basic/Speed, Smash, Directional, Poison) → expand to all 7.
- Pannable/clean Upgrade Tree UI + Ball Hotbar + Tier 1–3 Ball Merging.

### Milestone 2 — Exploration, Seekers, Polish & Win Condition
- Handcrafted buried solid objects (white pixels) stamped into the map.
- Silver Pixels + homing Silver Balls + Silver & Gold skill tree branch.
- The 1 Golden Pixel + homing Golden Balls + Victory & 100%-clear summary screen.
- Expanded procedural Web Audio (distinct Smash/Lightning/Poison/Silver/Golden cues).
- Automatic IndexedDB save/load + reset run confirmation.

### Post-Prototype Backlog (Deferred)
- Official game rename (route, title, branding, remove `WIP` badge).
- Optional twists: reversible/socketed ball merges, PNG/image-to-map mode, extra maps / New Game+ prestige, active deflector/magnet tools, mobile touch polish.

---

## Planned Files

```text
docs/willyn-pixels.md                    # This living design doc
backend/app/main.py                      # Add /willyn-pixels SPA route
frontend/public/images/willynpixels.svg  # Homepage WIP card artwork
frontend/src/home/HomePage.tsx           # Add 06 willyn-pixels (WIP) card
frontend/src/App.tsx                     # Lazy-load /willyn-pixels route
frontend/src/willynpixels/
  engine/
    types.ts                             # Constants, pixel & ball enums, HUD/telemetry snapshot types
    WorldGrid.ts                         # 3200x3200 TypedArrays, RG8 mirror, 64x64 dirty rects, O(1) overview, worldgen
    BallSim.ts                           # SoA ball pool, 60Hz DDA + safe 3x3 normals, poison frontier, particles
    Camera.ts                            # Zoom-to-cursor, pan, viewport transforms
    Renderer.ts                          # Raw WebGL2 world/overview shader, glints, instanced balls/particles, context-loss recovery
    Audio.ts                             # Rate-limited procedural Web Audio synth + zoom attenuation
    Storage.ts                           # Sliced IndexedDB + CompressionStream('gzip') save/load (damageTaken)
    GameEngine.ts                        # rAF loop, telemetry profiler, Milestone 0 stress-test harness
  WillynPixelsApp.tsx                    # React shell, canvas host, HUD, Stress Test drawer, Upgrade Tree
  willynpixels.css                       # Scoped styles (wp-* prefix)
```
