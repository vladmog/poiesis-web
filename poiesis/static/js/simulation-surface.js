const PEN_RADIUS_IN = .18;
const PEN_RADIUS_CAP_PX = 16;

// Preserve the pen's proportions while the bed fits, even on a large
// display. Beyond that, limit its footprint in CSS pixels at any density.
export function simulationPenScale(bed, viewport, matrix) {
  const bedRect = bed.getBoundingClientRect();
  const bedFit = Math.min(viewport.width / bedRect.width, viewport.height / bedRect.height);
  const penRadiusPx = PEN_RADIUS_IN * Math.hypot(matrix.a, matrix.b);
  return Math.min(1, Math.max(bedFit, PEN_RADIUS_CAP_PX / penRadiusPx));
}

// The visible bitmap always covers the viewport. Only the offscreen bitmap
// accumulates marks, so neither the pen nor a partial stroke can leave a trail.
export class SimulationSurface {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'simulation-layer simulation-overlay';
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Simulated plot progress');
    this.ink = document.createElement('canvas');
    this.buffer = this.ink.getContext('2d');
    this.screen = this.canvas.getContext('2d');
    this.crosshair = new Path2D(`M${-PEN_RADIUS_IN} 0H${PEN_RADIUS_IN}M0 ${-PEN_RADIUS_IN}V${PEN_RADIUS_IN}`);
    this.circle = new Path2D();
    this.circle.arc(0, 0, PEN_RADIUS_IN / 2, 0, 2 * Math.PI);
  }

  // Use the same machine-to-screen transform as the travel rectangle. This
  // includes the tile pose, camera rotation, and any viewport letterboxing.
  configure(stage) {
    const rect = this.canvas.getBoundingClientRect();
    const bed = stage.querySelector('.machine-bounds');
    const m = bed?.getScreenCTM();
    if (!m || !rect.width || !rect.height) return false;
    this.penScale = simulationPenScale(bed, rect, m);
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    const sx = w / rect.width, sy = h / rect.height;
    const matrix = [m.a*sx, m.b*sy, m.c*sx, m.d*sy, (m.e-rect.x)*sx, (m.f-rect.y)*sy];
    const css = getComputedStyle(this.canvas);
    const color = css.getPropertyValue('--plot-ink').trim();
    const width = parseFloat(css.getPropertyValue('--ink-width')) || .012;
    this.guide = css.getPropertyValue('--guide').trim();
    this.sheet = css.getPropertyValue('--sheet').trim();
    const key = [w,h,...matrix,color,width].join('|');
    if (key === this.key) return false;
    this.key = key;
    this.matrix = matrix;
    this.color = color;
    this.width = width;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      for (const c of [this.canvas, this.ink]) { c.width = w; c.height = h; }
    }
    return true;
  }

  clearInk() {
    this.buffer.resetTransform();
    this.buffer.clearRect(0, 0, this.ink.width, this.ink.height);
  }

  strokeStyle(ctx) {
    ctx.setTransform(...this.matrix);
    ctx.lineCap = 'round';
    ctx.lineWidth = this.width;
    ctx.strokeStyle = this.color;
  }

  append(segments, start, end) {
    const ctx = this.buffer;
    this.strokeStyle(ctx);
    ctx.beginPath();
    for (let i = start; i < end; i++) {
      const {pen_up, from, to} = segments[i];
      if (pen_up || (from[0] === to[0] && from[1] === to[1])) continue;
      ctx.moveTo(...from);
      ctx.lineTo(...to);
    }
    ctx.stroke();
  }

  show(partialFrom, endpoint, position, penUp) {
    const ctx = this.screen;
    ctx.resetTransform();
    // Replace every pixel, including transparent pixels over the paper.
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(this.ink, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    this.strokeStyle(ctx);
    if (partialFrom) {
      ctx.beginPath();
      ctx.moveTo(...partialFrom);
      ctx.lineTo(...endpoint);
      ctx.stroke();
    }
    ctx.translate(...position);
    ctx.scale(this.penScale, this.penScale);
    ctx.lineCap = 'butt';
    ctx.lineWidth = .02;
    ctx.strokeStyle = penUp ? this.guide : this.color;
    ctx.stroke(this.crosshair);
    if (!penUp) {
      ctx.fillStyle = this.color;
      ctx.fill(this.circle);
      ctx.strokeStyle = this.sheet;
    }
    ctx.stroke(this.circle);
  }
}
