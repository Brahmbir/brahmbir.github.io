import type { Flock } from "./Flock";

/**
 * Debug overlay for the flock. It lives on its own canvas (so the blur/opacity
 * of the main canvas don't touch it) and exists ONLY while enabled:
 * BoidSimulation.setDebug(false) removes the canvas and the listener, and the
 * simulation does no debug work at all.
 *
 *   blue    bird flying free
 *   green   bird in a formation (orbiting its dot)
 *   orange  panicked bird (falcon ripple)
 *   red     the predator
 *
 * Circle radius = half the separation distance (two circles touching means the
 * separation rule is active between those birds); the line is the heading,
 * longer when the bird is faster.
 */

export interface DebugOptions {
  /** text panel, top-left */
  hud?: boolean;
  /** circle + heading line for every bird and the predator */
  birds?: boolean;
  /** predator fear radius and its target / pointer line */
  radii?: boolean;
  /** hover a bird: its 7 neighbours, its formation dot and a detail box */
  inspect?: boolean;
}

export interface DebugStats {
  tier: string;
  fps: number;
  costMs: number;
  maxCount: number;
  quality: number;
  simHz: number;
  step: number;
  stride: number;
  scale: number;
}

const BLUE = "#4da3ff";
const GREEN = "#3ddc84";
const ORANGE = "#ffa94d";
const RED = "#ff3b3b";
const TAU = Math.PI * 2;
const FONT = "11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export class FlockDebugOverlay {
  private readonly host: HTMLCanvasElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private opts: Required<DebugOptions>;
  private dpr = 1;
  private mx = -1e9;
  private my = -1e9;

  constructor(host: HTMLCanvasElement, opts: DebugOptions = {}) {
    this.host = host;
    this.opts = { hud: true, birds: true, radii: true, inspect: true, ...opts };

    const c = document.createElement("canvas");
    c.setAttribute("aria-hidden", "true");
    c.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;z-index:20;pointer-events:none;";
    (host.parentElement ?? document.body).insertBefore(c, host.nextSibling);
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("2D canvas not available");
    this.canvas = c;
    this.ctx = ctx;

    this.resize(host.clientWidth, host.clientHeight);
    window.addEventListener("pointermove", this.onMove, { passive: true });
  }

  setOptions(o: DebugOptions) {
    this.opts = { ...this.opts, ...o };
  }

  resize(cssW: number, cssH: number) {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.max(1, Math.round(cssW * this.dpr));
    this.canvas.height = Math.max(1, Math.round(cssH * this.dpr));
  }

  destroy() {
    window.removeEventListener("pointermove", this.onMove);
    this.canvas.remove();
  }

  private onMove = (e: PointerEvent) => {
    this.mx = e.clientX;
    this.my = e.clientY;
  };

  draw(f: Flock, alpha: number, st: DebugStats) {
    const ctx = this.ctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    const sx = cw / f.width;
    const sy = ch / f.height;
    const n = f.n;
    const u = f.u;
    const r = f.sepRadius * u * 0.5;
    const hw = f.width * 0.5;
    const hh = f.height * 0.5;
    const lw = (1.25 * this.dpr) / sx; // ~1.25 css px, in canvas px
    const maxV = f.maxSpeed * u;
    const { x, y, px, py, vx, vy, panic } = f;

    // ------------------------------------------------ birds (flock space)
    let panicked = 0;
    if (this.opts.birds) {
      ctx.setTransform(sx, 0, 0, sy, 0, 0);
      ctx.lineWidth = lw;
      const free = new Path2D();
      const form = new Path2D();
      const pan = new Path2D();
      for (let i = 0; i < n; i++) {
        let X = x[i];
        let Y = y[i];
        const dx = X - px[i];
        const dy = Y - py[i];
        if (dx < hw && dx > -hw && dy < hh && dy > -hh) {
          X = px[i] + dx * alpha;
          Y = py[i] + dy * alpha;
        }
        const sp = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]) || 1;
        const len = r * (1 + 1.5 * Math.min(1.3, sp / maxV));
        let path: Path2D;
        if (panic[i] > 0.1) {
          panicked++;
          path = pan;
        } else path = f.isInFormation(i) ? form : free;
        path.moveTo(X + r, Y);
        path.arc(X, Y, r, 0, TAU);
        path.moveTo(X, Y);
        path.lineTo(X + (vx[i] / sp) * len, Y + (vy[i] / sp) * len);
      }
      ctx.strokeStyle = BLUE;
      ctx.stroke(free);
      ctx.strokeStyle = GREEN;
      ctx.stroke(form);
      ctx.strokeStyle = ORANGE;
      ctx.stroke(pan);
    } else if (this.opts.hud) {
      for (let i = 0; i < n; i++) if (panic[i] > 0.1) panicked++;
    }

    // ------------------------------------------------ predator
    const fa = f.falcon;
    if (fa.active && (this.opts.birds || this.opts.radii)) {
      ctx.setTransform(sx, 0, 0, sy, 0, 0);
      ctx.lineWidth = lw;
      // draw one tick behind like the birds (sim position is the newest tick)
      const fx = fa.x - fa.vx * st.step * (1 - alpha);
      const fy = fa.y - fa.vy * st.step * (1 - alpha);

      if (this.opts.radii) {
        ctx.strokeStyle = "rgba(255,59,59,0.45)";
        ctx.setLineDash([lw * 5, lw * 5]);
        ctx.beginPath();
        ctx.arc(fx, fy, f.falconRadius * u, 0, TAU);
        if (fa.mode === "dive" && fa.target < n) {
          ctx.moveTo(fx, fy);
          ctx.lineTo(x[fa.target], y[fa.target]);
        } else if (fa.mode === "chase") {
          ctx.moveTo(fx, fy);
          ctx.lineTo(fa.goalX, fa.goalY);
          ctx.moveTo(fa.goalX - r, fa.goalY);
          ctx.lineTo(fa.goalX + r, fa.goalY);
          ctx.moveTo(fa.goalX, fa.goalY - r);
          ctx.lineTo(fa.goalX, fa.goalY + r);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (this.opts.birds) {
        const R = r * 1.8;
        ctx.fillStyle = "rgba(255,59,59,0.3)";
        ctx.strokeStyle = RED;
        ctx.lineWidth = lw * 1.4;
        ctx.beginPath();
        ctx.arc(fx, fy, R, 0, TAU);
        ctx.fill();
        const sp = Math.hypot(fa.vx, fa.vy);
        if (sp > 0.05 * u) {
          ctx.moveTo(fx, fy);
          ctx.lineTo(fx + (fa.vx / sp) * R * 2.2, fy + (fa.vy / sp) * R * 2.2);
        }
        ctx.stroke();
      }
    }

    // ------------------------------------------------ hover inspect
    const rect = this.host.getBoundingClientRect();
    const cssX = this.mx - rect.left;
    const cssY = this.my - rect.top;
    let inspectLines: string[] | null = null;
    if (this.opts.inspect && n > 0 && cssX >= 0 && cssY >= 0 && cssX <= rect.width && cssY <= rect.height) {
      const idx = f.nearestBird((cssX * f.width) / rect.width, (cssY * f.height) / rect.height);
      if (idx >= 0) {
        const b = f.inspect(idx);
        ctx.setTransform(sx, 0, 0, sy, 0, 0);
        ctx.lineWidth = lw;
        ctx.strokeStyle = "rgba(255,255,255,0.6)";
        ctx.beginPath();
        for (const j of b.neighbors) {
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(x[j], y[j]); // (no wrap handling: debug only)
        }
        ctx.stroke();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = lw * 1.5;
        ctx.beginPath();
        ctx.arc(b.x, b.y, r * 1.5, 0, TAU);
        if (b.target) {
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.target.x, b.target.y);
        }
        ctx.stroke();
        const state = b.panic > 0.1 ? "panicked" : f.isInFormation(idx) ? "formation" : "flocking";
        inspectLines = [
          `bird #${b.index}  ${state}`,
          `pos     ${b.x.toFixed(0)}, ${b.y.toFixed(0)}`,
          `vel     ${b.vx.toFixed(0)}, ${b.vy.toFixed(0)}`,
          `speed   ${(b.speed / u).toFixed(1)} u/s  heading ${b.headingDeg.toFixed(0)}°`,
          `panic   ${b.panic.toFixed(2)}  neighbours ${b.neighbors.length}`,
          b.target ? `target  ${b.target.x.toFixed(0)}, ${b.target.y.toFixed(0)}` : "target  –",
        ];
      }
    }

    // ------------------------------------------------ text (screen space)
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.font = FONT;
    ctx.textBaseline = "top";
    if (this.opts.hud) this.drawHud(f, st, panicked);
    if (inspectLines) {
      this.drawBox(inspectLines, cssX + 14, cssY + 14, rect.width, rect.height);
    }
  }

  private drawHud(f: Flock, st: DebugStats, panicked: number) {
    const fa = f.falcon;
    const u = f.u;
    let falcon: string;
    if (fa.active && fa.mode === "chase") {
      falcon = `falcon  chase  pos ${fa.x.toFixed(0)},${fa.y.toFixed(0)}  goal ${fa.goalX.toFixed(0)},${fa.goalY.toFixed(0)}  speed ${(Math.hypot(fa.vx, fa.vy) / u).toFixed(1)}u/s`;
    } else if (fa.active) {
      falcon = `falcon  dive   pos ${fa.x.toFixed(0)},${fa.y.toFixed(0)}  speed ${(Math.hypot(fa.vx, fa.vy) / u).toFixed(1)}u/s  life ${fa.life.toFixed(1)}s  target #${fa.target}`;
    } else if (f.falconInterval) {
      falcon = `falcon  idle   next auto dive in ${Math.max(0, fa.cooldown).toFixed(1)}s`;
    } else {
      falcon = "falcon  idle   auto dives off";
    }
    const lines = [
      `FLOCK DEBUG   tier ${st.tier}   ${st.fps.toFixed(0)} fps   js ${st.costMs.toFixed(2)} ms/frame`,
      `birds ${f.n}/${st.maxCount} (quality ${(st.quality * 100).toFixed(0)}%)   sim ${st.simHz} Hz   nbr-stride ${st.stride}`,
      `world ${f.width}x${f.height}px (scale ${st.scale})   u = ${u.toFixed(2)}px   K = 7`,
      falcon,
      `panicked ${panicked}   formation ${(f.formationAmount * 100).toFixed(0)}%`,
    ];
    const w = this.drawBox(lines, 8, 8, Infinity, Infinity);

    // legend
    const ctx = this.ctx;
    let lx = 8 + 6;
    const ly = 8 + 6 + lines.length * 14 + 8;
    ctx.fillStyle = "rgba(0,0,0,0.7)";
    ctx.fillRect(8, ly - 4, w, 20);
    for (const [c, t] of [
      [BLUE, "free"],
      [GREEN, "formation"],
      [ORANGE, "panicked"],
      [RED, "predator"],
    ] as const) {
      ctx.fillStyle = c;
      ctx.fillText("●", lx, ly);
      ctx.fillStyle = "#fff";
      ctx.fillText(t, lx + 12, ly);
      lx += 12 + ctx.measureText(t).width + 12;
    }
  }

  /** Dark box with lines of text; returns its width. */
  private drawBox(lines: string[], x: number, y: number, maxW: number, maxH: number) {
    const ctx = this.ctx;
    let w = 0;
    for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
    w += 12;
    const h = lines.length * 14 + 8;
    if (x + w > maxW) x = Math.max(0, maxW - w - 4);
    if (y + h > maxH) y = Math.max(0, maxH - h - 4);
    ctx.fillStyle = "rgba(0,0,0,0.7)";
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = "#fff";
    lines.forEach((l, i) => ctx.fillText(l, x + 6, y + 4 + i * 14));
    return w;
  }
}
