import type { ReactElement } from "react";
import { FaLocationArrow } from "react-icons/fa6";
import { Flock } from "./Flock";
import {
  FlockDebugOverlay,
  type DebugOptions,
  type DebugStats,
} from "./FlockDebug";
import {
  attachFalconInteraction,
  type InteractionOptions,
} from "./interaction";

/**
 * Canvas renderer + loop around <Flock>.
 */

export type Tier = "low" | "mid" | "high";

interface TierConfig {
  /** backing-canvas resolution relative to CSS size */
  scale: number;
  /** birds per CSS px of sqrt(width*height) */
  density: number;
  simHz: number;
  /** 0 = every display frame */
  renderFps: number;
  /** neighbour-list refresh stride (1 = every bird every tick) */
  stride: number;
  /** heading steps in the sprite atlas */
  angles: number;
  /** soft per-frame JS budget in ms for the governor */
  budgetMs: number;
}

const TIERS: Record<Tier, TierConfig> = {
  low: {
    scale: 0.4,
    density: 0.12,
    simHz: 20,
    renderFps: 30,
    stride: 3,
    angles: 16,
    budgetMs: 2.5,
  },
  mid: {
    scale: 0.5,
    density: 0.2,
    simHz: 30,
    renderFps: 0,
    stride: 2,
    angles: 32,
    budgetMs: 3,
  },
  high: {
    scale: 0.6,
    density: 0.28,
    simHz: 60,
    renderFps: 0,
    stride: 1,
    angles: 48,
    budgetMs: 3.5,
  },
};

const COLORS = [
  "#8be9fd",
  "#50fa7b",
  "#ffb86c",
  "#ff79c6",
  "#bd93f9",
  "#ff5555",
  "#f1fa8c",
];
const GLYPH_CSS_PX = 16;
const MAX_BIRDS = 720;
const MIN_QUALITY = 0.4;

export function detectTier(): Tier {
  const q = new URLSearchParams(window.location.search).get("flock");
  if (q === "low" || q === "mid" || q === "high") return q;

  const nav = navigator as Navigator & { deviceMemory?: number };
  const cores = nav.hardwareConcurrency || 4;
  const mem = nav.deviceMemory ?? 4;
  const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;

  if (mem <= 2 || cores <= 2 || (coarse && cores <= 4)) return "low";
  if (cores >= 8 && mem >= 8 && !coarse) return "high";
  return "mid";
}

export interface BoidSimulationOptions {
  tier?: Tier;
  /** override the backing-canvas scale of the tier */
  scale?: number;
  /** automatic falcon dives (default true) */
  falcon?: boolean;
  /** let the governor change the bird count at runtime (default true) */
  adaptive?: boolean;
  /** start with the debug overlay on (also: add ?flockDebug to the URL) */
  debug?: boolean | DebugOptions;
}

export default class BoidSimulation {
  readonly flock: Flock;
  readonly tier: Tier;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cfg: TierConfig;
  private readonly scale: number;
  private readonly adaptive: boolean;
  private readonly step: number;
  private readonly minFrameMs: number;

  private atlas: HTMLCanvasElement;
  private spriteSize = 0;

  private maxCount = 0;
  private quality = 1;

  // loop
  private raf = 0;
  private wantRun = false;
  private hidden = false;
  private inView = true;
  private reduced = false;
  private last = 0;
  private acc = 0;

  // governor
  private emaCost = 0;
  private emaFrame = 16.7;
  private refMs = 16.7;
  private lastAdjust = 0;
  private lastDecrease = 0;

  private readonly ro: ResizeObserver;
  private readonly io: IntersectionObserver | null;

  // opt-in tooling
  private debug: FlockDebugOverlay | null = null;
  private detachInteraction: (() => void) | null = null;
  private readonly debugStats: DebugStats;

