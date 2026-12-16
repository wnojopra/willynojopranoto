import { Camera } from './Camera';
import {
  CHUNKS_PER_SIDE,
  MAX_BALLS,
  MAX_GLINTS,
  MAX_PARTICLES,
  OVERVIEW_SIZE,
  WORLD_SIZE,
} from './types';
import { WorldGrid } from './WorldGrid';

const MAX_UPLOAD_BYTES_PER_FRAME = 2 * 1024 * 1024; // 2 MB round-robin cap (Hole A)
const COALESCE_CHUNK_THRESHOLD = 256; // Above 256 dirty chunks, coalesce into 1 contiguous row-band upload

export interface RenderTelemetry {
  uploadMs: number;
  drawMs: number;
  dirtyChunksUploaded: number;
  pendingDirtyChunks: number;
  uploadBytes: number;
}

export interface ReticleState {
  active: boolean;
  worldX: number;
  worldY: number;
  valid: boolean;
  aimAngle: number;
  draggingAim: boolean;
}

const WORLD_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // Fullscreen triangle (0..2)
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  // Flip Y so vUv.y = 0 at top of viewport (matches CSS/camera Y-down)
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const WORLD_FS = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uWorldTex;
uniform sampler2D uOverviewTex;
uniform vec2 uViewport;
uniform vec2 uCamPos;
uniform float uZoom;
uniform float uTime;

// Cursor reticle uniforms
uniform vec4 uReticle; // (worldX, worldY, valid ? 1 : 0, active ? 1 : 0)
uniform vec2 uAimDir;  // unit vector
uniform float uDraggingAim;

const float WORLD_F = 3200.0;

