/**
 * Headless flock simulation (no DOM) — starling-murmuration style.
 *
 * Rules
 *  - cohesion / alignment / separation, driven by each bird's K=7 NEAREST
 *    neighbours (topological, not a fixed radius, so a stretched flock stays
 *    connected)
 *  - an invisible falcon (dive, or chase a pointer); panic spreads bird-to-bird as a ripple
 *  - optional formation: every bird orbits an assigned target dot (birds can't
 *    hover), and a "recoil" makes targets move with a per-bird delay so a wave
 *    travels through the shape
 *
 * Performance
 *  - struct-of-arrays in typed arrays, zero allocation inside step()
 *  - uniform grid for neighbour search (counting sort, rebuilt every tick)
 *  - neighbour lists are cached and refreshed in a staggered way
 *    (`neighborStride`); positions are always read live
 *  - the world is toroidal (wraps), like the original background
 *
 * Units: positions in canvas px. Speeds/accelerations are tuned in "u" units
 * where u = sqrt(width*height)/100, so behaviour looks the same at any size.
 */

export const K = 7;
const TAU = Math.PI * 2;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function morton(nx: number, ny: number): number {
  const spread = (v: number) => {
    v &= 0x3ff;
    v = (v | (v << 16)) & 0x030000ff;
    v = (v | (v << 8)) & 0x0300f00f;
    v = (v | (v << 4)) & 0x030c30c3;
    v = (v | (v << 2)) & 0x09249249;
    return v;
  };
  const cx = Math.max(0, Math.min(1023, (nx * 1024) | 0));
  const cy = Math.max(0, Math.min(1023, (ny * 1024) | 0));
  return spread(cx) | (spread(cy) << 1);
}

export interface FlockOptions {
  capacity: number;
  /** how many distinct colour ids birds get */
  colorCount?: number;
  /** refresh 1/stride of the neighbour lists each tick (1 = all, exact) */
  neighborStride?: number;
  seed?: number;
}

/**
 * The predator.
 *  - "dive":  autonomous 2.4 s pass at one bird (automatic, or triggerFalcon())
 *  - "chase": follows (goalX, goalY) with no time limit until releaseFalcon()
 */
export interface FalconState {
  active: boolean;
  mode: "dive" | "chase";
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** seconds left of a dive */
  life: number;
  /** seconds until the next automatic dive */
  cooldown: number;
  /** bird index a dive is homing on */
  target: number;
  /** pointer position a chase follows */
  goalX: number;
  goalY: number;
}

export class Flock {
  // ---------------------------------------------------------------- tuning
  cruise = 9; // u/s
  minSpeed = 5.5;
  maxSpeed = 12;
  maxAccel = 45; // u/s²
  cohesionK = 1.3; // 1/s²  (accel per px of offset to neighbour centroid)
  cohesionCap = 9; // u — pull saturates beyond this offset
  alignK = 4; // 1/s
  separationK = 45; // u/s²
  sepRadius = 2.4; // u
  wander = 2.5; // u/s²  small random steering
  /** u/s² — slow, periodic steering field so the flock keeps arcing, splitting
   *  and merging instead of settling into one straight line (0 = off) */
  flow = 3;
  /** user multipliers (the old setMagnitudes) */
  weights = { separation: 1, alignment: 1, cohesion: 1 };

  // falcon
  falconRadius = 15; // u
  falconSpeed = 34; // u/s
  /** [min,max] seconds between automatic dives, null = only triggerFalcon() */
  falconInterval: [number, number] | null = [7, 14];

  // formation
  orbitRadius = 1.6; // u
  orbitSpeed = 7; // u/s

  // ----------------------------------------------------------------- state
  readonly capacity: number;
  n = 0;
  width = 1;
  height = 1;
  u = 1;

  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  /** previous-tick positions, for render interpolation */
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly color: Uint8Array;
  readonly panic: Float32Array;

  readonly falcon: FalconState = {
    active: false,
    mode: "dive",
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    life: 0,
    cooldown: 3,
    target: 0,
    goalX: 0,
    goalY: 0,
  };

  neighborStride: number;

  private colorCount: number;
  private rnd: () => number;
  private tickCount = 0;
  private time = 0;
  private needFullRefresh = true;

  private nbr: Uint16Array;
  private nbrN: Uint8Array;
  private panicNext: Float32Array;
  private anyPanic = false;