  constructor(canvas: HTMLCanvasElement, opts: BoidSimulationOptions = {}) {
    this.canvas = canvas;
    this.tier = opts.tier ?? detectTier();
    this.cfg = TIERS[this.tier];
    this.scale = opts.scale ?? this.cfg.scale;
    this.adaptive = opts.adaptive ?? true;
    this.step = 1 / this.cfg.simHz;
    this.minFrameMs = this.cfg.renderFps > 0 ? 1000 / this.cfg.renderFps : 0;
    this.reduced =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    // NB: no `willReadFrequently` — it forces a CPU-backed canvas.
    const ctx = canvas.getContext("2d", { desynchronized: true });
    if (!ctx) throw new Error("2D canvas not available");
    this.ctx = ctx;

    const glyphPx = Math.max(8, Math.round(GLYPH_CSS_PX * this.scale));
    const { atlas, size } = buildAtlas(COLORS, this.cfg.angles, glyphPx);
    this.atlas = atlas;
    this.spriteSize = size;

    this.flock = new Flock({
      capacity: MAX_BIRDS,
      colorCount: COLORS.length,
      neighborStride: this.cfg.stride,
    });
    if (opts.falcon === false) this.flock.falconInterval = null;

    this.debugStats = {
      tier: this.tier,
      fps: 0,
      costMs: 0,
      maxCount: 0,
      quality: 1,
      simHz: this.cfg.simHz,
      step: this.step,
      stride: this.cfg.stride,
      scale: this.scale,
    };

    this.resize(canvas.clientWidth || 300, canvas.clientHeight || 150);

    this.ro = new ResizeObserver(([entry]) => {
      if (entry) this.resize(entry.contentRect.width, entry.contentRect.height);
    });
    this.ro.observe(canvas);

    this.io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([e]) => {
            this.inView = e.isIntersecting;
            this.syncLoop();
          })
        : null;
    this.io?.observe(canvas);

    document.addEventListener("visibilitychange", this.onVisibility);