vec3 lookupPalette(int t) {
  if (t == 0) return vec3(0.039, 0.047, 0.071);   // EMPTY
  if (t == 1) return vec3(0.086, 0.094, 0.133);   // BORDER
  if (t == 2) return vec3(0.871, 0.894, 0.933);   // SOLID_WHITE
  if (t == 3) return vec3(0.212, 0.290, 0.361);   // STRATUM_0
  if (t == 4) return vec3(0.188, 0.322, 0.329);   // STRATUM_1
  if (t == 5) return vec3(0.259, 0.337, 0.267);   // STRATUM_2
  if (t == 6) return vec3(0.384, 0.337, 0.243);   // STRATUM_3
  if (t == 7) return vec3(0.424, 0.282, 0.259);   // STRATUM_4
  if (t == 8) return vec3(0.361, 0.243, 0.337);   // STRATUM_5
  if (t == 9) return vec3(0.251, 0.220, 0.384);   // STRATUM_6
  if (t == 10) return vec3(0.180, 0.165, 0.290);  // STRATUM_7
  if (t == 11) return vec3(0.769, 0.361, 1.000);  // PURPLE_UPGRADE
  if (t == 12) return vec3(0.816, 0.878, 0.957);  // SILVER
  return vec3(1.000, 0.808, 0.251);               // GOLDEN
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 screenPx = vUv * uViewport;
  vec2 worldPos = uCamPos + (screenPx - uViewport * 0.5) / uZoom;

  vec3 col = vec3(0.020, 0.024, 0.038);

  if (worldPos.x >= 0.0 && worldPos.x < WORLD_F && worldPos.y >= 0.0 && worldPos.y < WORLD_F) {
    vec2 uv = worldPos / WORLD_F;
    vec2 rg = texture(uWorldTex, uv).rg;
    int pType = int(rg.r * 255.0 + 0.5);
    int gByte = int(rg.g * 255.0 + 0.5);
    int flags = gByte & 15;
    int dmgTier = (gByte >> 4) & 15;

    col = lookupPalette(pType);

    // Deterministic static mineral grain computed in shader (zero RAM/save cost, Hole B)
    vec2 cell = floor(worldPos);
    if (pType >= 3 && pType <= 10) {
      float grain = (hash12(cell) - 0.5) * 0.085;
      col += vec3(grain);
    }

    // Subtle pixel grid bevel only when deeply zoomed in
    if (uZoom >= 5.0 && pType >= 2) {
      vec2 f = fract(worldPos);
      float edge = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
      float gridShade = smoothstep(0.0, 0.12, edge);
      col *= (0.86 + 0.14 * gridShade);
    }

    // Damage darkening/fracture feedback
    if (dmgTier > 0 && pType >= 3) {
      float dmgNorm = float(dmgTier) / 15.0;
      col *= (1.0 - dmgNorm * 0.36);
      float crack = hash12(cell + vec2(17.0, 41.0));
      if (crack < dmgNorm * 0.45) {
        col *= 0.72;
      }
    }

    // Animated poison glow (no dirty chunk needed for visual animation!)
    if ((flags & 1) != 0 && pType >= 3) {
      float pulse = 0.48 + 0.25 * sin(uTime * 6.5 + cell.x * 0.35 + cell.y * 0.35);
      col = mix(col, vec3(0.24, 0.90, 0.48), pulse);
    }

    // Subtle shimmer for Purple, Silver, Golden
    if (pType == 11) {
      float sh = 0.88 + 0.18 * sin(uTime * 4.0 + cell.x * 0.5 + cell.y * 0.3);
      col *= sh;
    } else if (pType == 12) {
      float sh = 0.88 + 0.22 * sin(uTime * 5.2 + cell.x * 0.2);
      col = clamp(col * sh, 0.0, 1.0);
    } else if (pType == 13) {
      float sh = 0.9 + 0.25 * sin(uTime * 6.0);
      col = clamp(col * sh + vec3(0.12, 0.08, 0.0), 0.0, 1.0);
    }

    // Anti-shimmer blend with O(1) 1/8 coarse overview texture at low zoom (Hole A)
    float overviewBlend = smoothstep(0.68, 0.26, uZoom);
    if (overviewBlend > 0.001) {
      vec3 ov = texture(uOverviewTex, uv).rgb;
      col = mix(col, ov, overviewBlend);
    }

    // Subtle border frame highlight around the 3200x3200 world
    float borderDist = min(min(worldPos.x, WORLD_F - worldPos.x), min(worldPos.y, WORLD_F - worldPos.y));
    if (borderDist < 2.0 / uZoom) {
      col = mix(col, vec3(0.28, 0.34, 0.48), 0.6);
    }
  }

  // Crisp frontier-snapped cursor reticle + aim vector (drawn in screen space)
  if (uReticle.w > 0.5) {
    vec2 retScreen = (uReticle.xy - uCamPos) * uZoom + uViewport * 0.5;
    vec2 diff = screenPx - retScreen;
    float d = length(diff);
    vec3 retCol = uReticle.z > 0.5 ? vec3(0.95, 0.97, 1.0) : vec3(0.96, 0.34, 0.38);

    // Outer ring
    float ring = 1.0 - smoothstep(1.0, 2.0, abs(d - 11.0));
    // Center dot
    float dotC = 1.0 - smoothstep(1.5, 2.6, d);
    float retAlpha = max(ring * 0.72, dotC * 0.85);

    // Aim direction indicator ray
    if (uReticle.z > 0.5) {
      float proj = dot(diff, uAimDir);
      float maxLen = uDraggingAim > 0.5 ? 36.0 : 22.0;
      if (proj > 12.0 && proj < maxLen) {
        float perp = abs(diff.x * (-uAimDir.y) + diff.y * uAimDir.x);
        float line = 1.0 - smoothstep(0.8, 1.8, perp);
        float fade = 1.0 - (proj - 12.0) / (maxLen - 12.0);
        retAlpha = max(retAlpha, line * fade * (uDraggingAim > 0.5 ? 0.9 : 0.45));
      }
    }

    col = mix(col, retCol, retAlpha);
  }

  fragColor = vec4(col, 1.0);
}
`;

const INSTANCE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec3 aInstPosRad; // worldX, worldY, worldRadius
layout(location = 2) in vec4 aInstColor;  // normalized RGBA8

uniform vec2 uViewport;
uniform vec2 uCamPos;
uniform float uZoom;
uniform float uMinScreenPx;
uniform float uPulseScale;

out vec2 vLocal;
out vec4 vColor;
out float vScreenRad;

void main() {
  vec2 screenCenter = (aInstPosRad.xy - uCamPos) * uZoom + uViewport * 0.5;
  float screenRad = max(aInstPosRad.z * uZoom, uMinScreenPx) * uPulseScale;

  // Quick offscreen cull by pushing outside clip space
  if (
    screenCenter.x + screenRad < 0.0 ||
    screenCenter.x - screenRad > uViewport.x ||
    screenCenter.y + screenRad < 0.0 ||
    screenCenter.y - screenRad > uViewport.y
  ) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vLocal = vec2(0.0);
    vColor = vec4(0.0);
    vScreenRad = 1.0;
    return;
  }

  vec2 screenPos = screenCenter + aCorner * (screenRad + 1.0);
  vec2 ndc = vec2(
    (screenPos.x / uViewport.x) * 2.0 - 1.0,
    1.0 - (screenPos.y / uViewport.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  vLocal = aCorner * ((screenRad + 1.0) / max(screenRad, 0.001));
  vColor = aInstColor;
  vScreenRad = screenRad;
}
`;