  // grid
  private cols = 1;
  private rows = 1;
  private cellW = 1;
  private cellH = 1;
  private cellStart = new Int32Array(2);
  private cellItems: Uint16Array;
  private cellOf: Int32Array;
  private readonly bestD = new Float32Array(K);
  private readonly bestI = new Int32Array(K);

  // formation
  private formation: Float32Array | null = null; // flat [x,y,...], 1 = min(W,H), origin = centre
  private formBlend = 0;
  private readonly tx: Float32Array;
  private readonly ty: Float32Array;
  private readonly hasTarget: Uint8Array;
  private readonly delaySec: Float32Array;
  private static readonly HIST = 48;
  private readonly histX = new Float32Array(Flock.HIST);
  private readonly histY = new Float32Array(Flock.HIST);
  private histHead = 0;
  private readonly off = { x: 0, y: 0, vx: 0, vy: 0 };

  constructor(opts: FlockOptions) {
    const c = Math.min(opts.capacity, 65000);
    this.capacity = c;
    this.colorCount = opts.colorCount ?? 7;
    this.neighborStride = Math.max(1, opts.neighborStride ?? 1);
    this.rnd = mulberry32(opts.seed ?? (Math.random() * 2 ** 32) >>> 0);

    this.x = new Float32Array(c);
    this.y = new Float32Array(c);
    this.vx = new Float32Array(c);
    this.vy = new Float32Array(c);
    this.px = new Float32Array(c);
    this.py = new Float32Array(c);
    this.color = new Uint8Array(c);
    this.panic = new Float32Array(c);
    this.panicNext = new Float32Array(c);
    this.nbr = new Uint16Array(c * K);
    this.nbrN = new Uint8Array(c);
    this.cellItems = new Uint16Array(c);
    this.cellOf = new Int32Array(c);
    this.tx = new Float32Array(c);
    this.ty = new Float32Array(c);
    this.hasTarget = new Uint8Array(c);
    this.delaySec = new Float32Array(c);
  }

  // ------------------------------------------------------------ public API

  /**
   * (Re)size the world. Existing birds keep their relative position — also
   * birds created before the first call, which then spread over the real world.
   */
  setSize(w: number, h: number) {
    w = Math.max(8, w);
    h = Math.max(8, h);
    if (this.n > 0) {
      const sx = w / this.width;
      const sy = h / this.height;
      for (let i = 0; i < this.n; i++) {
        this.x[i] *= sx;
        this.y[i] *= sy;
        this.px[i] *= sx;
        this.py[i] *= sy;
      }
    }
    this.width = w;
    this.height = h;
    this.u = Math.sqrt(w * h) / 100;
    this.layoutFormation();
  }

  /** Grow or shrink the number of active birds (new birds spawn inside the flock). */
  setCount(count: number) {
    count = Math.max(0, Math.min(this.capacity, Math.round(count)));
    const old = this.n;
    const u = this.u;
    for (let i = old; i < count; i++) {
      if (old > 0) {
        const j = (this.rnd() * old) | 0;
        this.x[i] = this.wrapX(this.x[j] + (this.rnd() - 0.5) * u * 2);
        this.y[i] = this.wrapY(this.y[j] + (this.rnd() - 0.5) * u * 2);
        this.vx[i] = this.vx[j];
        this.vy[i] = this.vy[j];
      } else {
        const a = this.rnd() * TAU;
        const s = this.cruise * u;
        this.x[i] = this.rnd() * this.width;
        this.y[i] = this.rnd() * this.height;
        this.vx[i] = Math.cos(a) * s;
        this.vy[i] = Math.sin(a) * s;
      }
      this.px[i] = this.x[i];
      this.py[i] = this.y[i];
      this.color[i] = (this.rnd() * this.colorCount) | 0;
      this.panic[i] = 0;
    }
    this.n = count;
    this.needFullRefresh = true;
    if (this.formation) this.layoutFormation();
  }

  // ------------------------------------------------------- predator API
  // All coordinates are canvas px (see BoidSimulation.toCanvasCoords).