    const dbg =
      opts.debug ??
      new URLSearchParams(window.location.search).has("flockDebug");
    if (dbg) this.setDebug(dbg);
  }

  // ------------------------------------------------------------- public API

  start() {
    this.wantRun = true;
    if (this.reduced) {
      // honour prefers-reduced-motion: settle the flock and draw one still frame
      for (let i = 0; i < 90; i++) this.flock.step(this.step);
      this.draw(1);
      return;
    }
    this.syncLoop();
  }

  stop() {
    this.wantRun = false;
    this.syncLoop();
  }

  destroy() {
    this.disableInteraction();
    this.setDebug(false);
    this.stop();
    this.ro.disconnect();
    this.io?.disconnect();
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  // ---- predator (canvas px; use toCanvasCoords for pointer events) ----

  /** Dive at a random bird, or — with (x, y) — spawn there and dive at the nearest bird. 2.4 s. */
  triggerFalcon(x?: number, y?: number) {
    this.flock.triggerFalcon(x, y);
  }

  /** Predator follows (x, y); call on every pointer move. Stays until releaseFalcon(). */
  chaseFalcon(x: number, y: number) {
    this.flock.chaseFalcon(x, y);
  }

  /** Put the predator exactly at (x, y). */
  teleportFalcon(x: number, y: number) {
    this.flock.teleportFalcon(x, y);
  }

  /** Remove the predator. */
  releaseFalcon() {
    this.flock.releaseFalcon();
  }

  /** Client (pointer-event) coordinates -> canvas px, the unit every predator call uses. */
  toCanvasCoords(clientX: number, clientY: number) {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: (clientX - r.left) * (this.canvas.width / (r.width || 1)),
      y: (clientY - r.top) * (this.canvas.height / (r.height || 1)),
    };
  }

  /**
   * Built-in interaction: hold + drag with the mouse = predator chases the
   * pointer until release; tap on touch = one 2.4 s dive at the nearest bird.
   * See interaction.ts for the options. Removed again by disableInteraction()
   * or destroy().
   */
  enableInteraction(opts?: InteractionOptions) {
    this.disableInteraction();
    this.detachInteraction = attachFalconInteraction(this, opts);
  }

  disableInteraction() {
    this.detachInteraction?.();
    this.detachInteraction = null;
  }

  // ---- debug overlay ----

  /**
   * true / options = show it, false = remove it entirely. While off there is
   * no overlay canvas, no listener and no per-frame work.
   */
  setDebug(on: boolean | DebugOptions) {
    if (on === false) {
      this.debug?.destroy();
      this.debug = null;
      return;
    }
    const o = on === true ? {} : on;
    if (this.debug) this.debug.setOptions(o);
    else this.debug = new FlockDebugOverlay(this.canvas, o);
    if (!this.raf) this.draw(1); // paused / reduced-motion: show it once now
  }

  get debugEnabled() {
    return this.debug !== null;
  }

  /** See Flock.setFormation — flat [x,y,…] in formation space, or null to release. */
  setFormation(points: ArrayLike<number> | null) {
    this.flock.setFormation(points);
  }

  /** See Flock.recoil. */
  recoil(dx: number, dy: number) {
    this.flock.recoil(dx, dy);
  }

  /** Same knobs as the old setMagnitudes (multipliers, 1 = default). */
  setMagnitudes(separation: number, alignment: number, cohesion: number) {
    this.flock.weights = { separation, alignment, cohesion };
  }

  // ------------------------------------------------------------------ sizing

  private resize(cssW: number, cssH: number) {
    if (cssW < 1 || cssH < 1) return;
    const w = Math.max(32, Math.round(cssW * this.scale));
    const h = Math.max(32, Math.round(cssH * this.scale));
    // The canvas and the flock are sized independently. Comparing only against
    // the canvas was a bug: a canvas that already has the right size (React
    // StrictMode / hot reload re-mounting on the same element) skipped
    // flock.setSize(), leaving every bird in a 1x1 world drawn in the corner.
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; // also resets context state
      this.canvas.height = h;
    }
    this.ctx.imageSmoothingEnabled = false;
    if (this.flock.width !== w || this.flock.height !== h)
      this.flock.setSize(w, h);
    this.maxCount = Math.max(
      24,
      Math.min(
        MAX_BIRDS,
        Math.round(Math.sqrt(cssW * cssH) * this.cfg.density),
      ),
    );
    this.flock.setCount(Math.round(this.maxCount * this.quality));
    this.debug?.resize(cssW, cssH);
    if (this.reduced && this.wantRun) this.draw(1);
  }

  // -------------------------------------------------------------------- loop

  private onVisibility = () => {
    this.hidden = document.hidden;
    this.syncLoop();
  };

  private syncLoop() {
    const shouldRun =
      this.wantRun && !this.hidden && this.inView && !this.reduced;
    if (shouldRun && !this.raf) {
      this.last = performance.now();
      this.acc = 0;
      this.emaFrame = Math.max(this.refMs, this.minFrameMs);
      this.lastAdjust = this.last + 2000; // let the first frames settle
      this.raf = requestAnimationFrame(this.frame);
    } else if (!shouldRun && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);

    const sinceLast = now - this.last;
    if (sinceLast < this.minFrameMs - 1) return; // frame cap (low tier)
    this.last = now;
    this.acc += Math.min(sinceLast, 100) / 1000;

    const t0 = performance.now();
    let steps = 0;
    while (this.acc >= this.step && steps < 4) {
      this.flock.step(this.step);
      this.acc -= this.step;
      steps++;
    }
    if (steps === 4) this.acc = 0; // can't keep up: drop the backlog instead of spiralling
    this.draw(this.acc / this.step);

    this.govern(performance.now() - t0, sinceLast, now);
  };

  /** Adds / removes birds when frames get expensive or when there is plenty of headroom. */
  private govern(cost: number, frameMs: number, now: number) {
    this.emaCost += (cost - this.emaCost) * 0.1;
    this.emaFrame += (frameMs - this.emaFrame) * 0.1;
    if (frameMs > 6 && frameMs < this.refMs) this.refMs = frameMs; // learns the display refresh interval
    if (!this.adaptive || now - this.lastAdjust < 1000) return;
    this.lastAdjust = now;

    const budget = this.cfg.budgetMs;
    const expected = Math.max(this.minFrameMs, this.refMs);
    const slow = this.emaFrame > expected * 1.5;

    if (this.emaCost > budget || (slow && this.emaCost > budget * 0.4)) {
      this.quality = Math.max(MIN_QUALITY, this.quality * 0.85);
      this.lastDecrease = now;
      this.flock.setCount(Math.round(this.maxCount * this.quality));
    } else if (
      !slow &&
      this.emaCost < budget * 0.45 &&
      this.quality < 1 &&
      now - this.lastDecrease > 5000
    ) {
      this.quality = Math.min(1, this.quality * 1.1 + 0.02);
      this.flock.setCount(Math.round(this.maxCount * this.quality));
    }
  }

  // ------------------------------------------------------------------ render

  private draw(alpha: number) {
    const f = this.flock;
    const ctx = this.ctx;
    const n = f.n;
    const W = f.width;
    const H = f.height;
    const hw = W * 0.5;
    const hh = H * 0.5;
    const S = this.spriteSize;
    const half = S * 0.5;
    const atlas = this.atlas;
    const A = this.cfg.angles;
    const angK = A / (2 * Math.PI);
    const { x, y, px, py, vx, vy, color } = f;

    ctx.clearRect(0, 0, W, H);
    for (let i = 0; i < n; i++) {
      let X = x[i];
      let Y = y[i];
      const dx = X - px[i];
      const dy = Y - py[i];
      // interpolate between ticks, but not across a screen-edge wrap
      if (dx < hw && dx > -hw && dy < hh && dy > -hh) {
        X = px[i] + dx * alpha;
        Y = py[i] + dy * alpha;
      }
      let a = ((Math.atan2(vy[i], vx[i]) + Math.PI) * angK + 0.5) | 0;
      if (a >= A) a -= A;
      ctx.drawImage(
        atlas,
        a * S,
        color[i] * S,
        S,
        S,
        (X - half) | 0,
        (Y - half) | 0,
        S,
        S,
      );
    }

    if (this.debug) {
      const st = this.debugStats;
      st.fps = 1000 / Math.max(1, this.emaFrame);
      st.costMs = this.emaCost;
      st.maxCount = this.maxCount;
      st.quality = this.quality;
      this.debug.draw(f, alpha, st);
    }
  }
}