const INSTANCE_FS = `#version 300 es
precision highp float;

in vec2 vLocal;
in vec4 vColor;
in float vScreenRad;

uniform float uSoftGlow; // 0 = crisp SDF ball/particle, 1 = soft beacon glint

out vec4 fragColor;

void main() {
  float d = length(vLocal);
  if (d > 1.05) discard;

  if (uSoftGlow > 0.5) {
    float core = 1.0 - smoothstep(0.0, 0.45, d);
    float halo = pow(max(0.0, 1.0 - d), 2.2) * 0.72;
    float alpha = clamp(core + halo, 0.0, 1.0) * vColor.a;
    fragColor = vec4(vColor.rgb + vec3(core * 0.25), alpha);
  } else {
    float aa = 1.25 / max(vScreenRad, 1.0);
    float alpha = (1.0 - smoothstep(1.0 - aa, 1.0, d)) * vColor.a;
    if (alpha <= 0.01) discard;
    // Crisp highlight core so balls pop against muted strata
    vec3 col = vColor.rgb + vec3(0.12 * (1.0 - d));
    fragColor = vec4(col, alpha);
  }
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('WebGL2 createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) ?? 'unknown shader compile error';
    gl.deleteShader(sh);
    throw new Error(info);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('WebGL2 createProgram failed');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) ?? 'unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

export class Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly onContextStateChange: (lost: boolean) => void;

  private worldProg: WebGLProgram | null = null;
  private worldVao: WebGLVertexArrayObject | null = null;
  private worldTex: WebGLTexture | null = null;
  private overviewTex: WebGLTexture | null = null;

  private instProg: WebGLProgram | null = null;
  private quadVbo: WebGLBuffer | null = null;
  private ballVao: WebGLVertexArrayObject | null = null;
  private ballVbo: WebGLBuffer | null = null;
  private particleVao: WebGLVertexArrayObject | null = null;
  private particleVbo: WebGLBuffer | null = null;
  private glintVao: WebGLVertexArrayObject | null = null;
  private glintVbo: WebGLBuffer | null = null;

  // Cached uniform locations
  private uWorldTex: WebGLUniformLocation | null = null;
  private uOverviewTex: WebGLUniformLocation | null = null;
  private uWorldViewport: WebGLUniformLocation | null = null;
  private uWorldCamPos: WebGLUniformLocation | null = null;
  private uWorldZoom: WebGLUniformLocation | null = null;
  private uWorldTime: WebGLUniformLocation | null = null;
  private uReticle: WebGLUniformLocation | null = null;
  private uAimDir: WebGLUniformLocation | null = null;
  private uDraggingAim: WebGLUniformLocation | null = null;

  private uInstViewport: WebGLUniformLocation | null = null;
  private uInstCamPos: WebGLUniformLocation | null = null;
  private uInstZoom: WebGLUniformLocation | null = null;
  private uInstMinPx: WebGLUniformLocation | null = null;
  private uInstPulse: WebGLUniformLocation | null = null;
  private uInstSoftGlow: WebGLUniformLocation | null = null;

  private readonly dirtyScratchRemain = new Uint16Array(CHUNKS_PER_SIDE * CHUNKS_PER_SIDE);

  contextLost = false;
  contextLossCount = 0;
  private dpr = 1;
  private cssW = 1;
  private cssH = 1;

  private readonly handleContextLost = (e: Event) => {
    e.preventDefault(); // Critical: allows browser to restore context (Hole C)
    this.contextLost = true;
    this.contextLossCount++;
    this.onContextStateChange(true);
  };

  private readonly handleContextRestored = () => {
    this.initResources();
    this.contextLost = false;
    this.onContextStateChange(false);
  };

  constructor(canvas: HTMLCanvasElement, onContextStateChange: (lost: boolean) => void) {
    this.canvas = canvas;
    this.onContextStateChange = onContextStateChange;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error('WebGL2 is required for willyn-pixels but is not available in this browser.');
    }
    this.gl = gl;

    canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.initResources();
  }

  private initResources(): void {
    const gl = this.gl;

    // 1. World quad program
    this.worldProg = createProgram(gl, WORLD_VS, WORLD_FS);
    this.worldVao = gl.createVertexArray();
    this.uWorldTex = gl.getUniformLocation(this.worldProg, 'uWorldTex');
    this.uOverviewTex = gl.getUniformLocation(this.worldProg, 'uOverviewTex');
    this.uWorldViewport = gl.getUniformLocation(this.worldProg, 'uViewport');
    this.uWorldCamPos = gl.getUniformLocation(this.worldProg, 'uCamPos');
    this.uWorldZoom = gl.getUniformLocation(this.worldProg, 'uZoom');
    this.uWorldTime = gl.getUniformLocation(this.worldProg, 'uTime');
    this.uReticle = gl.getUniformLocation(this.worldProg, 'uReticle');
    this.uAimDir = gl.getUniformLocation(this.worldProg, 'uAimDir');
    this.uDraggingAim = gl.getUniformLocation(this.worldProg, 'uDraggingAim');

    // 2. World RG8 texture (3200 x 3200, ~20.5 MB VRAM)
    this.worldTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.worldTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG8, WORLD_SIZE, WORLD_SIZE);

    // 3. Coarse 400 x 400 RGBA8 overview texture (LINEAR, < 1 MB VRAM)
    this.overviewTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.overviewTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, OVERVIEW_SIZE, OVERVIEW_SIZE);

    // 4. Instanced circle program (balls, particles, glints)
    this.instProg = createProgram(gl, INSTANCE_VS, INSTANCE_FS);
    this.uInstViewport = gl.getUniformLocation(this.instProg, 'uViewport');
    this.uInstCamPos = gl.getUniformLocation(this.instProg, 'uCamPos');
    this.uInstZoom = gl.getUniformLocation(this.instProg, 'uZoom');
    this.uInstMinPx = gl.getUniformLocation(this.instProg, 'uMinScreenPx');
    this.uInstPulse = gl.getUniformLocation(this.instProg, 'uPulseScale');
    this.uInstSoftGlow = gl.getUniformLocation(this.instProg, 'uSoftGlow');

    const quadVerts = new Float32Array([
      -1, -1, 1, -1, 1, 1,
      -1, -1, 1, 1, -1, 1,
    ]);
    this.quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);

    const makeInstVao = (maxInstances: number): [WebGLVertexArrayObject | null, WebGLBuffer | null] => {
      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, maxInstances * 16, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 16, 0);
      gl.vertexAttribDivisor(1, 1);

      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 16, 12);
      gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
      return [vao, vbo];
    };

    [this.ballVao, this.ballVbo] = makeInstVao(MAX_BALLS);
    [this.particleVao, this.particleVbo] = makeInstVao(MAX_PARTICLES);
    [this.glintVao, this.glintVbo] = makeInstVao(MAX_GLINTS);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  resize(cssWidth: number, cssHeight: number): void {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.cssW = Math.max(1, Math.floor(cssWidth));
    this.cssH = Math.max(1, Math.floor(cssHeight));
    const pw = Math.max(1, Math.floor(this.cssW * this.dpr));
    const ph = Math.max(1, Math.floor(this.cssH * this.dpr));
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    this.gl.viewport(0, 0, pw, ph);
  }

  /**
   * Deliberately trigger a real WebGL context loss + restoration after 450ms (Hole C verification).
   */
  simulateContextLoss(): boolean {
    const ext = this.gl.getExtension('WEBGL_lose_context');
    if (!ext) return false;
    ext.loseContext();
    window.setTimeout(() => {
      ext.restoreContext();
    }, 450);
    return true;
  }

  private readonly uploadStats = {
    chunksUploaded: 0,
    uploadBytes: 0,
    pendingChunks: 0,
  };

  private uploadWorldUpdates(grid: WorldGrid): { chunksUploaded: number; uploadBytes: number; pendingChunks: number } {
    const gl = this.gl;
    let chunksUploaded = 0;
    let uploadBytes = 0;

    gl.bindTexture(gl.TEXTURE_2D, this.worldTex);

    if (grid.fullUploadNeeded) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, WORLD_SIZE, WORLD_SIZE, gl.RG, gl.UNSIGNED_BYTE, grid.gpuMirror);
      grid.fullUploadNeeded = false;
      grid.dirtyFlags.fill(0);
      grid.dirtyCount = 0;
      grid.dirtyReadCursor = 0;
      chunksUploaded = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE;
      uploadBytes += WORLD_SIZE * WORLD_SIZE * 2;
    } else if (grid.dirtyCount > COALESCE_CHUNK_THRESHOLD) {
      // Map-wide churn fast-path: coalesce hundreds/thousands of individual texSubImage2D calls
      // into 1 contiguous horizontal row-band upload straight out of gpuMirror.
      const total = grid.dirtyCount;
      let minGlobalY = WORLD_SIZE;
      let maxGlobalY = -1;

      for (let idx = 0; idx < total; idx++) {
        const cIdx = grid.dirtyList[idx];
        if (grid.dirtyFlags[cIdx] === 0) continue;
        const cyBase = ((cIdx / CHUNKS_PER_SIDE) | 0) << 6;
        const y0 = cyBase + grid.dirtyMinY[cIdx];
        const y1 = cyBase + grid.dirtyMaxY[cIdx];
        if (y0 < minGlobalY) minGlobalY = y0;
        if (y1 > maxGlobalY) maxGlobalY = y1;
        grid.dirtyFlags[cIdx] = 0;
        chunksUploaded++;
      }

      if (maxGlobalY >= minGlobalY) {
        const bandRows = maxGlobalY - minGlobalY + 1;
        const bandSlice = grid.gpuMirror.subarray(
          minGlobalY * WORLD_SIZE * 2,
          (maxGlobalY + 1) * WORLD_SIZE * 2,
        );
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          minGlobalY,
          WORLD_SIZE,
          bandRows,
          gl.RG,
          gl.UNSIGNED_BYTE,
          bandSlice,
        );
        uploadBytes += bandSlice.byteLength;
      }

      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      grid.dirtyCount = 0;
      grid.dirtyReadCursor = 0;
    } else if (grid.dirtyCount > 0) {
      // Upload tight per-chunk dirty bounding boxes directly from gpuMirror via UNPACK_ROW_LENGTH (Hole A)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, WORLD_SIZE);

      const total = grid.dirtyCount;
      let remainCount = 0;
      const start = grid.dirtyReadCursor % total;

      for (let step = 0; step < total; step++) {
        const idx = (start + step) % total;
        const cIdx = grid.dirtyList[idx];
        if (grid.dirtyFlags[cIdx] === 0) continue;

        const minX = grid.dirtyMinX[cIdx];
        const maxX = grid.dirtyMaxX[cIdx];
        const minY = grid.dirtyMinY[cIdx];
        const maxY = grid.dirtyMaxY[cIdx];
        const w = maxX - minX + 1;
        const h = maxY - minY + 1;
        const rectBytes = w * h * 2;

        if (chunksUploaded > 0 && uploadBytes + rectBytes > MAX_UPLOAD_BYTES_PER_FRAME) {
          this.dirtyScratchRemain[remainCount++] = cIdx;
          continue;
        }

        const cx = cIdx % CHUNKS_PER_SIDE;
        const cy = (cIdx / CHUNKS_PER_SIDE) | 0;
        const x0 = (cx << 6) + minX;
        const y0 = (cy << 6) + minY;

        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RG, gl.UNSIGNED_BYTE, grid.gpuMirror);

        grid.dirtyFlags[cIdx] = 0;
        chunksUploaded++;
        uploadBytes += rectBytes;
      }

      // Reset unpack parameters before RGBA8 overview upload
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

      if (remainCount > 0) {
        grid.dirtyList.set(this.dirtyScratchRemain.subarray(0, remainCount), 0);
        grid.dirtyCount = remainCount;
        // Loop already iterated starting at `start`, so dirtyScratchRemain[0] is already rotated to next oldest
        grid.dirtyReadCursor = 0;
      } else {
        grid.dirtyCount = 0;
        grid.dirtyReadCursor = 0;
      }
    }

    // Upload only dirty row band of the O(1) 400x400 RGBA8 coarse overview texture
    if (grid.overviewDirty) {
      const y0 = Math.max(0, grid.overviewMinY);
      const y1 = Math.min(OVERVIEW_SIZE - 1, grid.overviewMaxY);
      const rows = y1 - y0 + 1;
      gl.bindTexture(gl.TEXTURE_2D, this.overviewTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      const slice = grid.overviewRgba.subarray(y0 * OVERVIEW_SIZE * 4, (y1 + 1) * OVERVIEW_SIZE * 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y0, OVERVIEW_SIZE, rows, gl.RGBA, gl.UNSIGNED_BYTE, slice);
      uploadBytes += slice.byteLength;
      grid.overviewDirty = false;
    }

    this.uploadStats.chunksUploaded = chunksUploaded;
    this.uploadStats.uploadBytes = uploadBytes;
    this.uploadStats.pendingChunks = grid.dirtyCount;
    return this.uploadStats;
  }

  render(
    grid: WorldGrid,
    camera: Camera,
    timeSec: number,
    reticle: ReticleState,
    ballData: Float32Array,
    ballCount: number,
    particleData: Float32Array,
    particleCount: number,
  ): RenderTelemetry {
    if (this.contextLost || !this.worldProg || !this.instProg) {
      return {
        uploadMs: 0,
        drawMs: 0,
        dirtyChunksUploaded: 0,
        pendingDirtyChunks: grid.dirtyCount,
        uploadBytes: 0,
      };
    }

    const gl = this.gl;

    // 1. GPU uploads
    const tUp0 = performance.now();
    const { chunksUploaded, uploadBytes, pendingChunks } = this.uploadWorldUpdates(grid);

    if (ballCount > 0 && this.ballVbo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ballVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, ballData.subarray(0, ballCount * 4));
    }
    if (particleCount > 0 && this.particleVbo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.particleVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, particleData.subarray(0, particleCount * 4));
    }
    if (grid.glintCount > 0 && this.glintVbo) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.glintVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, grid.glintFloats.subarray(0, grid.glintCount * 4));
    }
    const uploadMs = performance.now() - tUp0;

    // 2. Draw passes (3–4 draw calls total)
    const tDraw0 = performance.now();

    // Pass 1: World fullscreen quad
    gl.disable(gl.BLEND);
    gl.useProgram(this.worldProg);
    gl.bindVertexArray(this.worldVao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.worldTex);
    gl.uniform1i(this.uWorldTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.overviewTex);
    gl.uniform1i(this.uOverviewTex, 1);

    gl.uniform2f(this.uWorldViewport, this.cssW, this.cssH);
    gl.uniform2f(this.uWorldCamPos, camera.x, camera.y);
    gl.uniform1f(this.uWorldZoom, camera.zoom);
    gl.uniform1f(this.uWorldTime, timeSec);
    gl.uniform4f(
      this.uReticle,
      reticle.worldX,
      reticle.worldY,
      reticle.valid ? 1 : 0,
      reticle.active ? 1 : 0,
    );
    gl.uniform2f(this.uAimDir, Math.cos(reticle.aimAngle), Math.sin(reticle.aimAngle));
    gl.uniform1f(this.uDraggingAim, reticle.draggingAim ? 1 : 0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Instanced overlay passes
    gl.enable(gl.BLEND);
    gl.useProgram(this.instProg);
    gl.uniform2f(this.uInstViewport, this.cssW, this.cssH);
    gl.uniform2f(this.uInstCamPos, camera.x, camera.y);
    gl.uniform1f(this.uInstZoom, camera.zoom);

    // Pass 2: Exposed special-pixel glints (readable at 0.2x full zoom-out, Hole G)
    if (grid.glintCount > 0 && this.glintVao) {
      gl.bindVertexArray(this.glintVao);
      gl.uniform1f(this.uInstMinPx, 2.8);
      gl.uniform1f(this.uInstPulse, 0.92 + 0.16 * Math.sin(timeSec * 4.5));
      gl.uniform1f(this.uInstSoftGlow, 1.0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, grid.glintCount);
    }

    // Pass 3: Particles
    if (particleCount > 0 && this.particleVao) {
      gl.bindVertexArray(this.particleVao);
      gl.uniform1f(this.uInstMinPx, 1.0);
      gl.uniform1f(this.uInstPulse, 1.0);
      gl.uniform1f(this.uInstSoftGlow, 0.0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, particleCount);
    }

    // Pass 4: Active balls (minimum screen-space radius clamp, Hole D)
    if (ballCount > 0 && this.ballVao) {
      gl.bindVertexArray(this.ballVao);
      gl.uniform1f(this.uInstMinPx, 1.65);
      gl.uniform1f(this.uInstPulse, 1.0);
      gl.uniform1f(this.uInstSoftGlow, 0.0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, ballCount);
    }

    gl.bindVertexArray(null);
    const drawMs = performance.now() - tDraw0;

    return {
      uploadMs,
      drawMs,
      dirtyChunksUploaded: chunksUploaded,
      pendingDirtyChunks: pendingChunks,
      uploadBytes,
    };
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
    const gl = this.gl;
    if (this.worldTex) gl.deleteTexture(this.worldTex);
    if (this.overviewTex) gl.deleteTexture(this.overviewTex);
    if (this.worldProg) gl.deleteProgram(this.worldProg);
    if (this.instProg) gl.deleteProgram(this.instProg);
    if (this.worldVao) gl.deleteVertexArray(this.worldVao);
    if (this.ballVao) gl.deleteVertexArray(this.ballVao);
    if (this.particleVao) gl.deleteVertexArray(this.particleVao);
    if (this.glintVao) gl.deleteVertexArray(this.glintVao);
    if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
    if (this.ballVbo) gl.deleteBuffer(this.ballVbo);
    if (this.particleVbo) gl.deleteBuffer(this.particleVbo);
    if (this.glintVbo) gl.deleteBuffer(this.glintVbo);
  }
}
