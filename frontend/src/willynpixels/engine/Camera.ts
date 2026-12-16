import { WORLD_SIZE } from './types';

export class Camera {
  // Camera center in world pixel coordinates
  x = WORLD_SIZE * 0.5;
  y = WORLD_SIZE * 0.5;
  // Screen CSS pixels per 1 world pixel
  zoom = 3.2;
  targetZoom = 3.2;

  viewportW = 1280;
  viewportH = 720;

  readonly maxZoom = 16;

  get minZoom(): number {
    const minDim = Math.max(200, Math.min(this.viewportW, this.viewportH));
    return Math.max(0.14, (minDim * 0.9) / WORLD_SIZE);
  }

  setViewport(w: number, h: number): void {
    this.viewportW = Math.max(1, w);
    this.viewportH = Math.max(1, h);
    this.zoom = this.clampZoom(this.zoom);
    this.targetZoom = this.clampZoom(this.targetZoom);
  }

  clampZoom(z: number): number {
    return Math.max(this.minZoom, Math.min(this.maxZoom, z));
  }

  clampPosition(): void {
    const margin = 120;
    this.x = Math.max(-margin, Math.min(WORLD_SIZE + margin, this.x));
    this.y = Math.max(-margin, Math.min(WORLD_SIZE + margin, this.y));
  }

  screenToWorld(sx: number, sy: number): [number, number] {
    const wx = this.x + (sx - this.viewportW * 0.5) / this.zoom;
    const wy = this.y + (sy - this.viewportH * 0.5) / this.zoom;
    return [wx, wy];
  }

  worldToScreen(wx: number, wy: number): [number, number] {
    const sx = (wx - this.x) * this.zoom + this.viewportW * 0.5;
    const sy = (wy - this.y) * this.zoom + this.viewportH * 0.5;
    return [sx, sy];
  }

  zoomAtScreenPoint(factor: number, sx: number, sy: number): void {
    const [wxBefore, wyBefore] = this.screenToWorld(sx, sy);
    this.zoom = this.clampZoom(this.zoom * factor);
    this.targetZoom = this.zoom;
    this.x = wxBefore - (sx - this.viewportW * 0.5) / this.zoom;
    this.y = wyBefore - (sy - this.viewportH * 0.5) / this.zoom;
    this.clampPosition();
  }

  panByScreenDelta(dx: number, dy: number): void {
    this.x -= dx / this.zoom;
    this.y -= dy / this.zoom;
    this.clampPosition();
  }

  resetToCenter(): void {
    this.x = WORLD_SIZE * 0.5;
    this.y = WORLD_SIZE * 0.5;
    this.zoom = 3.2;
    this.targetZoom = 3.2;
  }

  fitWholeWorld(): void {
    this.x = WORLD_SIZE * 0.5;
    this.y = WORLD_SIZE * 0.5;
    this.zoom = this.minZoom;
    this.targetZoom = this.minZoom;
  }
}