  /**
   * Send the falcon through the flock for 2.4 s. Without arguments it comes in
   * from a random direction at a random bird; with (x, y) it spawns there and
   * goes for the bird nearest to that point. Does nothing while a chase is on.
   */
  triggerFalcon(x?: number, y?: number) {
    const f = this.falcon;
    if (this.n === 0 || (f.active && f.mode === "chase")) return;

    let t: number;
    let sx: number;
    let sy: number;
    if (x === undefined || y === undefined) {
      t = (this.rnd() * this.n) | 0;
      const ang = this.rnd() * TAU;
      const dist = 0.4 * Math.min(this.width, this.height);
      sx = this.wrapX(this.x[t] + Math.cos(ang) * dist);
      sy = this.wrapY(this.y[t] + Math.sin(ang) * dist);
    } else {
      t = this.nearestBird(x, y);
      sx = this.wrapX(x);
      sy = this.wrapY(y);
    }

    let dx = this.x[t] - sx;
    let dy = this.y[t] - sy;
    if (dx > this.width * 0.5) dx -= this.width;
    else if (dx < -this.width * 0.5) dx += this.width;
    if (dy > this.height * 0.5) dy -= this.height;
    else if (dy < -this.height * 0.5) dy += this.height;
    let d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1e-3) {
      const a = this.rnd() * TAU;
      dx = Math.cos(a);
      dy = Math.sin(a);
      d = 1;
    }
    const speed = this.falconSpeed * this.u;