interface IconShape {
  paths: Path2D[];
  w: number;
  h: number;
}

/**
 * Reads the SVG path(s) and viewBox out of a react-icons component, so the
 * icon can be filled on a canvas without rendering any React/DOM.
 */
function iconShape(icon: (props: object) => unknown): IconShape {
  const root = icon({}) as ReactElement<{
    attr?: { viewBox?: string };
    children?: unknown;
  }>;
  const [, , w = 512, h = 512] = (root.props.attr?.viewBox ?? "0 0 512 512")
    .split(" ")
    .map(Number);
  const paths: Path2D[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const props = (node as ReactElement<{ d?: string; children?: unknown }>)
      .props;
    if (props?.d) paths.push(new Path2D(props.d));
    if (props?.children) walk(props.children);
  };
  walk(root.props.children);
  return { paths, w, h };
}

/** Pre-renders the icon for every colour x heading once. */
function buildAtlas(colors: string[], angles: number, glyphPx: number) {
  const size = Math.ceil(glyphPx * 1.5) + 2; // room for the rotated icon
  const atlas = document.createElement("canvas");
  atlas.width = size * angles;
  atlas.height = size * colors.length;
  const g = atlas.getContext("2d");
  if (!g) return { atlas, size };

  const icon = iconShape(FaLocationArrow);
  const k = glyphPx / Math.max(icon.w, icon.h);

  for (let c = 0; c < colors.length; c++) {
    g.fillStyle = colors[c];
    for (let a = 0; a < angles; a++) {
      const heading = (a / angles) * 2 * Math.PI - Math.PI;
      g.save();
      g.translate(a * size + size / 2, c * size + size / 2);
      g.rotate(heading + Math.PI / 4); // the arrow points up-right (-45°) at rotation 0
      g.scale(k, k);
      g.translate(-icon.w / 2, -icon.h / 2);
      for (const p of icon.paths) g.fill(p);
      g.restore();
    }
  }
  return { atlas, size };
}