    f.mode = "dive";
    f.target = t;
    f.x = sx;
    f.y = sy;
    f.vx = (dx / d) * speed;
    f.vy = (dy / d) * speed;
    f.life = 2.4;
    f.active = true;
    this.anyPanic = true;
  }

  /**
   * Predator follows (x, y) — call it on every pointer move. The first call
   * spawns it at that point; it then flies after the point at falconSpeed and
   * stays until releaseFalcon().
   */
  chaseFalcon(x: number, y: number) {
    const f = this.falcon;
    f.goalX = Math.max(0, Math.min(this.width, x));
    f.goalY = Math.max(0, Math.min(this.height, y));
    if (!f.active || f.mode !== "chase") {
      f.mode = "chase";
      f.x = f.goalX;
      f.y = f.goalY;
      f.vx = 0;
      f.vy = 0;
      f.active = true;
    }
    this.anyPanic = true;
  }

  /**
   * Put the predator exactly at (x, y). If none is active it appears there and
   * waits (chase mode); a diving falcon keeps diving from the new position.
   */
  teleportFalcon(x: number, y: number) {
    const f = this.falcon;
    f.x = this.wrapX(x);
    f.y = this.wrapY(y);
    f.goalX = f.x;
    f.goalY = f.y;
    if (!f.active) {
      f.mode = "chase";
      f.vx = 0;
      f.vy = 0;
      f.active = true;
    }
    this.anyPanic = true;
  }

  /** Remove the predator. Panic already in the flock fades out on its own. */
  releaseFalcon() {
    const f = this.falcon;
    f.active = false;
    f.vx = 0;
    f.vy = 0;
    if (this.falconInterval)
      f.cooldown = Math.max(f.cooldown, this.falconInterval[0]);
  }

  /** Index of the bird closest to (x, y) (toroidal), or -1 when there are none. */
  nearestBird(x: number, y: number): number {
    const { n, width: W, height: H } = this;
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      let dx = Math.abs(this.x[i] - x);
      let dy = Math.abs(this.y[i] - y);
      if (dx > W * 0.5) dx = W - dx;
      if (dy > H * 0.5) dy = H - dy;
      const d = dx * dx + dy * dy;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** True if bird i currently has a formation target and the formation is active. */
  isInFormation(i: number) {
    return this.hasTarget[i] === 1 && this.formBlend > 0.05;
  }

  /** 0..1 — how far the flock has blended into a formation. */
  get formationAmount() {
    return this.formBlend;
  }

  /** Snapshot of one bird for tooling / the debug overlay (allocates — not for hot paths). */
  inspect(i: number) {
    const cnt = this.nbrN[i];
    const neighbors: number[] = [];
    for (let k = 0; k < cnt; k++) neighbors.push(this.nbr[i * K + k]);
    const speed = Math.hypot(this.vx[i], this.vy[i]);
    return {
      index: i,
      x: this.x[i],
      y: this.y[i],
      vx: this.vx[i],
      vy: this.vy[i],
      speed,
      headingDeg: (Math.atan2(this.vy[i], this.vx[i]) * 180) / Math.PI,
      panic: this.panic[i],
      color: this.color[i],
      neighbors,
      target:
        this.hasTarget[i] === 1 && this.formation
          ? { x: this.tx[i], y: this.ty[i] }
          : null,
    };
  }

  /**
   * Make the birds form a shape. `points` is a flat [x0,y0,x1,y1,…] list in
   * formation space (origin = canvas centre, 1 = min(width,height)); pass null
   * to release the flock. Each bird gets one target dot and orbits it.
   */
  setFormation(points: ArrayLike<number> | null) {
    this.formation =
      points && points.length >= 2 ? Float32Array.from(points) : null;
    if (!this.formation) this.hasTarget.fill(0);
    else this.layoutFormation();
  }

  /**
   * Pull the formation's target dots by (dx,dy) (formation-space units) and let
   * them spring back. Birds react with a delay that grows with distance from
   * the leading edge, so the kick sweeps through the shape as a wave.
   */
  recoil(dx: number, dy: number, maxDelaySec = 0.45) {
    if (!this.formation) return;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < this.n; i++) {
      if (!this.hasTarget[i]) continue;
      const p = this.tx[i] * ux + this.ty[i] * uy;
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    const range = hi - lo || 1;
    for (let i = 0; i < this.n; i++) {
      this.delaySec[i] = this.hasTarget[i]
        ? ((hi - (this.tx[i] * ux + this.ty[i] * uy)) / range) * maxDelaySec
        : 0;
    }
    const s = Math.min(this.width, this.height);
    this.off.x = dx * s;
    this.off.y = dy * s;
    this.off.vx = 0;
    this.off.vy = 0;
  }

  // ------------------------------------------------------------------ step

  step(dt: number) {
    const n = this.n;
    if (n === 0) return;
    this.tickCount++;
    this.time += dt;

    this.px.set(this.x.subarray(0, n));
    this.py.set(this.y.subarray(0, n));

    this.buildGrid();
    this.refreshNeighbors();
    this.stepFalcon(dt);
    this.stepOffsetSpring(dt);
    this.propagatePanic(dt);

    const W = this.width;
    const H = this.height;
    const hw = W * 0.5;
    const hh = H * 0.5;
    const u = this.u;
    const { x, y, vx, vy, nbr, nbrN, panic } = this;
    const wS = this.weights.separation;
    const wA = this.weights.alignment;
    const wC = this.weights.cohesion;
    const sepR = this.sepRadius * u;
    const capPx = this.cohesionCap * u;
    const capPx2 = capPx * capPx;
    const f = this.falcon;
    const rnd = this.rnd;

    // formation easing
    const target = this.formation ? 1 : 0;
    this.formBlend += (target - this.formBlend) * Math.min(1, dt * 1.5);
    if (this.formBlend < 0.002 && !this.formation) this.formBlend = 0;
    const fb = this.formBlend;

    // delayed formation offset (recoil) lookup helpers
    const HIST = Flock.HIST;
    this.histHead = (this.histHead + 1) % HIST;
    this.histX[this.histHead] = this.off.x;
    this.histY[this.histHead] = this.off.y;

    const orbitR = this.orbitRadius * u;
    const orbitV = this.orbitSpeed * u;
    const flowA = this.flow * u;
    const fkx = TAU / W;
    const fky = TAU / H;
    const fph1 = this.time * 0.31;
    const fph2 = this.time * 0.23 + 1.3;

    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = y[i];
      let vxi = vx[i];
      let vyi = vy[i];
      const p = panic[i];
      const inForm = fb > 0 && this.hasTarget[i] === 1;
      const flockW = inForm ? 1 - 0.9 * fb : 1;
      const sepW = inForm ? 1 - 0.5 * fb : 1;

      let ax = 0;
      let ay = 0;

      // ---- the three rules over the cached 7 nearest neighbours
      const cnt = nbrN[i];
      if (cnt > 0) {
        const base = i * K;
        let sdx = 0;
        let sdy = 0;
        let svx = 0;
        let svy = 0;
        let sepx = 0;
        let sepy = 0;
        for (let k = 0; k < cnt; k++) {
          const j = nbr[base + k];
          let dx = x[j] - xi;
          let dy = y[j] - yi;
          if (dx > hw) dx -= W;
          else if (dx < -hw) dx += W;
          if (dy > hh) dy -= H;
          else if (dy < -hh) dy += H;
          sdx += dx;
          sdy += dy;
          svx += vx[j];
          svy += vy[j];
          const d2 = dx * dx + dy * dy;
          if (d2 < sepR * sepR && d2 > 1e-6) {
            const d = Math.sqrt(d2);
            const w = (sepR - d) / (sepR * d);
            sepx -= dx * w;
            sepy -= dy * w;
          }
        }
        const inv = 1 / cnt;
        let cx = sdx * inv;
        let cy = sdy * inv;
        const c2 = cx * cx + cy * cy;
        if (c2 > capPx2) {
          const s = capPx / Math.sqrt(c2);
          cx *= s;
          cy *= s;
        }
        const kc = this.cohesionK * wC * flockW;
        const ka = this.alignK * wA * flockW * (1 + 2 * p);
        const ks = this.separationK * u * wS * sepW;
        ax += cx * kc + (svx * inv - vxi) * ka + sepx * ks;
        ay += cy * kc + (svy * inv - vyi) * ka + sepy * ks;
      }

      // ---- keep moving: relax speed towards cruise (birds can't hover)
      let sp = Math.sqrt(vxi * vxi + vyi * vyi);
      if (sp > 1e-4 && !inForm) {
        const a = (this.cruise * u - sp) * 1.5;
        ax += (vxi / sp) * a;
        ay += (vyi / sp) * a;
      }

      // ---- wander + slow flow field (periodic, so it is seamless on the torus)
      ax += (rnd() - 0.5) * 2 * this.wander * u;
      ay += (rnd() - 0.5) * 2 * this.wander * u;
      if (flowA > 0) {
        const th =
          1.6 * Math.sin(fkx * xi + fph1) + 1.6 * Math.cos(fky * yi - fph2);
        const fa = flowA * flockW;
        ax += Math.cos(th) * fa;
        ay += Math.sin(th) * fa;
      }

      // ---- falcon flee (direct fear + ripple panic both push away from it)
      if (p > 0.02) {
        let dx = xi - f.x;
        let dy = yi - f.y;
        if (dx > hw) dx -= W;
        else if (dx < -hw) dx += W;
        if (dy > hh) dy -= H;
        else if (dy < -hh) dy += H;
        const d = Math.sqrt(dx * dx + dy * dy) + 1e-3;
        const flee = p * p * 90 * u;
        ax += (dx / d) * flee;
        ay += (dy / d) * flee;
      }

      // ---- formation: seek far away, orbit the dot when close
      if (inForm) {
        let ox = 0;
        let oy = 0;
        const dsec = this.delaySec[i];
        if (dsec > 0) {
          const ticks = Math.min(HIST - 1, Math.round(dsec / dt));
          const idx = (this.histHead - ticks + HIST) % HIST;
          ox = this.histX[idx];
          oy = this.histY[idx];
        } else {
          ox = this.off.x;
          oy = this.off.y;
        }
        let dx = this.tx[i] + ox - xi;
        let dy = this.ty[i] + oy - yi;
        if (dx > hw) dx -= W;
        else if (dx < -hw) dx += W;
        if (dy > hh) dy -= H;
        else if (dy < -hh) dy += H;
        const d = Math.sqrt(dx * dx + dy * dy) + 1e-3;
        const dirx = dx / d;
        const diry = dy / d;
        const s = Math.max(0, Math.min(1, (d - 2 * orbitR) / (5 * orbitR)));

        // far: steer to full speed towards the dot
        const seekX = (dirx * this.maxSpeed * u - vxi) * 3;
        const seekY = (diry * this.maxSpeed * u - vyi) * 3;

        // near: centripetal pull ~ v²/R (stable lap around the dot), with a
        // small tangential bias so everyone circles the same way, and speed
        // held at orbit speed ("flapping hard enough to stay up")
        const ac = ((orbitV * orbitV) / orbitR) * Math.min(d / orbitR, 3);
        const spd = sp > 1e-4 ? sp : 1;
        const keep = (orbitV - sp) * 2;
        const orbX = dirx * ac - diry * ac * 0.25 + (vxi / spd) * keep;
        const orbY = diry * ac + dirx * ac * 0.25 + (vyi / spd) * keep;

        ax += (s * seekX + (1 - s) * orbX) * fb;
        ay += (s * seekY + (1 - s) * orbY) * fb;
      }

      // ---- clamp steering, integrate (semi-implicit Euler)
      const maxA = this.maxAccel * u * (1 + 2 * p) * (inForm ? 1.8 : 1);
      const a2 = ax * ax + ay * ay;
      if (a2 > maxA * maxA) {
        const s = maxA / Math.sqrt(a2);
        ax *= s;
        ay *= s;
      }
      vxi += ax * dt;
      vyi += ay * dt;

      sp = Math.sqrt(vxi * vxi + vyi * vyi);
      const hi = this.maxSpeed * u * (1 + 0.6 * p);
      const lo = (inForm ? this.orbitSpeed * 0.7 : this.minSpeed) * u;
      if (sp > hi) {
        const s = hi / sp;
        vxi *= s;
        vyi *= s;
      } else if (sp < lo) {
        if (sp < 1e-4) {
          const a = rnd() * TAU;
          vxi = Math.cos(a) * lo;
          vyi = Math.sin(a) * lo;
        } else {
          const s = lo / sp;
          vxi *= s;
          vyi *= s;
        }
      }
      vx[i] = vxi;
      vy[i] = vyi;

      let nx = xi + vxi * dt;
      let ny = yi + vyi * dt;
      if (nx < 0) nx += W;
      else if (nx >= W) nx -= W;
      if (ny < 0) ny += H;
      else if (ny >= H) ny -= H;
      x[i] = nx;
      y[i] = ny;
    }
  }

  // --------------------------------------------------------------- helpers

  private wrapX(v: number) {
    const W = this.width;
    return v < 0 ? v + W : v >= W ? v - W : v;
  }
  private wrapY(v: number) {
    const H = this.height;
    return v < 0 ? v + H : v >= H ? v - H : v;
  }

  private buildGrid() {
    const n = this.n;
    const W = this.width;
    const H = this.height;
    // ~2-3 birds per cell on average, never finer than a separation radius
    const cell = Math.max(
      Math.sqrt((W * H * 3) / n),
      this.sepRadius * this.u * 1.5,
    );
    const cols = Math.max(1, Math.floor(W / cell));
    const rows = Math.max(1, Math.floor(H / cell));
    this.cols = cols;
    this.rows = rows;
    this.cellW = W / cols;
    this.cellH = H / rows;
    const cells = cols * rows;
    if (this.cellStart.length < cells + 1)
      this.cellStart = new Int32Array(cells + 1);
    const start = this.cellStart;
    start.fill(0, 0, cells + 1);

    const { x, y, cellOf, cellItems } = this;
    const iw = 1 / this.cellW;
    const ih = 1 / this.cellH;
    for (let i = 0; i < n; i++) {
      let cx = (x[i] * iw) | 0;
      let cy = (y[i] * ih) | 0;
      if (cx >= cols) cx = cols - 1;
      if (cy >= rows) cy = rows - 1;
      const c = cy * cols + cx;
      cellOf[i] = c;
      start[c + 1]++;
    }
    for (let c = 0; c < cells; c++) start[c + 1] += start[c];
    // scatter indices into their cells using a per-cell write cursor
    const fill = this.cursor(cells);
    for (let c = 0; c < cells; c++) fill[c] = start[c];
    for (let i = 0; i < n; i++) cellItems[fill[cellOf[i]]++] = i;
  }

  private cursorBuf = new Int32Array(2);
  private cursor(cells: number) {
    if (this.cursorBuf.length < cells) this.cursorBuf = new Int32Array(cells);
    return this.cursorBuf;
  }

  private refreshNeighbors() {
    const n = this.n;
    if (this.needFullRefresh) {
      for (let i = 0; i < n; i++) this.knn(i);
      this.needFullRefresh = false;
      return;
    }
    const s = this.neighborStride;
    for (let i = this.tickCount % s; i < n; i += s) this.knn(i);
  }

  /** K nearest neighbours of bird i, via ring-by-ring grid search (toroidal). */
  private knn(i: number) {
    const { x, y, cols, rows, cellStart, cellItems, bestD, bestI } = this;
    const W = this.width;
    const H = this.height;
    const hw = W * 0.5;
    const hh = H * 0.5;
    const xi = x[i];
    const yi = y[i];
    let cx = (xi / this.cellW) | 0;
    let cy = (yi / this.cellH) | 0;
    if (cx >= cols) cx = cols - 1;
    if (cy >= rows) cy = rows - 1;
    const maxR = (Math.min(cols, rows) - 1) >> 1; // rings that never wrap onto themselves
    const minCell = Math.min(this.cellW, this.cellH);

    let cnt = 0;
    let exact = false;
    for (let r = 0; r <= maxR && !exact; r++) {
      for (let dy = -r; dy <= r; dy++) {
        let gy = cy + dy;
        if (gy < 0) gy += rows;
        else if (gy >= rows) gy -= rows;
        const step = dy === -r || dy === r ? 1 : 2 * r;
        for (let dx = -r; dx <= r; dx += step) {
          let gx = cx + dx;
          if (gx < 0) gx += cols;
          else if (gx >= cols) gx -= cols;
          const c = gy * cols + gx;
          for (let p = cellStart[c], e = cellStart[c + 1]; p < e; p++) {
            const j = cellItems[p];
            if (j === i) continue;
            let ddx = x[j] - xi;
            let ddy = y[j] - yi;
            if (ddx > hw) ddx -= W;
            else if (ddx < -hw) ddx += W;
            if (ddy > hh) ddy -= H;
            else if (ddy < -hh) ddy += H;
            const d2 = ddx * ddx + ddy * ddy;
            let pos: number;
            if (cnt < K) pos = cnt++;
            else if (d2 < bestD[K - 1]) pos = K - 1;
            else continue;
            while (pos > 0 && bestD[pos - 1] > d2) {
              bestD[pos] = bestD[pos - 1];
              bestI[pos] = bestI[pos - 1];
              pos--;
            }
            bestD[pos] = d2;
            bestI[pos] = j;
          }
        }
      }
      // everything not yet visited is further than r*minCell away
      if (cnt === K) {
        const g = r * minCell;
        if (bestD[K - 1] <= g * g) exact = true;
      }
    }

    if (!exact) {
      // tiny worlds / sparse outliers: brute force (rare, and n is small there)
      cnt = 0;
      const n = this.n;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        let ddx = x[j] - xi;
        let ddy = y[j] - yi;
        if (ddx > hw) ddx -= W;
        else if (ddx < -hw) ddx += W;
        if (ddy > hh) ddy -= H;
        else if (ddy < -hh) ddy += H;
        const d2 = ddx * ddx + ddy * ddy;
        let pos: number;
        if (cnt < K) pos = cnt++;
        else if (d2 < bestD[K - 1]) pos = K - 1;
        else continue;
        while (pos > 0 && bestD[pos - 1] > d2) {
          bestD[pos] = bestD[pos - 1];
          bestI[pos] = bestI[pos - 1];
          pos--;
        }
        bestD[pos] = d2;
        bestI[pos] = j;
      }
    }

    const base = i * K;
    for (let k = 0; k < cnt; k++) this.nbr[base + k] = bestI[k];
    this.nbrN[i] = cnt;
  }

  private stepFalcon(dt: number) {
    const f = this.falcon;
    if (!f.active) {
      if (this.falconInterval) {
        f.cooldown -= dt;
        if (f.cooldown <= 0) {
          this.triggerFalcon();
          const [a, b] = this.falconInterval;
          f.cooldown = a + this.rnd() * (b - a);
        }
      }
      return;
    }

    if (f.mode === "chase") {
      // follow the pointer; ease off when close so it doesn't jitter on it
      const dx = f.goalX - f.x;
      const dy = f.goalY - f.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const want = Math.min(this.falconSpeed * this.u, dist * 6);
      const k = Math.min(1, dt * 8);
      const tvx = dist > 1e-3 ? (dx / dist) * want : 0;
      const tvy = dist > 1e-3 ? (dy / dist) * want : 0;
      f.vx += (tvx - f.vx) * k;
      f.vy += (tvy - f.vy) * k;
      f.x = this.wrapX(f.x + f.vx * dt);
      f.y = this.wrapY(f.y + f.vy * dt);
      return;
    }

    const W = this.width;
    const H = this.height;
    const t = Math.min(f.target, this.n - 1);
    let dx = this.x[t] - f.x;
    let dy = this.y[t] - f.y;
    if (dx > W * 0.5) dx -= W;
    else if (dx < -W * 0.5) dx += W;
    if (dy > H * 0.5) dy -= H;
    else if (dy < -H * 0.5) dy += H;
    const dist = Math.sqrt(dx * dx + dy * dy);

    // home in on the target bird until it has been passed, then fly straight
    if (dx * f.vx + dy * f.vy > 0 && dist > 4 * this.u) {
      const ang = Math.atan2(f.vx * dy - f.vy * dx, f.vx * dx + f.vy * dy);
      const turn = Math.max(-1.6 * dt, Math.min(1.6 * dt, ang));
      const c = Math.cos(turn);
      const s = Math.sin(turn);
      const nvx = f.vx * c - f.vy * s;
      f.vy = f.vx * s + f.vy * c;
      f.vx = nvx;
    }
    f.x = this.wrapX(f.x + f.vx * dt);
    f.y = this.wrapY(f.y + f.vy * dt);
    f.life -= dt;
    if (f.life <= 0) f.active = false;
  }

  /** Spread panic neighbour-to-neighbour: a ripple that fades with each hop. */
  private propagatePanic(dt: number) {
    if (!this.anyPanic) return;
    const n = this.n;
    const { panic, panicNext, nbr, nbrN } = this;
    const f = this.falcon;
    const R = this.falconRadius * this.u;
    const R2 = R * R;
    const W = this.width;
    const H = this.height;
    const decay = Math.exp(-dt * 1.6);
    let any = false;

    for (let i = 0; i < n; i++) {
      let p = panic[i] * decay;

      const cnt = nbrN[i];
      const base = i * K;
      let m = 0;
      for (let k = 0; k < cnt; k++) {
        const pj = panic[nbr[base + k]];
        if (pj > m) m = pj;
      }
      if (m > 0.12) {
        const q = m * 0.82;
        if (q > p) p = q;
      }

      if (f.active) {
        let dx = this.x[i] - f.x;
        let dy = this.y[i] - f.y;
        if (dx > W * 0.5) dx -= W;
        else if (dx < -W * 0.5) dx += W;
        if (dy > H * 0.5) dy -= H;
        else if (dy < -H * 0.5) dy += H;
        const d2 = dx * dx + dy * dy;
        if (d2 < R2) {
          const q = 1 - (Math.sqrt(d2) / R) * 0.5;
          if (q > p) p = q;
        }
      }

      if (p < 0.01) p = 0;
      else any = true;
      panicNext[i] = p;
    }
    panic.set(panicNext.subarray(0, n));
    this.anyPanic = any || f.active;
  }

  private stepOffsetSpring(dt: number) {
    const o = this.off;
    if (o.x === 0 && o.y === 0 && o.vx === 0 && o.vy === 0) return;
    const w0 = 5; // rad/s — slow enough for ~1.4 s orbits to answer it
    const zeta = 0.3;
    o.vx += (-w0 * w0 * o.x - 2 * zeta * w0 * o.vx) * dt;
    o.vy += (-w0 * w0 * o.y - 2 * zeta * w0 * o.vy) * dt;
    o.x += o.vx * dt;
    o.y += o.vy * dt;
    if (
      Math.abs(o.x) + Math.abs(o.y) + Math.abs(o.vx) + Math.abs(o.vy) <
      0.01
    ) {
      o.x = o.y = o.vx = o.vy = 0;
    }
  }

  /**
   * Give every bird one target dot. Birds and dots are both sorted along a
   * Z-order curve and paired by rank, so neighbours get neighbouring dots and
   * the flock doesn't cross itself on the way in.
   */
  private layoutFormation() {
    const f = this.formation;
    const n = this.n;
    if (!f || n === 0) return;
    const m = f.length >> 1;
    const W = this.width;
    const H = this.height;
    const s = Math.min(W, H);

    const dotX = new Float32Array(m);
    const dotY = new Float32Array(m);
    const dotKey = new Uint32Array(m);
    for (let k = 0; k < m; k++) {
      dotX[k] = W * 0.5 + f[2 * k] * s;
      dotY[k] = H * 0.5 + f[2 * k + 1] * s;
      dotKey[k] = morton(dotX[k] / W, dotY[k] / H);
    }
    const dots = Array.from({ length: m }, (_, k) => k).sort(
      (a, b) => dotKey[a] - dotKey[b],
    );

    const birdKey = new Uint32Array(n);
    for (let i = 0; i < n; i++)
      birdKey[i] = morton(this.x[i] / W, this.y[i] / H);
    const birds = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => birdKey[a] - birdKey[b],
    );

    for (let r = 0; r < n; r++) {
      const b = birds[r];
      const d = dots[Math.min(m - 1, Math.floor((r * m) / n))];
      this.tx[b] = dotX[d];
      this.ty[b] = dotY[d];
      this.hasTarget[b] = 1;
      this.delaySec[b] = 0;
    }
  }
}
