/* FRESNEL SOLENOID (G1585). Plain JavaScript, no framework and no build step.
   Sections, in order: shared numbers, collision, player, physics, input, effects, platforms, solenoid,
   pin-locks, magnetic pulse, wind, fog, hazards, objects, the five levels, scoring, drawing, sound,
   the game engine, saving, menu backdrop, icons, interface. */
(function () {
'use strict';

// ============================================================================================
// SHARED NUMBERS AND HELPERS
// ============================================================================================
// Shared numbers for the whole game. All distances are in logical pixels on a fixed 960 x 540 screen.
const W = 960, H = 540;
const TAU = Math.PI * 2;

const PAL = {
  navy: '#07111F', deep: '#0B1D33', ocean: '#123B5D', cyan: '#35E0F2', teal: '#42F5C5',
  gold: '#FFC66D', purple: '#6958A8', coral: '#FF657A', white: '#F4F8FC', steel: '#778B9D',
};
/** Each solenoid node has its own colour, key and pitch. */
const NODES = {
  A: { color: PAL.cyan, key: 'J', pitch: 392 },
  B: { color: PAL.gold, key: 'K', pitch: 523 },
  C: { color: PAL.teal, key: 'L', pitch: 659 },
};

const PHYS = {
  gravity: 1500, jump: 540, walk: 135, run: 220, accel: 1500, airAccel: 950, friction: 1700, maxFall: 720,
  coyote: 0.09, buffer: 0.12, wadeSpeed: 0.62, wadeJump: 0.95,
};
const PLAYER = { w: 18, h: 34, hp: 3 };
const PULSE = { cooldown: 0.3 };

// Floor heights. Tier 0 is the ground; each tier is one jump (80 px) above the last.
const TIER = [504, 424, 344, 264, 184, 104];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};
/** Deterministic 0..1 noise from an integer, for stable procedural art. */
const hash = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
/** True during the "on" part of a repeating on/off cycle. */
const cycleOn = (t, c) => ((t + (c.phase || 0)) % (c.on + c.off)) < c.on;
/** Seconds until the cycle next switches on (0 while on). */
const cycleWarn = (t, c) => { const p = (t + (c.phase || 0)) % (c.on + c.off); return p < c.on ? 0 : c.on + c.off - p; };

// ============================================================================================
// COLLISION DETECTION
// ============================================================================================
// Collision detection. Bodies are axis-aligned boxes { x, y, w, h } with x, y at the top-left.
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const pointIn = (px, py, r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;

/** Move a body horizontally and stop it at solid walls. Returns the wall it hit, if any. */
function moveX(p, solids, dx) {
  if (!dx) return null;
  p.x += dx;
  let hit = null;
  for (const s of solids) {
    if (!overlap(p, s)) continue;
    p.x = dx > 0 ? s.x - p.w : s.x + s.w;
    hit = s;
  }
  return hit;
}

/**
 * Move a body vertically. Solids block from both sides; one-way platforms only catch a body
 * that was above them and is moving down. Returns { ground, head }.
 */
function moveY(p, solids, oneways, dy) {
  const prevBottom = p.y + p.h;
  p.y += dy;
  let ground = null, head = false;
  for (const s of solids) {
    if (!overlap(p, s)) continue;
    if (dy > 0) { p.y = s.y - p.h; ground = s; } else { p.y = s.y + s.h; head = true; }
  }
  if (dy >= 0) {
    for (const o of oneways) {
      if (p.x + p.w <= o.x + 1 || p.x >= o.x + o.w - 1) continue;
      const wasAbove = prevBottom <= Math.max(o.prevY ?? o.y, o.y) + 0.5;
      if (wasAbove && p.y + p.h >= o.y) { p.y = o.y - p.h; ground = o; }
    }
  }
  return { ground, head };
}

/** Top of the first static surface below a point, used to find where debris lands. */
function surfaceBelow(x, y, solids, oneways) {
  let best = Infinity;
  for (const s of solids) if (x >= s.x && x <= s.x + s.w && s.y >= y && s.y < best) best = s.y;
  for (const o of oneways) if (x >= o.x && x <= o.x + o.w && o.y >= y && o.y < best) best = o.y;
  return best;
}

// ============================================================================================
// PLAYER
// ============================================================================================
// The lighthouse explorer: state and the animation state the renderer draws.
// Movement itself lives in Physics.js.

function createPlayer(x, y) {
  return {
    x, y: y - PLAYER.h, w: PLAYER.w, h: PLAYER.h, vx: 0, vy: 0, face: 1,
    ground: null, coyote: 0, buffer: 0, stun: 0, invuln: 0, hp: PLAYER.hp,
    running: false, moving: false, wading: false, submerged: false, landT: 0,
    action: null, actionT: 0,   // 'pulse' | 'interact' | 'victory'
    dead: false, deadT: 0, anim: 'idle', animT: 0, stepT: 0,
  };
}

/** Pick the animation: idle, walk, run, jump, fall, land, pulse, interact, damage, victory, defeat. */
function updateAnimation(p, dt) {
  const prev = p.anim;
  p.landT = Math.max(0, p.landT - dt);
  p.anim = p.dead ? 'defeat' : p.stun > 0 ? 'damage' : p.action ? p.action
    : !p.ground ? (p.vy < 0 ? 'jump' : 'fall') : p.landT > 0 ? 'land' : Math.abs(p.vx) > 160 ? 'run' : Math.abs(p.vx) > 14 ? 'walk' : 'idle';
  p.animT = p.anim === prev ? p.animT + dt : 0;
  if (p.dead) p.deadT += dt;
}

// ============================================================================================
// PHYSICS
// ============================================================================================
// Player movement: acceleration, friction, gravity, variable-height jumps, coyote time, jump buffering,
// riding moving platforms, and being pushed by the wind. Everything is scaled by dt, so it is frame-rate independent.

/**
 * Advance the player by dt seconds.
 * world = { solids, oneways, waterY, push } where push is the wind's sideways speed in px/s.
 * Returns a list of events: 'jump', 'land', 'step'.
 */
function stepPlayer(p, input, world, dt) {
  const events = [];
  p.stun = Math.max(0, p.stun - dt);
  p.invuln = Math.max(0, p.invuln - dt);
  p.coyote = Math.max(0, p.coyote - dt);
  p.buffer = Math.max(0, p.buffer - dt);
  if (p.actionT > 0) { p.actionT -= dt; if (p.actionT <= 0) p.action = null; }

  p.wading = p.y + p.h > world.waterY + 4;
  p.submerged = p.y + 10 > world.waterY;

  const free = !p.dead && p.stun <= 0 && p.action !== 'victory' && p.action !== 'interact';
  const dir = free ? (input.right ? 1 : 0) - (input.left ? 1 : 0) : 0;
  p.running = free && dir !== 0 && !!input.run;
  p.moving = dir !== 0;
  if (dir) p.face = dir;

  const target = dir * (p.running ? PHYS.run : PHYS.walk) * (p.wading ? PHYS.wadeSpeed : 1);
  const rate = (p.ground ? (dir ? PHYS.accel : PHYS.friction) : PHYS.airAccel) * dt;
  p.vx = p.vx < target ? Math.min(target, p.vx + rate) : Math.max(target, p.vx - rate);

  if (free && input.jumpPressed) p.buffer = PHYS.buffer;
  if (free && p.buffer > 0 && (p.ground || p.coyote > 0)) {
    p.vy = -PHYS.jump * (p.wading ? PHYS.wadeJump : 1);
    p.ground = null; p.coyote = 0; p.buffer = 0;
    events.push('jump');
  }
  if (free && !input.jump && p.vy < -210) p.vy = -210;      // releasing jump early gives a short hop
  p.vy = Math.min(PHYS.maxFall, p.vy + PHYS.gravity * dt);

  // A platform that moved under our feet carries us with it.
  const rider = p.ground && p.ground.dx !== undefined ? p.ground : null;
  if (rider) { moveX(p, world.solids, rider.dx); p.y = rider.y - p.h; }

  // Wind pushes harder in the air than on the ground, and not at all while braced at a console.
  const push = p.action === 'interact' ? 0 : (world.push || 0) * (p.ground ? 0.55 : 1);
  moveX(p, world.solids, (p.vx + push) * dt);
  p.x = clamp(p.x, 0, W - p.w);
  const wasGround = p.ground, fallSpeed = p.vy;
  const res = moveY(p, world.solids, world.oneways, p.vy * dt);
  if (res.head && p.vy < 0) p.vy = 0;
  if (res.ground) {
    if (!wasGround && fallSpeed > 260) { events.push('land'); p.landT = 0.14; }
    p.vy = 0; p.ground = res.ground; p.coyote = PHYS.coyote;
  } else p.ground = null;

  if (p.ground && Math.abs(p.vx) > 40) {
    p.stepT -= dt * (Math.abs(p.vx) / PHYS.walk);
    if (p.stepT <= 0) { p.stepT = 0.34; events.push('step'); }
  }
  updateAnimation(p, dt);
  return events;
}

// ============================================================================================
// KEYBOARD, MOUSE AND TOUCH INPUT
// ============================================================================================
// Keyboard and touch input mapped to game actions.
const KEYS = {
  ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
  Space: 'jump', ArrowUp: 'jump', KeyW: 'jump',
  ShiftLeft: 'run', ShiftRight: 'run', KeyE: 'interact', KeyJ: 'nodeA', KeyK: 'nodeB', KeyL: 'nodeC',
};
const NODE_ACTIONS = { nodeA: 'A', nodeB: 'B', nodeC: 'C' };

class Input {
  constructor() {
    this.keys = {}; this.virtual = {}; this.prev = {}; this.tapped = {};
    this.state = { left: false, right: false, jump: false, run: false, interact: false, jumpPressed: false, interactPressed: false, any: false, pulse: null };
    this.onRestart = null; this.clicked = null;
    this.onPause = null; this.onFirst = null; this.attached = false;
    this.down = (e) => {
      if (e.code === 'Escape') { e.preventDefault(); this.onPause?.(); return; }
      if (e.code === 'KeyR' && !e.repeat && !e.ctrlKey && !e.metaKey) { this.onRestart?.(); return; }
      const a = KEYS[e.code];
      if (!a) return;
      e.preventDefault();
      if (!e.repeat) { this.keys[e.code] = true; this.tapped[a] = true; this.onFirst?.(); }
    };
    this.up = (e) => { if (KEYS[e.code]) this.keys[e.code] = false; };
    this.blur = () => { this.keys = {}; this.virtual = {}; };
  }
  attach() {
    if (this.attached || typeof window === 'undefined') return;
    window.addEventListener('keydown', this.down); window.addEventListener('keyup', this.up); window.addEventListener('blur', this.blur);
    this.attached = true;
  }
  detach() {
    if (!this.attached) return;
    window.removeEventListener('keydown', this.down); window.removeEventListener('keyup', this.up); window.removeEventListener('blur', this.blur);
    this.attached = false;
  }
  /** Touch buttons (and the test bot) drive the same actions as the keyboard. */
  setVirtual(action, on) { this.virtual[action] = on; if (on) { this.tapped[action] = true; this.onFirst?.(); } }
  /** A mouse click or tap on a node. */
  clickNode(id) { this.clicked = id; this.onFirst?.(); }
  clear() { this.keys = {}; this.virtual = {}; this.prev = {}; this.tapped = {}; }
  /** Read the actions once per simulation step. */
  poll() {
    const s = this.state, now = {};
    for (const code in this.keys) if (this.keys[code]) now[KEYS[code]] = true;
    for (const a in this.virtual) if (this.virtual[a]) now[a] = true;
    for (const a in this.tapped) now[a] = true;      // a tap shorter than one frame still counts once
    this.tapped = {};
    s.left = !!now.left; s.right = !!now.right; s.jump = !!now.jump; s.run = !!now.run; s.interact = !!now.interact;
    s.jumpPressed = s.jump && !this.prev.jump;
    s.interactPressed = s.interact && !this.prev.interact;
    // A node pulse fires once per press: J, K, L, a touch button, or a click on the node itself.
    s.pulse = this.clicked;
    this.clicked = null;
    for (const a in NODE_ACTIONS) { if (now[a] && !this.prev[a]) s.pulse = NODE_ACTIONS[a]; }
    s.any = s.left || s.right || s.jump || s.interact || !!s.pulse;
    this.prev = { jump: s.jump, interact: s.interact, nodeA: !!now.nodeA, nodeB: !!now.nodeB, nodeC: !!now.nodeC };
    return s;
  }
}

// ============================================================================================
// PARTICLES AND SCREEN SHAKE
// ============================================================================================
// Particles, floating text and screen shake.

const MAX = 420;

class Effects {
  constructor(enabled) { this.enabled = enabled; this.list = []; this.shake = 0; this.flash = 0; this.flashColor = '#fff'; }
  add(p) { if (this.enabled && this.list.length < MAX) this.list.push({ vx: 0, vy: 0, g: 0, size: 2, life: 0.6, ...p, max: p.life ?? 0.6 }); }
  burst(x, y, n, o) {
    for (let i = 0; i < n; i++) {
      const a = (o.angle ?? 0) + (Math.random() - 0.5) * (o.spread ?? TAU), s = (o.speed ?? 80) * (0.4 + Math.random() * 0.8);
      this.add({ x: x + (Math.random() - 0.5) * (o.jitter ?? 4), y: y + (Math.random() - 0.5) * (o.jitter ?? 4), vx: Math.cos(a) * s, vy: Math.sin(a) * s,
        g: o.g ?? 0, size: (o.size ?? 2) * (0.6 + Math.random() * 0.8), life: (o.life ?? 0.5) * (0.6 + Math.random() * 0.8), color: o.color, kind: o.kind || 'dot' });
    }
  }
  /** An expanding pulse ring at a node. */
  ring(x, y, id) { this.add({ x, y, life: 0.5, kind: 'ring', id }); }
  text(x, y, text, color) { this.add({ x, y, vy: -34, life: 1.3, kind: 'text', text, color }); }
  kick(amount) { if (this.enabled) this.shake = Math.max(this.shake, amount); }
  tint(color, amount) { if (this.enabled) { this.flash = Math.max(this.flash, amount); this.flashColor = color; } }
  update(dt) {
    this.shake = Math.max(0, this.shake - dt * 14);
    this.flash = Math.max(0, this.flash - dt * 2.2);
    const l = this.list;
    for (let i = l.length - 1; i >= 0; i--) {
      const p = l[i];
      p.life -= dt;
      if (p.life <= 0) { l[i] = l[l.length - 1]; l.pop(); continue; }
      p.vy += p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.kind === 'bubble') p.x += Math.sin(p.life * 9 + p.y * 0.1) * 12 * dt;
    }
  }
}

// ============================================================================================
// MOVING PLATFORMS AND COLLAPSING PLATES
// ============================================================================================
// Things you stand on or get blocked by that change over time:
// moving platforms, the escape lift, moving walls (gates) and collapsing floor plates.

const HOLD = { platform: 0.08, gate: 0.3, lift: 0.16 };

/** 0..1 back-and-forth motion with a pause at each end. u is the position in the cycle, 0..1. */
function pingPong(u, hold) {
  const seg = (1 - 2 * hold) / 2;
  if (u < hold) return 0;
  if (u < hold + seg) return ease((u - hold) / seg);
  if (u < 2 * hold + seg) return 1;
  return 1 - ease((u - 2 * hold - seg) / seg);
}

class Platforms {
  constructor(level) {
    this.movers = (level.movers || []).map((m) => ({
      ...m, h: m.h ?? 10, ax: m.x, ay: m.y, bx: m.to[0], by: m.to[1],
      t: (m.phase || 0) * m.period, active: m.active !== false, dx: 0, dy: 0, prevY: m.y, f: 0,
    }));
    this.crumbles = (level.crumbles || []).map(([x, y, w]) => ({ x, y, w, h: 10, state: 'idle', t: 0, crumble: true }));
    for (const m of this.movers) this.place(m);
    for (const m of this.movers) { m.dx = 0; m.dy = 0; m.prevY = m.y; }
  }
  place(m) {
    const f = pingPong((m.t / m.period) % 1, HOLD[m.kind] ?? 0.1);
    const nx = lerp(m.ax, m.bx, f), ny = lerp(m.ay, m.by, f);
    m.dx = nx - m.x; m.dy = ny - m.y; m.prevY = m.y; m.x = nx; m.y = ny; m.f = f;
  }
  get(id) { return this.movers.find((m) => m.id === id); }
  activate(id) { const m = this.get(id); if (m && !m.active) { m.active = true; m.t = 0; } }

  /** Returns events: { type: 'crumble' | 'crumbleBack', x, y, w }. */
  update(dt, player) {
    const events = [];
    for (const m of this.movers) {
      if (m.active) m.t += dt;
      this.place(m);
    }
    for (const c of this.crumbles) {
      if (c.state === 'idle') { if (player.ground === c) { c.state = 'shake'; c.t = 0.5; events.push({ type: 'crack', x: c.x, y: c.y, w: c.w }); } }
      else if (c.state === 'shake') { c.t -= dt; if (c.t <= 0) { c.state = 'gone'; c.t = 3.2; events.push({ type: 'crumble', x: c.x, y: c.y, w: c.w }); } }
      else { c.t -= dt; if (c.t <= 0) { c.state = 'idle'; events.push({ type: 'crumbleBack', x: c.x, y: c.y, w: c.w }); } }
    }
    return events;
  }
  /** Gates are full solids. */
  solids() { return this.movers.filter((m) => m.kind === 'gate'); }
  /** Platforms, the lift and intact floor plates can be landed on from above. */
  oneways() { return [...this.movers.filter((m) => m.kind !== 'gate'), ...this.crumbles.filter((c) => c.state !== 'gone')]; }
}

// ============================================================================================
// SOLENOID SYSTEM: NODES, PLUNGERS, MAGNETIC PLATES
// ============================================================================================
// The beacon-prism solenoid: magnetic nodes, their plungers, and the machinery they drive.
// One node is energised at a time. Its magnetic plates become solid, sliding platforms are pushed
// toward that node's end of their rail, and lightweight tokens resting on a live plate are held against the wind.

class SolenoidSystem {
  constructor(level) {
    const def = level.solenoid || {};
    this.nodes = (def.nodes || []).map((n) => ({ ...n, glow: 0, plunger: 0 }));       // emitters: { id, x, y }
    this.ids = [...new Set(this.nodes.map((n) => n.id))].sort();
    this.hold = def.hold || 6;                    // seconds a node stays energised
    this.plates = (def.plates || []).map((p) => ({ ...p, h: 10, solid: false, plate: true }));   // { node | lock, x, y, w }
    this.sliders = (def.sliders || []).map((s) => {
      const [x, y] = s[s.start || 'a'];
      return { ...s, x, y, h: 10, dx: 0, dy: 0, prevY: y, tx: x, ty: y, slider: true };
    });
    this.active = null; this.timer = 0; this.count = 0;
    this.permanent = new Set();                   // plate groups a finished pin-lock has locked on for good
  }
  /** Energise one node. */
  pulse(id) {
    this.active = id; this.timer = this.hold; this.count += 1;
    for (const n of this.nodes) if (n.id === id) { n.glow = 1; n.plunger = 1; }
    for (const s of this.sliders) { const to = s[id.toLowerCase()]; if (to) [s.tx, s.ty] = to; }
  }
  /** A pin-lock makes its own plates permanent (a light bridge, for example). */
  lockOn(lockId) { this.permanent.add(lockId); }
  get fraction() { return this.active ? this.timer / this.hold : 0; }

  /** Returns 'release' when the energised node runs down. */
  update(dt) {
    let event = null;
    if (this.active) { this.timer -= dt; if (this.timer <= 0) { this.active = null; event = 'release'; } }
    for (const n of this.nodes) { n.glow = Math.max(n.id === this.active ? 0.55 : 0, n.glow - dt * 1.8); n.plunger = Math.max(0, n.plunger - dt * 3); }
    for (const p of this.plates) p.solid = (p.node && p.node === this.active) || (p.lock && this.permanent.has(p.lock));
    for (const s of this.sliders) {
      const ex = s.tx - s.x, ey = s.ty - s.y, d = Math.hypot(ex, ey), step = (s.speed || 110) * dt;
      const nx = d <= step ? s.tx : s.x + (ex / d) * step, ny = d <= step ? s.ty : s.y + (ey / d) * step;
      s.dx = nx - s.x; s.dy = ny - s.y; s.prevY = s.y; s.x = nx; s.y = ny;
    }
    return event;
  }
  /** Live plates and sliders can be stood on. */
  oneways() { return [...this.plates.filter((p) => p.solid), ...this.sliders]; }
  /** Is a token at (x, y) resting on a live magnetic plate? Those are held in place. */
  holds(x, y) { return this.plates.some((p) => p.solid && p.node && x > p.x - 4 && x < p.x + p.w + 4 && y < p.y + 2 && y > p.y - 34); }
}

// ============================================================================================
// PIN-LOCK SYSTEM: RHYTHM SEQUENCES
// ============================================================================================
// Pin-locks: rhythm sequences of node pulses. Each beat expects one node (A, B or C).
// Pulse the right node inside the timing window and a pin retracts; a wrong node, an early pulse
// or a missed beat resets the stage. Clearing every stage opens the lock.

const COUNT_IN = 2;      // beats of lead-in before the first pin

class PinLockSystem {
  constructor(level) {
    this.locks = (level.locks || []).map((l) => ({ ...l, done: false, stage: 0, fails: 0, flash: 0 }));
    this.run = null;       // the lock being worked: { lock, step, t, beat, window, seq }
    this.sequences = 0;    // stages completed
    this.mistakes = 0;
    this.lastBeat = null;
  }
  get(id) { return this.locks.find((l) => l.id === id); }
  isDone(id) { return !!this.get(id)?.done; }
  get doneCount() { return this.locks.filter((l) => l.done).length; }
  /** Why a lock cannot be started yet, or '' if it can. */
  missing(lock) {
    const need = (lock.needs || []).find((id) => !this.isDone(id));
    return need ? `Locked: finish the ${this.get(need).label.toLowerCase()} first` : '';
  }
  begin(lock) {
    const st = lock.stages[lock.stage];
    this.run = { lock, step: 0, t: -COUNT_IN * st.beat, beat: st.beat, window: st.window, seq: st.seq, result: null, resultT: 0 };
    this.lastBeat = null;
  }
  engage(lock) { if (!lock.done && !this.missing(lock)) this.begin(lock); return !!this.run; }
  release() { this.run = null; }

  /** What the rhythm display and the test bot need: which node is due and how far away its beat is. */
  get due() {
    const r = this.run;
    return r ? { node: r.seq[r.step], in: r.step * r.beat - r.t, window: r.window } : null;
  }

  fail(reason, events) {
    const r = this.run;
    r.lock.fails += 1; r.lock.flash = 1; this.mistakes += 1;
    events.push({ type: 'fail', reason, lock: r.lock });
    this.begin(r.lock);
    this.run.result = 'fail'; this.run.resultT = 0.7;
  }

  /** A pulse arrives while a lock is engaged. Returns events. */
  press(node) {
    const r = this.run, events = [];
    if (!r) return events;
    const off = r.t - r.step * r.beat;
    if (Math.abs(off) > r.window) { this.fail(off < 0 ? 'early' : 'late', events); return events; }
    if (node !== r.seq[r.step]) { this.fail('wrong', events); return events; }
    r.step += 1; r.result = 'hit'; r.resultT = 0.25;
    events.push({ type: 'hit', node, step: r.step, of: r.seq.length, lock: r.lock });
    if (r.step >= r.seq.length) {
      r.lock.stage += 1; this.sequences += 1;
      if (r.lock.stage >= r.lock.stages.length) { r.lock.done = true; this.run = null; events.push({ type: 'open', lock: r.lock }); }
      else { events.push({ type: 'stage', lock: r.lock }); this.begin(r.lock); }
    }
    return events;
  }

  /** Advance the beat clock. Returns events: 'beat' ticks and 'fail' on a missed beat. */
  update(dt) {
    const events = [];
    for (const l of this.locks) l.flash = Math.max(0, l.flash - dt * 2);
    const r = this.run;
    if (!r) return events;
    r.t += dt; r.resultT = Math.max(0, r.resultT - dt);
    const beat = Math.floor(r.t / r.beat + 1e-6);
    if (beat !== this.lastBeat && r.t >= -COUNT_IN * r.beat) { this.lastBeat = beat; events.push({ type: 'beat', lead: beat < 0, lock: r.lock }); }
    if (r.t > r.step * r.beat + r.window) this.fail('missed', events);
    return events;
  }
}

// ============================================================================================
// MAGNETIC PULSE: COOLDOWN AND ROUTING
// ============================================================================================
// Sending a magnetic pulse: the cooldown between pulses and where a pulse goes.
// With a pin-lock engaged the pulse is a note in its rhythm sequence; otherwise it energises the node.

class MagneticPulse {
  constructor() { this.cooldown = 0; this.last = null; this.lastT = 9; this.count = 0; }
  get ready() { return this.cooldown <= 0; }
  /** 0 just after a pulse, 1 when ready again. */
  get charge() { return 1 - this.cooldown / PULSE.cooldown; }
  update(dt) { this.cooldown = Math.max(0, this.cooldown - dt); this.lastT += dt; }

  /**
   * Try to fire node `id`. Returns { ok, where: 'lock' | 'node', events } or { ok: false, why }.
   * ctx = { solenoid, locks, jammed(id) }
   */
  fire(id, ctx) {
    if (!ctx.solenoid.ids.includes(id)) return { ok: false, why: 'none' };
    if (!this.ready) return { ok: false, why: 'cooldown' };
    this.cooldown = PULSE.cooldown; this.last = id; this.lastT = 0; this.count += 1;
    if (ctx.locks.run) return { ok: true, where: 'lock', events: ctx.locks.press(id) };
    if (ctx.jammed(id)) return { ok: false, why: 'jammed' };
    ctx.solenoid.pulse(id);
    return { ok: true, where: 'node', events: [] };
  }
}

// ============================================================================================
// WIND
// ============================================================================================
// Coastal wind. Gusts arrive on a cycle: calm, a short warning, then a push that changes direction and
// strength from gust to gust. Wind shelters (behind parapets and machinery) block it.

class WindSystem {
  constructor(level) {
    const def = level.wind;
    this.on = !!def;
    this.gusts = def?.gusts || [];
    this.calm = def?.calm ?? 3; this.warnTime = def?.warn ?? 0.9;
    this.shelters = level.shelters || [];
    this.phase = 'calm'; this.timer = def?.start ?? this.calm; this.index = -1;
    this.gust = null; this.force = 0;
  }
  /** The gust that is blowing or about to blow. */
  get next() { return this.gusts[(this.index + 1) % this.gusts.length]; }
  /** Returns 'warn', 'gust' or 'end' when the phase changes. */
  update(dt) {
    if (!this.on) return null;
    let event = null;
    this.timer -= dt;
    if (this.phase === 'calm' && this.timer <= 0) { this.phase = 'warn'; this.timer = this.warnTime; this.gust = this.next; event = 'warn'; }
    else if (this.phase === 'warn' && this.timer <= 0) { this.phase = 'gust'; this.index = (this.index + 1) % this.gusts.length; this.timer = this.gust.dur; event = 'gust'; }
    else if (this.phase === 'gust' && this.timer <= 0) { this.phase = 'calm'; this.timer = this.calm; event = 'end'; }
    if (this.phase === 'gust') {
      const g = this.gust, t = g.dur - this.timer, edge = Math.min(1, t / 0.35, this.timer / 0.35);
      this.force = g.dir * g.force * ease(Math.max(0, edge));
    } else this.force = 0;
    return event;
  }
  /** Sideways push in px/s at a point. Zero inside a shelter. */
  at(x, y) {
    if (!this.force) return 0;
    for (const s of this.shelters) if (pointIn(x, y, s)) return 0;
    return this.force;
  }
  /** For the HUD. */
  get status() {
    if (!this.on) return { label: 'Still', level: 0, dir: 0 };
    const g = this.gust;
    if (this.phase === 'warn') return { label: 'Gust coming', level: 1, dir: g.dir, warn: true };
    if (this.phase === 'gust') return { label: g.force >= 200 ? 'Strong gust' : g.force >= 110 ? 'Gust' : 'Breeze', level: g.force >= 200 ? 3 : 2, dir: g.dir };
    return { label: 'Calm', level: 0, dir: 0 };
  }
}

// ============================================================================================
// SEA FOG
// ============================================================================================
// Sea-fog refraction bands: thick drifting bands that hide platforms and their indicators.
// The lighthouse beam cuts through them as it sweeps; aligning the lens thins the fog for good.

class FogSystem {
  constructor(level) {
    const def = level.fog;
    this.bands = (def?.bands || []).map((b) => ({ ...b, x0: b.x, t: (b.phase || 0) * (b.period || 8) }));
    this.beam = def?.beam ? { ...def.beam, angle: def.beam.start || 0 } : null;   // { x, y, speed, spread }
    this.aligned = false; this.thin = 1;        // 1 = full fog, lower once the lens is aligned
    this.t = 0;
  }
  align() { this.aligned = true; }
  update(dt) {
    this.t += dt;
    for (const b of this.bands) {
      // Each band drifts between its two positions and rests at each end, so it "changes position" on a rhythm.
      b.t += dt;
      const u = (b.t / (b.period || 8)) % 1, hold = 0.2, seg = 0.3;
      const f = u < hold ? 0 : u < hold + seg ? ease((u - hold) / seg) : u < 2 * hold + seg ? 1 : 1 - ease((u - 2 * hold - seg) / seg);
      b.x = b.x0 + (b.to - b.x0) * f;
    }
    if (this.beam) {
      if (this.aligned) { const d = (this.beam.rest ?? 0.5) - this.beam.angle; this.beam.angle += d * Math.min(1, dt * 2); }
      else this.beam.angle = (this.beam.center ?? 1.2) + Math.sin(this.t * (this.beam.speed || 0.5)) * (this.beam.sweep ?? 0.9);
    }
    this.thin = this.aligned ? Math.max(0.3, this.thin - dt * 0.5) : 1;
  }
  /** How thick the fog is at a point, 0..1. Used for the HUD's fog intensity. */
  at(x, y) {
    let v = 0;
    for (const b of this.bands) {
      const dx = Math.max(b.x - x, 0, x - (b.x + b.w)), dy = Math.max(b.y - y, 0, y - (b.y + b.h));
      v = Math.max(v, 1 - Math.min(1, Math.hypot(dx, dy) / 70));
    }
    return v * this.thin;
  }
}

// ============================================================================================
// HAZARDS: TIDE, CIRCUITS, LENS ARMS, LIGHTNING
// ============================================================================================
// Environmental dangers: the rising tide, electrical circuits, rotating lens arms and storm lightning.
// (Wind and fog have their own files.)

class Hazards {
  constructor(level) {
    this.water = level.water || null;
    this.waterY = this.water ? this.water.y : H + 80;
    this.sparks = (level.sparks || []).map((s) => ({ ...s, active: false, warn: 9 }));
    this.rotors = (level.rotors || []).map((r) => ({ ...r, angle: r.phase || 0, rate: r.speed, aligned: false }));
    this.storm = level.storm ? { ...level.storm, timer: level.storm.every * 0.6, flash: 0 } : null;
    this.t = 0;
  }
  /** Aligning the lens stops every rotating lens arm tied to it, level and out of the way. */
  alignLens() { for (const r of this.rotors) if (r.stop === 'lens') r.aligned = true; }
  /** A live electrical circuit jams the node it is wired to. */
  jammed(id) { return this.sparks.some((s) => s.active && s.jams === id); }
  get flash() { return this.storm ? this.storm.flash : 0; }

  update(dt) {
    const events = [];
    this.t += dt;
    const w = this.water;
    if (w && this.t > w.delay && this.waterY > w.to) this.waterY = Math.max(w.to, this.waterY - w.rate * dt);
    for (const s of this.sparks) {
      const was = s.active;
      s.active = cycleOn(this.t, s); s.warn = cycleWarn(this.t, s);
      if (s.active && !was) events.push({ type: 'spark', x: s.x + s.w / 2, y: s.y + s.h / 2 });
    }
    for (const r of this.rotors) {
      if (r.aligned) { r.rate *= Math.max(0, 1 - dt * 3); const rest = Math.round(r.angle / Math.PI) * Math.PI; r.angle += (rest - r.angle) * Math.min(1, dt * 3); }
      else r.angle = (r.angle + r.rate * dt) % TAU;
    }
    if (this.storm) {
      this.storm.flash = Math.max(0, this.storm.flash - dt * 2.2);
      this.storm.timer -= dt;
      if (this.storm.timer <= 0) { this.storm.timer = this.storm.every * (0.7 + Math.random() * 0.6); this.storm.flash = 1; events.push({ type: 'thunder' }); }
    }
    return events;
  }

  /** The two blades of a rotor as sample points. */
  blades(r) {
    const pts = [], cx = Math.cos(r.angle), sy = Math.sin(r.angle);
    for (const side of [-1, 1]) for (const f of [0.4, 0.6, 0.8, 1]) pts.push([r.x + cx * r.len * f * side, r.y + sy * r.len * f * side]);
    return pts;
  }
  /** What is hitting the player right now. */
  check(p) {
    const res = { shock: false, rotor: false };
    for (const s of this.sparks) if (s.active && overlap(p, s)) res.shock = true;
    for (const r of this.rotors) {
      if (r.aligned && Math.abs(r.rate) < 0.2) continue;
      for (const [x, y] of this.blades(r)) if (x > p.x - 5 && x < p.x + p.w + 5 && y > p.y - 5 && y < p.y + p.h + 5) res.rotor = true;
    }
    return res;
  }
}

// ============================================================================================
// TOKENS, CHECKPOINTS, BARRIERS, EXIT, OBJECTIVES
// ============================================================================================
// Everything the player collects or operates: magnetic tokens, checkpoints, magnetic barriers,
// pin-lock consoles, the exit, and the list of objectives.

const REACH_X = 26, REACH_Y = 22, DOOR_W = 12, DOOR_H = 68, REST = 10;

class ObjectManager {
  constructor(level) {
    // Tokens: plain ones float in place; "light" ones rest on a surface and can be blown away;
    // ones with a drop time hang from the ceiling and fall when their moment comes.
    this.tokens = (level.tokens || []).map((t) => (Array.isArray(t) ? { x: t[0], y: t[1] } : { ...t }))
      .map((t) => ({ light: false, ...t, y: t.drop !== undefined ? 34 : t.y, vy: 0, falling: false, taken: false, lost: false, hung: t.drop !== undefined }));
    this.doors = (level.doors || []).map((d) => ({ ...d, w: DOOR_W, h: d.h || DOOR_H, open: 0 }));
    this.checkpoints = (level.checkpoints || []).map(([x, y]) => ({ x, y, on: false }));
    this.exit = { ...level.exit, open: 0, ready: false };
    this.objectives = level.objectives.map((o) => ({ ...o, done: false }));
    this.pulsed = new Set();
    this.target = null; this.blocked = '';
    this.spawn = level.start;
    this.t = 0;
  }
  get tokensTaken() { return this.tokens.filter((t) => t.taken).length; }
  get tokensLost() { return this.tokens.filter((t) => t.lost).length; }
  get objective() { return this.objectives.find((o) => !o.done) || this.objectives[this.objectives.length - 1]; }
  get objectivesDone() { return this.objectives.filter((o) => o.done).length; }
  /** Closed magnetic barriers block movement. */
  doorSolids() { return this.doors.filter((d) => d.open < 0.7).map((d) => d.box || (d.box = { x: d.x, y: d.y - d.h, w: d.w, h: d.h })); }

  /** The surface a resting token sits on, if any. */
  support(t, world) {
    const fits = (s) => t.x >= s.x - 2 && t.x <= s.x + s.w + 2 && Math.abs(s.y - (t.y + REST)) < 4;
    return world.oneways.find(fits) || world.solids.find(fits) || null;
  }
  stepToken(t, dt, game, events) {
    if (t.hung) { if (this.t >= t.drop) { t.hung = false; t.falling = true; events.push({ type: 'tokenDrop', x: t.x, y: t.y }); } return; }
    if (!t.light && !t.falling) return;
    const { world, wind, solenoid, hazards } = game;
    if (t.falling) {
      const prev = t.y + REST;
      t.vy = Math.min(520, t.vy + 900 * dt); t.y += t.vy * dt; t.x += wind.at(t.x, t.y) * 0.5 * dt;
      for (const s of [...world.oneways, ...world.solids]) {
        if (t.x >= s.x && t.x <= s.x + s.w && prev <= s.y + 1 && t.y + REST >= s.y) { t.y = s.y - REST; t.vy = 0; t.falling = false; events.push({ type: 'tokenLand', x: t.x, y: t.y }); break; }
      }
    } else {
      const s = this.support(t, world);
      if (!s) { t.falling = true; return; }
      if (s.dx !== undefined) { t.x += s.dx; t.y = s.y - REST; }
      if (t.light && !solenoid.holds(t.x, t.y)) t.x += wind.at(t.x, t.y) * 0.45 * dt;     // a live magnetic plate holds its tokens
    }
    if (t.y > H + 20 || t.y > hazards.waterY + 4 || t.x < 8 || t.x > 952) { t.lost = true; events.push({ type: 'tokenLost', x: t.x, y: Math.min(t.y, H - 20) }); }
  }

  /** Returns events for sound, particles and toasts. */
  update(dt, game) {
    const { player: p, pad: input, locks } = game, events = [];
    this.t += dt;
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2, feet = p.y + p.h;
    for (const t of this.tokens) {
      if (t.taken || t.lost) continue;
      this.stepToken(t, dt, game, events);
      if (!t.lost && !t.hung && Math.abs(cx - t.x) < 16 && Math.abs(cy - t.y) < 26) { t.taken = true; events.push({ type: 'token', x: t.x, y: t.y }); }
    }
    this.checkpoints.forEach((c) => {
      if (!c.on && Math.abs(cx - c.x) < 18 && Math.abs(feet - c.y) < 30) {
        this.checkpoints.forEach((o) => { o.on = false; }); c.on = true; this.spawn = [c.x, c.y];
        events.push({ type: 'checkpoint', x: c.x, y: c.y });
      }
    });

    // The pin-lock console in reach, and the E key.
    let best = null, bestD = REACH_X + 1;
    for (const l of locks.locks) {
      const d = Math.abs(cx - l.x);
      if (!l.done && d < bestD && Math.abs(feet - l.y) < REACH_Y) { best = l; bestD = d; }
    }
    this.target = p.dead || p.stun > 0 ? null : best;
    this.blocked = this.target ? locks.missing(this.target) : '';
    if (input.interactPressed) {
      if (locks.run) { locks.release(); events.push({ type: 'release' }); }
      else if (this.target && this.blocked) events.push({ type: 'denied', text: this.blocked });
      else if (this.target && p.ground) { locks.engage(this.target); events.push({ type: 'engage', lock: this.target }); }
    }
    if (locks.run && (!p.ground || p.stun > 0)) locks.release();

    for (const d of this.doors) {
      const want = locks.isDone(d.lock), was = d.open;
      d.open = want ? Math.min(1, d.open + dt * 2) : 0;
      if (want && was === 0) events.push({ type: 'barrier', x: d.x, y: d.y - d.h / 2 });
    }
    for (const o of this.objectives) {
      if (o.done || o.exit) continue;
      const done = o.pulse ? this.pulsed.has(o.pulse) : locks.isDone(o.lock);
      if (done) { o.done = true; events.push({ type: 'objective', text: o.text }); }
    }
    const ready = this.objectives.every((o) => o.done || o.exit);
    if (ready && !this.exit.ready) { this.exit.ready = true; events.push({ type: 'exitOpen', x: this.exit.x, y: this.exit.y - 30 }); }
    this.exit.open = this.exit.ready ? Math.min(1, this.exit.open + dt * 2) : 0;
    if (this.exit.open >= 1 && p.ground && Math.abs(cx - this.exit.x) < 14 && Math.abs(feet - this.exit.y) < 12) {
      this.objectives.forEach((o) => { o.done = true; });
      events.push({ type: 'escaped' });
    }
    return events;
  }
}

// ============================================================================================
// LEVEL HELPERS
// ============================================================================================
// Small helpers so the level files read as layouts rather than raw numbers.

const [G, T1, T2, T3, T4, T5] = TIER;
/** Outer walls and ceiling of the single-screen room. */
const frame = () => [[0, 0, 16, H], [W - 16, 0, 16, H], [0, 0, W, 24]];
/** A stretch of ground floor from x1 to x2. Gaps in the ground open onto the sea. */
const floor = (x1, x2) => [x1, G, x2 - x1, H - G];
/** A one-way platform from x1 to x2 at height y. */
const ledge = (x1, x2, y) => [x1, y, x2 - x1];
/** Where a token sits on a floor at height y. */
const on = (x, y) => [x, y - 10];
/** A lightweight token resting at height y: the wind can blow it away. */
const light = (x, y) => ({ x, y: y - 10, light: true });
/** A token that falls from the ceiling at time t (seconds). */
const drop = (x, t) => ({ x, drop: t, light: true });

// ============================================================================================
// LEVEL 1
// ============================================================================================
// LEVEL 1 - THE FIRST BEACON (Easy). Movement, jumping, a two-node solenoid and one slow pin-lock.
// No wind, no fog.

const Level1 = {
  id: 1, name: 'The First Beacon', difficulty: 'Easy', theme: 'lens',
  story: 'The lens chamber is dark. A two-node solenoid still hums under the dust.',
  blurb: 'Learn the pulse: J for Node A, K for Node B, then your first pin-lock.',
  par: 35, start: [48, G],
  solids: [...frame(), floor(16, 330), floor(390, 944), [430, 470, 34, 34], [850, 24, 12, 172]],   // crate, and the frame above the barrier
  oneways: [ledge(580, 720, T2), ledge(805, 944, T3)],
  solenoid: {
    hold: 8,
    nodes: [{ id: 'A', x: 300, y: 380 }, { id: 'B', x: 770, y: 190 }],
    plates: [{ node: 'A', x: 470, y: T1, w: 90 }, { node: 'B', x: 735, y: T3, w: 70 }],
  },
  locks: [{ id: 'first', label: 'First pin-lock', x: 650, y: T2, stages: [{ seq: 'ABAB', beat: 1.0, window: 0.32 }] }],
  doors: [{ id: 'gate', x: 850, y: T3, lock: 'first' }],
  tokens: [on(200, G), [360, 432], on(515, T1), on(700, T2), on(770, T3)],
  checkpoints: [[600, T2]],
  exit: { x: 905, y: T3 },
  objectives: [
    { text: 'Press J to pulse Node A, then climb its magnetic plate', pulse: 'A' },
    { text: 'Press E at the pin-lock, then pulse A, B, A, B on the beat', lock: 'first' },
    { text: 'Press K to pulse Node B and cross to the exit', exit: true },
  ],
  tips: [
    { x: 30, text: 'Move with A / D or the arrow keys. Hold Shift to run.', touch: 'Hold the arrow buttons to move' },
    { x: 240, text: 'Jump the gap with Space', touch: 'Tap the jump button to clear the gap' },
    { x: 395, text: 'Press J (or click Node A) to send a pulse. Its cyan plate turns solid for a few seconds.', touch: 'Tap A to pulse Node A. Its cyan plate turns solid for a few seconds.' },
    { x: 585, text: 'Stand at the pin-lock and press E. Pulse the node shown as each ring closes.', touch: 'Stand at the pin-lock and tap the hand button. Pulse the node shown as each ring closes.' },
  ],
  stars: [2000, 2800],
};

// ============================================================================================
// LEVEL 2
// ============================================================================================
// LEVEL 2 - THE TIDAL CHAMBER (Normal). A three-node assembly, a ferry platform moved by pulses,
// a rotating barrier, the rising tide, falling tokens and a mild breeze.

const Level2 = {
  id: 2, name: 'The Tidal Chamber', difficulty: 'Normal', theme: 'tidal',
  story: 'The tide gears are turning again, and the sea is coming up through the floor.',
  blurb: 'Three nodes. Pulse the ferry across, time the rotor, open two locks.',
  par: 45, start: [80, T1],
  solids: [...frame(), floor(16, 944), [760, 24, 12, 252]],
  oneways: [ledge(40, 172, T1), ledge(420, 600, T1), ledge(720, 944, T2)],
  solenoid: {
    hold: 6,
    nodes: [{ id: 'A', x: 120, y: 330 }, { id: 'B', x: 385, y: 330 }, { id: 'C', x: 665, y: 260 }],
    plates: [{ node: 'C', x: 625, y: T2, w: 92 }],
    sliders: [{ id: 'ferry', w: 90, a: [172, T1], b: [330, T1], speed: 120 }],
  },
  water: { y: 530, to: 452, delay: 8, rate: 3 },
  rotors: [{ x: 500, y: T1 - 70, len: 46, speed: 1.5 }],
  wind: { gusts: [{ dir: 1, force: 40, dur: 2 }, { dir: -1, force: 50, dur: 2 }], calm: 4, start: 6 },
  locks: [
    { id: 'tide', label: 'Tidal lock', x: 575, y: T1, stages: [{ seq: 'ABCB', beat: 0.9, window: 0.28 }] },
    { id: 'sluice', label: 'Sluice lock', x: 830, y: T2, needs: ['tide'], stages: [{ seq: 'CABCA', beat: 0.8, window: 0.26 }] },
  ],
  doors: [{ id: 'weir', x: 760, y: T2, lock: 'tide' }],
  tokens: [on(110, T1), light(470, T1), on(735, T2), on(885, T2), drop(250, 10), drop(520, 18), drop(670, 26)],
  checkpoints: [[440, T1], [735, T2]],
  exit: { x: 910, y: T2 },
  objectives: [
    { text: 'Pulse A to call the ferry, ride it, then pulse B to cross', pulse: 'B' },
    { text: 'Get past the rotor and open the tidal lock', lock: 'tide' },
    { text: 'Pulse C (L key) to climb, then open the sluice lock', lock: 'sluice' },
    { text: 'Reach the exit', exit: true },
  ],
  tips: [{ x: 30, text: 'Three nodes now: J, K and L. The tide is rising, so stay off the floor.', touch: 'Three nodes now: A, B and C. The tide is rising, so stay off the floor.' }],
  stars: [2250, 3150],
};

// ============================================================================================
// LEVEL 3
// ============================================================================================
// LEVEL 3 - THE FOGBOUND PASSAGE (Medium-Hard). Narrow ledges over the sea, drifting fog bands that hide
// the magnetic plates, a two-step lens alignment lock and a light bridge.

const Level3 = {
  id: 3, name: 'The Fogbound Passage', difficulty: 'Medium-Hard', theme: 'fog',
  story: 'Sea fog has poured in through the gallery. Somewhere in it are the plates that cross the drop.',
  blurb: 'Hidden plates, drifting fog, and a lens that needs aligning.',
  par: 55, start: [60, G],
  solids: [...frame(), floor(16, 150)],
  oneways: [ledge(190, 245, T1), ledge(385, 440, T2), ledge(580, 660, T3), ledge(810, 944, T3)],
  solenoid: {
    hold: 5,
    nodes: [{ id: 'A', x: 120, y: 330 }, { id: 'B', x: 505, y: 230 }],
    plates: [{ node: 'A', x: 275, y: T1, w: 70 }, { node: 'B', x: 470, y: T2, w: 70 }, { lock: 'lens', x: 662, y: T3, w: 146 }],
  },
  fog: {
    bands: [{ x: 230, y: 60, w: 190, h: 470, to: 330, period: 9 }, { x: 520, y: 60, w: 170, h: 470, to: 430, period: 11, phase: 0.4 }],
    beam: { x: 735, y: 120, center: 2.5, sweep: 0.7, speed: 0.5, rest: 2.2 },
  },
  rotors: [{ x: 735, y: T3 - 66, len: 42, speed: 1.8, stop: 'lens' }],
  locks: [
    { id: 'lens', label: 'Lens alignment lock', x: 620, y: T3, stages: [{ seq: 'ABBA', beat: 0.8, window: 0.25 }, { seq: 'BAABA', beat: 0.75, window: 0.24 }], effect: { plates: true, lens: true } },
    { id: 'passage', label: 'Passage lock', x: 850, y: T3, needs: ['lens'], stages: [{ seq: 'ABABAB', beat: 0.6, window: 0.21 }] },
  ],
  tokens: [on(217, T1), on(310, T1), on(412, T2), on(505, T2), on(595, T3), on(735, T3), on(885, T3)],
  checkpoints: [[410, T2], [600, T3]],
  exit: { x: 915, y: T3 },
  objectives: [
    { text: 'Cross the passage on the hidden magnetic plates', pulse: 'B' },
    { text: 'Align the lens: clear both steps of the alignment lock', lock: 'lens' },
    { text: 'Cross the light bridge and open the passage lock', lock: 'passage' },
    { text: 'Reach the exit', exit: true },
  ],
  tips: [{ x: 30, text: 'Fog hides the plates. Watch the node glow and the sweeping beam, and pulse before you jump.', touch: 'Fog hides the plates. Watch the node glow and the sweeping beam, and pulse before you jump.' }],
  stars: [2500, 3500],
};

// ============================================================================================
// LEVEL 4
// ============================================================================================
// LEVEL 4 - THE STORM CIRCUIT (Hard). Outside on the gallery in a storm: strong gusts that change direction,
// light tokens that blow away, collapsing plates, a live circuit that jams Node B, two fast locks, a countdown.

const Level4 = {
  id: 4, name: 'The Storm Circuit', difficulty: 'Hard', theme: 'storm',
  story: 'The storm has torn the outer circuit open. Restore it before the lighthouse shuts itself down.',
  blurb: 'Wind, rain, lightning and two fast locks, against the clock.',
  par: 80, countdown: 140, start: [60, G],
  solids: [...frame(), floor(16, 200), [560, T3, 160, 12]],      // the last block is the exit deck: solid, so it cannot be reached from below
  oneways: [ledge(380, 520, T1), ledge(840, 944, T2)],
  crumbles: [[230, T1, 60], [290, T1, 60]],
  movers: [{ id: 'span', kind: 'platform', x: 632, y: T2, w: 90, to: [750, T2], period: 4.6 }],
  solenoid: {
    hold: 4.5,
    nodes: [{ id: 'A', x: 450, y: 330 }, { id: 'B', x: 895, y: 250 }],
    plates: [{ node: 'A', x: 545, y: T2, w: 85 }, { node: 'B', x: 745, y: T3, w: 75 }],
  },
  wind: { gusts: [{ dir: 1, force: 150, dur: 1.8 }, { dir: -1, force: 210, dur: 2.0 }, { dir: 1, force: 240, dur: 1.6 }, { dir: -1, force: 160, dur: 2.2 }], calm: 2.8, warn: 0.9, start: 3 },
  shelters: [{ x: 16, y: 400, w: 110, h: 110 }],
  storm: { every: 6 },
  sparks: [{ x: 848, y: T2 - 22, w: 26, h: 22, on: 1.1, off: 2.4, jams: 'B' }],
  rotors: [{ x: 640, y: T3 - 64, len: 42, speed: 2.2 }],
  locks: [
    { id: 'c1', label: 'First circuit lock', x: 450, y: T1, stages: [{ seq: 'ABAAB', beat: 0.62, window: 0.2 }] },
    { id: 'c2', label: 'Second circuit lock', x: 915, y: T2, needs: ['c1'], stages: [{ seq: 'BABBAB', beat: 0.58, window: 0.19 }] },
  ],
  tokens: [light(100, G), on(260, T1), light(405, T1), light(500, T1), light(930, T2), light(700, T3), on(610, T3), drop(588, 18), drop(905, 30)],
  checkpoints: [[395, T1], [930, T2]],
  exit: { x: 580, y: T3 },
  objectives: [
    { text: 'Cross the unstable plates and open the first circuit lock', lock: 'c1' },
    { text: 'Ride the span and open the second circuit lock', lock: 'c2' },
    { text: 'Pulse B when the circuit is quiet, then get past the lens arm to the exit', exit: true },
  ],
  tips: [{ x: 30, text: 'Gusts are announced a moment before they hit. Light tokens blow away unless a live plate holds them.', touch: 'Gusts are announced a moment before they hit. Light tokens blow away unless a live plate holds them.' }],
  stars: [2000, 2800],
};

// ============================================================================================
// LEVEL 5
// ============================================================================================
// LEVEL 5 - THE FINAL PRISM (Very Hard). Everything at once: three nodes, five connected locks,
// fog, strong wind, lens arms, collapsing plates, falling tokens, and the final rhythm sequence.

const Level5 = {
  id: 5, name: 'The Final Prism', difficulty: 'Very Hard', theme: 'prism',
  story: 'The beacon-prism hangs dark at the heart of the tower. Every system around it is failing.',
  blurb: 'Solenoid, pin-lock, lenses, prism, then the final sequence.',
  par: 135, countdown: 200, start: [60, G],
  solids: [...frame(), floor(16, 944)],
  oneways: [ledge(240, 380, T1), ledge(520, 680, T1), ledge(850, 944, T3), ledge(580, 700, T3), ledge(400, 570, T4), ledge(190, 290, T3)],
  crumbles: [[770, T3, 60], [710, T3, 60]],
  solenoid: {
    hold: 4,
    nodes: [{ id: 'A', x: 60, y: 300 }, { id: 'B', x: 460, y: 330 }, { id: 'C', x: 338, y: 250 }, { id: 'A', x: 740, y: 250 }],
    plates: [{ node: 'B', x: 420, y: T1, w: 80 }, { node: 'C', x: 300, y: T2, w: 75 }],
    sliders: [{ id: 'lift', w: 80, a: [700, T2], b: [830, T2], speed: 120 }],
  },
  fog: {
    bands: [{ x: 200, y: 60, w: 180, h: 460, to: 420, period: 10 }, { x: 560, y: 60, w: 160, h: 300, to: 700, period: 8, phase: 0.5 }],
    beam: { x: 485, y: 70, center: 1.57, sweep: 1.1, speed: 0.6, rest: 1.57 },
  },
  wind: { gusts: [{ dir: -1, force: 200, dur: 1.8 }, { dir: 1, force: 250, dur: 1.6 }, { dir: -1, force: 150, dur: 2.2 }], calm: 3, start: 8 },
  shelters: [{ x: 16, y: 400, w: 200, h: 110 }],
  storm: { every: 7 },
  rotors: [{ x: 310, y: T1 - 66, len: 44, speed: 1.9, stop: 'lens' }, { x: 640, y: T3 - 66, len: 40, speed: -2.3, stop: 'lens' }],
  locks: [
    { id: 'sol', label: 'First solenoid', x: 150, y: G, stages: [{ seq: 'ABCA', beat: 0.7, window: 0.23 }] },
    { id: 'pin', label: 'Central pin-lock', x: 600, y: T1, needs: ['sol'], stages: [{ seq: 'BACB', beat: 0.66, window: 0.22 }, { seq: 'CCABA', beat: 0.62, window: 0.21 }] },
    { id: 'lens', label: 'Fresnel lens alignment', x: 905, y: T3, needs: ['pin'], stages: [{ seq: 'ACBCAB', beat: 0.58, window: 0.2 }], effect: { lens: true } },
    { id: 'prism', label: 'Beacon-prism', x: 425, y: T4, needs: ['lens'], stages: [{ seq: 'ABC', beat: 0.6, window: 0.2 }] },
    { id: 'final', label: 'Final pulse sequence', x: 545, y: T4, needs: ['prism'], stages: [{ seq: 'ABAC', beat: 0.55, window: 0.19 }, { seq: 'CBABCA', beat: 0.52, window: 0.18 }, { seq: 'ABCABCBA', beat: 0.5, window: 0.17 }], effect: { finale: true } },
  ],
  tokens: [on(95, G), light(350, T1), on(460, T1), light(555, T1), [740, T2 - 10], light(930, T3), on(800, T3), light(680, T3), on(215, T3), on(262, T3), drop(610, 25), drop(275, 45)],
  checkpoints: [[540, T1], [880, T3], [595, T3]],
  exit: { x: 485, y: T4 },
  objectives: [
    { text: 'Activate the first magnetic solenoid', lock: 'sol' },
    { text: 'Unlock the central pin-lock assembly', lock: 'pin' },
    { text: 'Align the rotating Fresnel lenses', lock: 'lens' },
    { text: 'Activate the final beacon-prism', lock: 'prism' },
    { text: 'Complete the final rhythmic pulse sequence', lock: 'final' },
    { text: 'Step into the beacon core to restore the light', exit: true },
  ],
  tips: [{ x: 30, text: 'Five locks, wired in order. Start with the solenoid console beside you.', touch: 'Five locks, wired in order. Start with the solenoid console beside you.' }],
  stars: [3250, 4550],
};

// ============================================================================================
// LEVEL LIST
// ============================================================================================
const LEVELS = [Level1, Level2, Level3, Level4, Level5];
const LEVEL_COUNT = LEVELS.length;
const getLevel = (id) => LEVELS[id - 1];
/** What menus need to know about a level, without the layout. */
const LEVEL_META = LEVELS.map((l) => ({
  id: l.id, name: l.name, difficulty: l.difficulty, blurb: l.blurb, story: l.story,
  tokens: (l.tokens || []).length, countdown: l.countdown || 0, stars: l.stars,
}));

// ============================================================================================
// SCORING
// ============================================================================================
// Scoring: clean pulse sequences and speed are worth the most, then tokens, health and keeping tokens safe.
const fmtTime = (s) => {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** Running score shown in the HUD while playing. */
const liveScore = ({ objectives, sequences, tokens }) => objectives * 200 + sequences * 150 + tokens * 100;

/**
 * Final score for a completed level.
 * run = { time, par, objectives, sequences, mistakes, tokens, tokensLost, hp }
 */
function scoreRun(run) {
  const pace = Math.min(1.4, Math.max(0, (run.par * 2 - run.time) / run.par));     // 1 at par, 0 at twice par
  const parts = {
    objectives: run.objectives * 200,
    sequences: run.sequences * 150,
    tokens: run.tokens * 100,
    time: Math.round(pace * 500),
    health: run.hp * 150,
    rhythm: run.mistakes === 0 ? 400 : Math.max(0, 300 - run.mistakes * 75),       // clean sequences
    keeper: run.tokensLost === 0 ? 200 : 0,                                       // no token lost to wind or water
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/** One star for finishing, two and three for beating the level's score targets. */
const starsFor = (score, targets) => (score >= targets[1] ? 3 : score >= targets[0] ? 2 : 1);

// ============================================================================================
// DRAWING: SKY, SEA AND THE ROOM
// ============================================================================================
// The room itself: stone and brass walls, windows onto the storm, lighthouse machinery and the solid geometry.
// The static part is painted once per level into an offscreen canvas; sky, sea and moving details are redrawn.

const arch = (x, y, w, h) => ({ x, y, w, h });
const THEMES = {
  lens:  { wall: ['#1d2c40', '#0c1622'], block: '#27405a', accent: PAL.gold, dark: 0.3, horizon: 170, windows: [arch(70, 70, 120, 170), arch(770, 70, 120, 110)] },
  tidal: { wall: ['#123039', '#081a22'], block: '#184650', accent: PAL.teal, dark: 0.36, horizon: 150, windows: [arch(220, 60, 150, 130), arch(790, 60, 130, 150)] },
  fog:   { wall: ['#1c1e3c', '#0b0d1e'], block: '#292d58', accent: PAL.purple, dark: 0.42, horizon: 190, windows: [arch(40, 60, 110, 220)] },
  storm: { open: true, dark: 0.26, horizon: 330, accent: PAL.coral, windows: [] },
  prism: { wall: ['#161b3c', '#080b1c'], block: '#222a5e', accent: PAL.cyan, dark: 0.36, horizon: 150, windows: [arch(40, 60, 120, 150), arch(800, 110, 120, 110)] },
};
const archPath = (c, w) => { c.beginPath(); c.moveTo(w.x, w.y + w.h); c.lineTo(w.x, w.y + w.w / 2); c.arc(w.x + w.w / 2, w.y + w.w / 2, w.w / 2, Math.PI, 0); c.lineTo(w.x + w.w, w.y + w.h); c.closePath(); };

/** Stormy sky, sea, a distant ship and the far headland with its own small light. Drawn every frame. */
function drawSea(c, g, t) {
  const th = THEMES[g.lv.theme], hz = th.horizon, storm = !!g.lv.storm, flash = g.hazards.flash;
  c.save();
  if (!th.open) { c.beginPath(); for (const w of th.windows) { c.moveTo(w.x, w.y + w.h); c.lineTo(w.x, w.y + w.w / 2); c.arc(w.x + w.w / 2, w.y + w.w / 2, w.w / 2, Math.PI, 0); c.lineTo(w.x + w.w, w.y + w.h); c.closePath(); } c.clip(); }
  const sky = c.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, storm ? '#0a0f22' : '#0b1730'); sky.addColorStop(1, storm ? '#2a2a55' : '#27406a');
  c.fillStyle = sky; c.fillRect(0, 0, W, hz);
  if (!storm) { c.fillStyle = 'rgba(244,248,252,0.75)'; c.beginPath(); c.arc(140, hz - 110, 13, 0, TAU); c.fill(); }
  for (let i = 0; i < 7; i++) {                                    // clouds
    const x = ((hash(i) * W + t * (6 + i * 2) * (storm ? 3 : 1)) % (W + 300)) - 150, y = 30 + hash(i + 9) * (hz - 90);
    c.fillStyle = rgba(storm ? '#3a3866' : '#3c5680', 0.5); c.beginPath(); c.ellipse(x, y, 90 + hash(i + 3) * 70, 16 + hash(i + 5) * 14, 0, 0, TAU); c.fill();
  }
  if (flash > 0.02) { c.fillStyle = `rgba(244,248,252,${flash * 0.6})`; c.fillRect(0, 0, W, hz); if (flash > 0.6) { c.strokeStyle = PAL.white; c.lineWidth = 2; c.beginPath(); let x = 620, y = 0; c.moveTo(x, y); for (let i = 0; i < 7; i++) { x += (hash(i + Math.floor(t)) - 0.5) * 70; y += hz / 7; c.lineTo(x, y); } c.stroke(); } }
  c.fillStyle = '#060c18'; c.beginPath(); c.moveTo(W, hz); c.lineTo(W - 250, hz); c.lineTo(W - 190, hz - 26); c.lineTo(W - 90, hz - 38); c.lineTo(W, hz - 30); c.fill();   // headland
  c.fillRect(W - 128, hz - 62, 6, 26);
  const sweep = Math.sin(t * 0.8);
  c.fillStyle = rgba(PAL.gold, 0.22 + 0.2 * Math.abs(sweep)); c.beginPath(); c.moveTo(W - 125, hz - 60); c.lineTo(W - 125 - 260 * sweep - 40, hz - 80 - 30 * sweep); c.lineTo(W - 125 - 260 * sweep + 40, hz - 40); c.fill();
  const sx = ((t * 5) % (W + 200)) - 100;                          // a ship far out
  c.fillStyle = '#050a14'; c.beginPath(); c.moveTo(sx - 22, hz - 2); c.lineTo(sx + 22, hz - 2); c.lineTo(sx + 16, hz + 4); c.lineTo(sx - 16, hz + 4); c.fill(); c.fillRect(sx - 2, hz - 14, 3, 12);
  const sea = c.createLinearGradient(0, hz, 0, H);
  sea.addColorStop(0, '#16436a'); sea.addColorStop(1, '#040b16');
  c.fillStyle = sea; c.fillRect(0, hz, W, H - hz);
  c.strokeStyle = 'rgba(244,248,252,0.28)'; c.lineWidth = 1.2;
  for (let k = 0; k < 9; k++) {                                    // waves, bigger toward the viewer
    const y = hz + 6 + k * k * 2.6, amp = 1.5 + k * (storm ? 1.3 : 0.6);
    c.beginPath(); for (let x = 0; x <= W; x += 12) { const yy = y + Math.sin(x * 0.02 + t * (1.2 + k * 0.15) + k) * amp; if (x) c.lineTo(x, yy); else c.moveTo(x, yy); } c.stroke();
  }
  c.restore();
}

function blocks(c, th, seed) {
  const g = c.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, th.wall[0]); g.addColorStop(1, th.wall[1]);
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  for (let row = 0; row < 14; row++) for (let col = 0; col < 13; col++) {      // stone courses
    const x = col * 78 + (row % 2) * 39 - 39, y = 24 + row * 37, k = hash(seed + row * 31 + col);
    c.fillStyle = rgba(th.block, 0.18 + k * 0.4); c.fillRect(x + 1, y + 1, 76, 35);
    c.strokeStyle = 'rgba(2,6,12,0.55)'; c.lineWidth = 1; c.strokeRect(x + 0.5, y + 0.5, 77, 36);
    if (k > 0.9) { c.strokeStyle = 'rgba(0,0,0,0.4)'; c.beginPath(); c.moveTo(x + 12, y + 6); c.lineTo(x + 26, y + 18); c.lineTo(x + 20, y + 30); c.stroke(); }
  }
}
const pipe = (c, x1, y1, x2, y2, r, color) => {
  c.lineCap = 'butt'; c.strokeStyle = '#04080f'; c.lineWidth = r * 2 + 3; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
  c.strokeStyle = color; c.lineWidth = r * 2; c.stroke();
  c.strokeStyle = 'rgba(244,248,252,0.18)'; c.lineWidth = r * 0.5; c.beginPath(); c.moveTo(x1, y1 - r * 0.4); c.lineTo(x2, y2 - r * 0.4); c.stroke();
};
/** A Fresnel lens: concentric glass rings in a brass frame. */
function lensRings(c, x, y, r, a) {
  for (let i = 0; i < 6; i++) { c.strokeStyle = rgba(i % 2 ? PAL.cyan : PAL.gold, a * (0.25 + i * 0.08)); c.lineWidth = 3; c.beginPath(); c.ellipse(x, y, r * (1 - i * 0.15), r * (1 - i * 0.15) * 1.25, 0, 0, TAU); c.stroke(); }
  c.strokeStyle = rgba('#b8893e', Math.min(1, a + 0.3)); c.lineWidth = 5; c.beginPath(); c.ellipse(x, y, r + 5, r * 1.25 + 5, 0, 0, TAU); c.stroke();
}

function decor(c, lv, th) {
  const id = lv.theme;
  if (id === 'lens') {
    pipe(c, 16, 42, 944, 42, 6, '#7a5a2a'); lensRings(c, 480, 210, 100, 0.5);
    c.fillStyle = '#0a121c'; c.fillRect(470, 344, 20, 160); c.fillRect(440, 496, 80, 8);
    for (let i = 0; i < 9; i++) { c.fillStyle = '#131f2e'; c.fillRect(200 + i * 14, 470 - i * 4, 60 - i * 2, 5); }   // stair
  } else if (id === 'tidal') {
    pipe(c, 16, 40, 944, 40, 7, '#1d5a5c'); pipe(c, 410, 48, 410, 300, 5, '#1d5a5c');
    for (let x = 30; x < W - 30; x += 46) { c.fillStyle = '#051015'; c.fillRect(x, 512, 30, 4); }
  } else if (id === 'fog') {
    for (const x of [300, 560, 800]) { c.fillStyle = '#0a0c1c'; c.fillRect(x, 24, 10, 60); }
    lensRings(c, 735, 120, 34, 0.6);
  } else if (id === 'storm') {
    const tw = c.createLinearGradient(0, 0, 210, 0); tw.addColorStop(0, '#1c2536'); tw.addColorStop(1, '#0c121e');     // the tower wall
    c.fillStyle = tw; c.beginPath(); c.moveTo(0, H); c.lineTo(0, 0); c.lineTo(150, 0); c.lineTo(205, H); c.fill();
    for (let y = 40; y < H; y += 56) { c.fillStyle = 'rgba(244,248,252,0.05)'; c.fillRect(0, y, 150 + y * 0.1, 3); }
    c.fillStyle = '#0a101a'; c.fillRect(40, 300, 44, 70); c.fillStyle = rgba(PAL.gold, 0.5); c.fillRect(46, 306, 32, 58);                 // lit doorway
  } else {
    pipe(c, 16, 40, 420, 40, 6, '#343a80'); pipe(c, 550, 40, 944, 40, 6, '#343a80');
    c.fillStyle = 'rgba(3,5,14,0.55)'; c.fillRect(440, 24, 90, 82);
  }
}

function geometry(c, g) {
  const th = THEMES[g.lv.theme];
  const sea = c.createLinearGradient(0, 504, 0, H); sea.addColorStop(0, '#0a2540'); sea.addColorStop(1, '#030912');           // the drop where there is no floor
  if (!th.open) { c.fillStyle = sea; c.fillRect(16, 504, W - 32, H - 504); }
  for (const s of g.staticSolids) {
    if (s.y <= 0 && s.h >= H) { if (!th.open) { c.fillStyle = '#060b14'; c.fillRect(s.x, 0, s.w, H); } continue; }
    if (s.y <= 0 && s.w >= W) { if (!th.open) { c.fillStyle = '#060b14'; c.fillRect(0, 0, W, s.h); c.fillStyle = rgba(PAL.steel, 0.3); c.fillRect(0, s.h - 2, W, 2); } continue; }
    const body = c.createLinearGradient(0, s.y, 0, s.y + Math.min(s.h, 60));
    body.addColorStop(0, '#34475c'); body.addColorStop(1, '#101a28');
    c.fillStyle = body; c.fillRect(s.x, s.y, s.w, s.h);
    c.fillStyle = rgba(PAL.gold, 0.35); c.fillRect(s.x, s.y, s.w, 2);
    c.strokeStyle = 'rgba(0,0,0,0.35)'; c.lineWidth = 1;
    for (let x = s.x + 26; x < s.x + s.w - 4; x += 52) { c.beginPath(); c.moveTo(x + 0.5, s.y + 6); c.lineTo(x + 0.5, s.y + s.h); c.stroke(); }
  }
  for (const o of g.staticOneways) {                          // iron gallery walkways
    c.fillStyle = '#0a121c'; c.fillRect(o.x, o.y + 3, o.w, 7);
    c.fillStyle = '#4a5f75'; c.fillRect(o.x, o.y, o.w, 4);
    c.fillStyle = rgba(PAL.white, 0.4); c.fillRect(o.x, o.y, o.w, 1);
    c.fillStyle = '#0a121c'; for (let x = o.x + 5; x < o.x + o.w - 3; x += 9) c.fillRect(x, o.y + 1.5, 5, 1.5);
    c.strokeStyle = '#1e2b3b'; c.lineWidth = 2;
    for (const x of [o.x + 8, o.x + o.w - 8]) { c.beginPath(); c.moveTo(x, o.y + 10); c.lineTo(x + (x < o.x + o.w / 2 ? 10 : -10), o.y + 22); c.stroke(); }
  }
}

/** Build (or reuse) the static layer for the current level and canvas size. */
function staticLayer(g) {
  const key = `${g.lv.id}:${g.ctx.canvas.width}`;
  if (g.bg && g.bg.key === key) return g.bg.canvas;
  const cv = document.createElement('canvas'); cv.width = g.ctx.canvas.width; cv.height = g.ctx.canvas.height;
  const c = cv.getContext('2d'), th = THEMES[g.lv.theme];
  c.scale(g.scale, g.scale);
  if (!th.open) blocks(c, th, g.lv.id * 100);
  decor(c, g.lv, th);
  for (const w of th.windows) {                                // cut the arched windows out and frame them
    c.save(); c.globalCompositeOperation = 'destination-out'; archPath(c, w); c.fill(); c.restore();
    c.strokeStyle = '#04080f'; c.lineWidth = 9; archPath(c, w); c.stroke(); c.strokeStyle = '#7a5a2a'; c.lineWidth = 3; c.stroke();
    c.strokeStyle = '#04080f'; c.lineWidth = 3; c.beginPath(); c.moveTo(w.x + w.w / 2, w.y); c.lineTo(w.x + w.w / 2, w.y + w.h); c.moveTo(w.x, w.y + w.h * 0.55); c.lineTo(w.x + w.w, w.y + w.h * 0.55); c.stroke();
  }
  geometry(c, g);
  g.bg = { key, canvas: cv };
  return cv;
}

/** Moving background details: lamps, turning gears, the prism core, drifting motes. */
function drawAmbient(c, g, t) {
  const lv = g.lv, id = lv.theme, th = THEMES[id];
  c.save();
  if (id === 'tidal') for (const [x, y, r, sp] of [[300, 300, 54, 0.4], [372, 348, 30, -0.72], [860, 300, 40, 0.5]]) {     // tide gears
    c.save(); c.translate(x, y); c.rotate(t * sp); c.fillStyle = '#0b2027'; c.strokeStyle = '#1d5a5c'; c.lineWidth = 3;
    c.beginPath(); for (let i = 0; i < 24; i++) { const a = (i / 24) * TAU, rr = i % 2 ? r : r - 7; c.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); } c.closePath(); c.fill(); c.stroke();
    c.beginPath(); c.arc(0, 0, r * 0.3, 0, TAU); c.stroke(); c.restore();
  }
  c.globalCompositeOperation = 'lighter';
  const lamps = id === 'lens' ? [[300, 30], [660, 30]] : id === 'tidal' ? [[560, 30], [130, 30]] : id === 'fog' ? [[305, 84], [565, 84], [805, 84]] : id === 'prism' ? [[250, 30], [720, 30]] : [[62, 300]];
  lamps.forEach(([x, y], i) => {
    const on = 0.8 + 0.2 * Math.sin(t * 3 + i * 2) * (Math.sin(t * 17 + i) > 0.92 ? 0.3 : 1), col = g.finale ? PAL.gold : id === 'fog' ? PAL.purple : PAL.gold;
    const lg = c.createRadialGradient(x, y, 2, x, y + 30, 170);
    lg.addColorStop(0, rgba(col, 0.26 * on)); lg.addColorStop(1, rgba(col, 0));
    c.fillStyle = lg; c.fillRect(x - 180, y - 20, 360, 230);
    c.fillStyle = rgba(col, 0.9 * on); c.beginPath(); c.arc(x, y + 2, 3.5, 0, TAU); c.fill();
  });
  if (id === 'lens') lensRings(c, 480, 210, 100, 0.12 + 0.08 * Math.sin(t * 1.5) + (g.locks.doneCount ? 0.3 : 0));
  if (id === 'prism') {                                          // the beacon-prism: dark until the final sequence
    const lit = g.finale ? 1 : g.locks.doneCount / 6, x = 485, y = 64, pulse = 0.6 + 0.4 * Math.sin(t * (g.finale ? 9 : 2));
    const pg = c.createRadialGradient(x, y, 0, x, y, 150 + lit * 200);
    pg.addColorStop(0, rgba(g.finale ? PAL.gold : PAL.cyan, (0.15 + lit * 0.5) * pulse)); pg.addColorStop(1, rgba(PAL.cyan, 0));
    c.fillStyle = pg; c.fillRect(x - 360, y - 100, 720, 460);
    c.fillStyle = rgba(g.finale ? PAL.gold : PAL.cyan, 0.35 + lit * 0.5); c.beginPath(); c.moveTo(x, y - 34); c.lineTo(x + 26, y); c.lineTo(x, y + 34); c.lineTo(x - 26, y); c.fill();
    lensRings(c, x, y, 34, 0.25 + lit * 0.5);
  }
  c.globalCompositeOperation = 'source-over';
  for (let i = 0; i < 20; i++) {                                 // dust in the lamplight
    const x = (hash(i * 3 + lv.id) * W + t * (4 + hash(i) * 8)) % W, y = 40 + ((hash(i * 7) * 460 + Math.sin(t * 0.5 + i) * 14) % 460);
    c.fillStyle = `rgba(244,248,252,${0.05 + hash(i * 13) * 0.14})`; c.fillRect(x, y, 1.4, 1.4);
  }
  c.restore();
}

// ============================================================================================
// DRAWING: CIRCUIT, MACHINERY, HAZARDS, FOG, WEATHER
// ============================================================================================
// Everything in the room that changes: the solenoid circuit, magnetic plates, pin-locks, barriers,
// tokens, platforms, hazards, the tide, fog, wind and rain.

const rbox = (c, x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); };
const glow = (c, x, y, r, color, a) => { const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba(color, a)); g.addColorStop(1, rgba(color, 0)); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); };
const DISPLAY = '"Barlow Semi Condensed", sans-serif';

/** Wires from each lock to the nodes, then the magnetic plates and sliding platforms they drive. */
function drawCircuit(c, g, t) {
  const s = g.solenoid;
  c.lineWidth = 1.5;
  for (const l of g.locks.locks) for (const n of s.nodes) {                 // connection lines
    const live = n.id === s.active || (g.locks.run?.lock === l);
    c.strokeStyle = rgba(l.done ? PAL.teal : NODES[n.id].color, live ? 0.5 : 0.14); c.setLineDash([3, 6]); c.lineDashOffset = -t * (live ? 30 : 6);
    c.beginPath(); c.moveTo(n.x, n.y); c.lineTo(n.x, l.y - 60); c.lineTo(l.x, l.y - 60); c.lineTo(l.x, l.y - 44); c.stroke();
  }
  c.setLineDash([]);
  for (const p of s.plates) {
    const col = p.node ? NODES[p.node].color : PAL.gold;
    if (!p.solid) {                                                          // an indicator only: the plate is not there yet
      const blink = g.lv.theme === 'fog' ? (Math.sin(t * 1.6 + p.x) > -0.2 ? 1 : 0.15) : 1;
      c.strokeStyle = rgba(col, 0.4 * blink); c.setLineDash([5, 5]); c.strokeRect(p.x + 0.5, p.y + 0.5, p.w - 1, 8); c.setLineDash([]);
      if (p.node) { c.fillStyle = rgba(col, 0.55 * blink); c.font = `700 9px ${DISPLAY}`; c.textAlign = 'center'; c.fillText(p.node, p.x + p.w / 2, p.y + 8); }
      continue;
    }
    const fade = p.node && s.timer < 0.9 ? (Math.sin(t * 30) > 0 ? 1 : 0.35) : 1;
    glow(c, p.x + p.w / 2, p.y + 4, p.w * 0.7, col, 0.3 * fade);
    c.fillStyle = rgba(col, 0.85 * fade); rbox(c, p.x, p.y, p.w, 8, 3); c.fill();
    c.fillStyle = rgba(PAL.white, 0.8 * fade); c.fillRect(p.x + 3, p.y + 1, p.w - 6, 1.5);
    c.fillStyle = '#06101c'; for (let x = p.x + 8; x < p.x + p.w - 6; x += 12) c.fillRect(x, p.y + 4, 6, 2);
  }
  for (const sl of s.sliders) {                                              // platforms pushed along a rail by the plungers
    c.strokeStyle = rgba(PAL.steel, 0.4); c.lineWidth = 2; c.beginPath(); c.moveTo(sl.a[0], sl.a[1] + 14); c.lineTo(sl.b[0] + sl.w, sl.b[1] + 14); c.stroke();
    for (const [id, pos] of [['A', sl.a], ['B', sl.b]]) { c.fillStyle = rgba(NODES[id].color, 0.7); c.fillRect(pos[0] + sl.w / 2 - 3, pos[1] + 12, 6, 5); }
    c.fillStyle = '#0a121c'; rbox(c, sl.x, sl.y + 3, sl.w, 9, 3); c.fill();
    c.fillStyle = '#56708a'; c.fillRect(sl.x, sl.y, sl.w, 4); c.fillStyle = rgba(PAL.white, 0.5); c.fillRect(sl.x, sl.y, sl.w, 1);
    const col = s.active ? NODES[s.active].color : PAL.steel; c.fillStyle = col; c.fillRect(sl.x + 4, sl.y + 6, 6, 3); c.fillRect(sl.x + sl.w - 10, sl.y + 6, 6, 3);
  }
  for (const n of s.nodes) {                                                 // the node emitters: coil, plunger, letter
    const col = NODES[n.id].color, on = n.id === s.active, jam = g.hazards.jammed(n.id);
    glow(c, n.x, n.y, 30 + n.glow * 26, jam ? PAL.coral : col, 0.25 + n.glow * 0.5);
    c.fillStyle = '#0a121c'; c.beginPath(); c.arc(n.x, n.y, 15, 0, TAU); c.fill();
    c.strokeStyle = rgba(col, on ? 1 : 0.55); c.lineWidth = 2.5; c.stroke();
    for (let i = 0; i < 3; i++) { c.strokeStyle = rgba('#b8893e', 0.8); c.lineWidth = 1.5; c.beginPath(); c.arc(n.x, n.y, 10 - i * 2.4, 0, TAU); c.stroke(); }
    c.fillStyle = '#c8d3dc'; c.fillRect(n.x - 2.5, n.y + 13 + n.plunger * 7, 5, 9);     // plunger kicks out on a pulse
    if (on) { c.strokeStyle = col; c.lineWidth = 2; c.beginPath(); c.arc(n.x, n.y, 20, -TAU / 4, -TAU / 4 + TAU * s.fraction); c.stroke(); }
    c.fillStyle = jam ? PAL.coral : PAL.white; c.font = `700 12px ${DISPLAY}`; c.textAlign = 'center'; c.fillText(n.id, n.x, n.y + 4);
  }
}

function drawMachines(c, g, t) {
  const o = g.objects, k = g.locks, blink = Math.sin(t * 6) > 0;
  for (const cp of o.checkpoints) {                                          // lantern posts
    c.fillStyle = '#17212d'; c.fillRect(cp.x - 2, cp.y - 32, 4, 32);
    c.fillStyle = cp.on ? PAL.gold : '#3a4856'; rbox(c, cp.x - 5, cp.y - 44, 10, 13, 3); c.fill();
    if (cp.on) glow(c, cp.x, cp.y - 38, 26, PAL.gold, 0.5);
  }
  for (const l of k.locks) {                                                 // pin-lock consoles
    const locked = !l.done && !!k.missing(l), col = l.done ? PAL.teal : locked ? PAL.coral : PAL.gold, active = k.run?.lock === l;
    c.fillStyle = '#0c1622'; rbox(c, l.x - 18, l.y - 46, 36, 46, 5); c.fill();
    c.strokeStyle = rgba(col, active || blink || l.done ? 0.95 : 0.5); c.lineWidth = 1.6; c.stroke();
    const pins = l.stages[Math.min(l.stage, l.stages.length - 1)].seq.length, done = l.done ? pins : active ? k.run.step : 0;
    for (let i = 0; i < pins; i++) {                                         // the pins retract one by one
      const x = l.x - 13 + (26 / Math.max(1, pins - 1)) * i * (pins > 1 ? 1 : 0), up = i < done;
      c.fillStyle = up ? PAL.teal : '#c8d3dc'; c.fillRect(x - 1.5, l.y - 38 + (up ? 0 : 9), 3, up ? 6 : 14);
    }
    c.fillStyle = col; c.fillRect(l.x - 12, l.y - 12, 24, 3);
    for (let i = 0; i < l.stages.length; i++) { c.fillStyle = i < l.stage ? PAL.teal : '#33475a'; c.fillRect(l.x - 12 + i * 9, l.y - 7, 6, 3); }
    glow(c, l.x, l.y - 26, 36 + l.flash * 20, l.flash > 0.05 ? PAL.coral : col, 0.2 + l.flash * 0.4);
  }
  for (const d of o.doors) {                                                 // magnetic barriers
    c.fillStyle = '#0a121c'; c.fillRect(d.x - 2, d.y - d.h - 5, d.w + 4, 5); c.fillRect(d.x - 2, d.y - 3, d.w + 4, 3);
    const a = 1 - d.open;
    if (a > 0.02) {
      c.fillStyle = rgba(PAL.coral, 0.25 * a); c.fillRect(d.x, d.y - d.h, d.w, d.h);
      c.strokeStyle = rgba(PAL.coral, 0.9 * a); c.lineWidth = 1.5;
      for (let i = 0; i < 4; i++) { const x = d.x + 1.5 + i * 3; c.beginPath(); c.moveTo(x, d.y - d.h); for (let y = d.y - d.h; y <= d.y; y += 8) c.lineTo(x + Math.sin(y * 0.3 + t * 12 + i) * 1.6, y); c.stroke(); }
      glow(c, d.x + d.w / 2, d.y - d.h / 2, 46, PAL.coral, 0.25 * a);
    }
  }
  const e = o.exit, col = e.ready ? PAL.gold : PAL.steel;                    // the exit: an arched lighthouse door
  c.fillStyle = '#070d16'; c.beginPath(); c.moveTo(e.x - 20, e.y); c.lineTo(e.x - 20, e.y - 40); c.arc(e.x, e.y - 40, 20, Math.PI, 0); c.lineTo(e.x + 20, e.y); c.fill();
  c.strokeStyle = col; c.lineWidth = 2; c.stroke();
  if (e.ready) { c.fillStyle = rgba(PAL.gold, 0.3 + 0.5 * e.open); c.beginPath(); c.moveTo(e.x - 14, e.y); c.lineTo(e.x - 14, e.y - 40); c.arc(e.x, e.y - 40, 14, Math.PI, 0); c.lineTo(e.x + 14, e.y); c.fill(); glow(c, e.x, e.y - 30, 80, PAL.gold, 0.35); }
  else { c.strokeStyle = rgba(PAL.steel, 0.7); c.lineWidth = 2; c.beginPath(); c.moveTo(e.x, e.y); c.lineTo(e.x, e.y - 58); c.stroke(); }
  c.fillStyle = col; c.font = `700 9px ${DISPLAY}`; c.textAlign = 'center'; c.fillText('EXIT', e.x, e.y - 66);
}

function drawPlatforms(c, g, t) {
  for (const cr of g.platforms.crumbles) {
    if (cr.state === 'gone') { c.strokeStyle = rgba(PAL.steel, 0.22); c.setLineDash([4, 4]); c.strokeRect(cr.x + 0.5, cr.y + 0.5, cr.w - 1, 6); c.setLineDash([]); continue; }
    const j = cr.state === 'shake' ? Math.sin(t * 70) * 1.6 : 0;
    c.fillStyle = cr.state === 'shake' ? '#6b4a3a' : '#414e5c'; c.fillRect(cr.x + 1, cr.y + j, cr.w - 2, 7);
    c.fillStyle = rgba(PAL.coral, 0.75); c.fillRect(cr.x + 1, cr.y + j, cr.w - 2, 1.5);
    c.strokeStyle = '#0a1016'; c.lineWidth = 1; c.beginPath();
    for (let i = 0; i < 3; i++) { const x = cr.x + 8 + hash(cr.x + i) * (cr.w - 16); c.moveTo(x, cr.y + j); c.lineTo(x + 4, cr.y + 4 + j); c.lineTo(x + 1, cr.y + 7 + j); }
    c.stroke();
  }
  for (const m of g.platforms.movers) {
    c.strokeStyle = rgba(PAL.steel, 0.28); c.lineWidth = 1; c.setLineDash([3, 5]); c.beginPath(); c.moveTo(m.ax + m.w / 2, m.ay + 5); c.lineTo(m.bx + m.w / 2, m.by + 5); c.stroke(); c.setLineDash([]);
    c.fillStyle = '#0a121c'; rbox(c, m.x, m.y + 3, m.w, 9, 3); c.fill();
    c.fillStyle = '#4a6078'; c.fillRect(m.x, m.y, m.w, 4); c.fillStyle = rgba(PAL.white, 0.5); c.fillRect(m.x, m.y, m.w, 1);
    c.fillStyle = PAL.purple; c.fillRect(m.x + 4, m.y + 6, 6, 3); c.fillRect(m.x + m.w - 10, m.y + 6, 6, 3);
  }
}

function drawTokens(c, g, t) {
  g.objects.tokens.forEach((k, i) => {
    if (k.taken || k.lost) return;
    const y = k.y + (k.light || k.falling || k.hung ? 0 : Math.sin(t * 2.6 + i) * 2.5), held = k.light && g.solenoid.holds(k.x, k.y);
    if (k.hung) { c.strokeStyle = rgba(PAL.steel, 0.6); c.lineWidth = 1; c.beginPath(); c.moveTo(k.x, 24); c.lineTo(k.x, y - 6); c.stroke(); }
    glow(c, k.x, y, 20, k.light ? PAL.white : PAL.cyan, 0.32);
    c.fillStyle = '#0a121c'; c.beginPath(); c.arc(k.x, y, 8, 0, TAU); c.fill();
    c.strokeStyle = k.light ? PAL.white : PAL.cyan; c.lineWidth = 2; c.stroke();
    c.fillStyle = PAL.gold; c.beginPath(); c.arc(k.x, y, 3, 0, TAU); c.fill();
    if (k.light) { c.strokeStyle = rgba(held ? PAL.teal : PAL.white, 0.8); c.lineWidth = 1; c.beginPath(); c.arc(k.x, y, 11, t * 2, t * 2 + (held ? TAU : 2)); c.stroke(); }
  });
}

function drawHazards(c, g, t) {
  const hz = g.hazards;
  for (const s of hz.sparks) {                                               // a live electrical circuit
    const y = s.y + s.h - 5;
    c.fillStyle = '#0a141d'; c.fillRect(s.x - 4, s.y + s.h - 9, 6, 9); c.fillRect(s.x + s.w - 2, s.y + s.h - 9, 6, 9);
    c.fillStyle = s.active || s.warn < 0.45 ? PAL.coral : '#5b2a33'; c.fillRect(s.x - 3, s.y + s.h - 11, 4, 3); c.fillRect(s.x + s.w - 1, s.y + s.h - 11, 4, 3);
    if (s.active) {
      glow(c, s.x + s.w / 2, y - 4, s.w, PAL.cyan, 0.4);
      for (let k = 0; k < 2; k++) { c.strokeStyle = k ? PAL.white : rgba(PAL.cyan, 0.8); c.lineWidth = k ? 1.2 : 3; c.beginPath(); c.moveTo(s.x, y - 3); for (let i = 1; i < 6; i++) c.lineTo(s.x + (s.w * i) / 6, y - 3 - Math.random() * (s.h - 6)); c.lineTo(s.x + s.w, y - 3); c.stroke(); }
    } else if (s.warn < 0.45 && Math.random() < 0.5) { c.fillStyle = PAL.white; c.fillRect(s.x + Math.random() * s.w, y - 4 - Math.random() * 6, 2, 2); }
  }
  for (const r of hz.rotors) {                                               // rotating Fresnel lens arms
    const cx = Math.cos(r.angle) * r.len, sy = Math.sin(r.angle) * r.len, safe = r.aligned;
    c.strokeStyle = '#0a121c'; c.lineWidth = 3; c.beginPath(); c.moveTo(r.x, r.y); c.lineTo(r.x, 24); c.stroke();
    c.strokeStyle = rgba(safe ? PAL.teal : PAL.gold, 0.9); c.lineWidth = 6; c.lineCap = 'round'; c.beginPath(); c.moveTo(r.x - cx, r.y - sy); c.lineTo(r.x + cx, r.y + sy); c.stroke();
    c.strokeStyle = rgba(PAL.white, 0.7); c.lineWidth = 1.5; c.stroke(); c.lineCap = 'butt';
    for (const side of [-1, 1]) { c.fillStyle = rgba(safe ? PAL.teal : PAL.coral, 0.9); c.beginPath(); c.arc(r.x + cx * side, r.y + sy * side, 5, 0, TAU); c.fill(); }
    c.save(); c.translate(r.x, r.y); c.scale(1, 0.8); lensRings(c, 0, 0, 11, 0.9); c.restore();
    if (!safe) glow(c, r.x, r.y, r.len + 10, PAL.gold, 0.1);
  }
}

function drawWater(c, g, t) {
  const y = g.hazards.waterY;
  if (y >= H) return;
  const surf = (x) => y + Math.sin(x * 0.045 + t * 2.2) * 2.5 + Math.sin(x * 0.11 - t * 3.1) * 1.2;
  c.beginPath(); c.moveTo(16, H); for (let x = 16; x <= W - 16; x += 8) c.lineTo(x, surf(x)); c.lineTo(W - 16, H); c.closePath();
  const wg = c.createLinearGradient(0, y, 0, H); wg.addColorStop(0, 'rgba(40,150,190,0.5)'); wg.addColorStop(1, 'rgba(6,30,60,0.8)');
  c.fillStyle = wg; c.fill();
  c.strokeStyle = 'rgba(244,248,252,0.6)'; c.lineWidth = 1.5; c.beginPath();
  for (let x = 16; x <= W - 16; x += 8) { const sy = surf(x); if (x === 16) c.moveTo(x, sy); else c.lineTo(x, sy); }
  c.stroke();
}

/** Fog bands on their own layer, with the lighthouse beam cutting through. */
function drawFog(c, g, t) {
  const f = g.fog;
  if (!f.bands.length) return;
  if (!g.fogCv) { g.fogCv = document.createElement('canvas'); g.fogCv.width = W / 2; g.fogCv.height = H / 2; }
  const fc = g.fogCv.getContext('2d');
  fc.setTransform(0.5, 0, 0, 0.5, 0, 0); fc.clearRect(0, 0, W, H); fc.globalCompositeOperation = 'source-over';
  for (const b of f.bands) {
    const lg = fc.createLinearGradient(b.x - 40, 0, b.x + b.w + 40, 0);
    lg.addColorStop(0, 'rgba(120,108,180,0)'); lg.addColorStop(0.2, 'rgba(150,140,205,0.94)'); lg.addColorStop(0.8, 'rgba(150,140,205,0.94)'); lg.addColorStop(1, 'rgba(120,108,180,0)');
    fc.fillStyle = lg; fc.fillRect(b.x - 40, b.y, b.w + 80, b.h);
    for (let i = 0; i < 7; i++) {                                           // refraction streaks drifting inside the band
      const yy = b.y + ((hash(i + b.w) * b.h + t * (10 + i * 3)) % b.h);
      fc.fillStyle = `rgba(244,248,252,${0.06 + hash(i) * 0.08})`; fc.fillRect(b.x - 10 + Math.sin(t + i) * 14, yy, b.w + 20, 5 + hash(i * 3) * 9);
    }
  }
  if (f.beam) {                                                               // the beam clears what it touches
    const bm = f.beam, a = bm.angle, sp = bm.spread || 0.2, L = 760;
    fc.globalCompositeOperation = 'destination-out';
    const bg = fc.createRadialGradient(bm.x, bm.y, 10, bm.x, bm.y, L); bg.addColorStop(0, 'rgba(0,0,0,0.95)'); bg.addColorStop(1, 'rgba(0,0,0,0.5)');
    fc.fillStyle = bg; fc.beginPath(); fc.moveTo(bm.x, bm.y); fc.lineTo(bm.x + Math.cos(a - sp) * L, bm.y + Math.sin(a - sp) * L); fc.lineTo(bm.x + Math.cos(a + sp) * L, bm.y + Math.sin(a + sp) * L); fc.fill();
  }
  c.save(); c.globalAlpha = f.thin; c.imageSmoothingEnabled = true; c.drawImage(g.fogCv, 0, 0, W, H); c.restore();
  if (f.beam) {                                                               // the beam itself, in gold
    const bm = f.beam, a = bm.angle, sp = bm.spread || 0.2, L = 760;
    c.save(); c.globalCompositeOperation = 'lighter';
    const lg = c.createRadialGradient(bm.x, bm.y, 6, bm.x, bm.y, L); lg.addColorStop(0, rgba(PAL.gold, 0.3)); lg.addColorStop(1, rgba(PAL.gold, 0));
    c.fillStyle = lg; c.beginPath(); c.moveTo(bm.x, bm.y); c.lineTo(bm.x + Math.cos(a - sp) * L, bm.y + Math.sin(a - sp) * L); c.lineTo(bm.x + Math.cos(a + sp) * L, bm.y + Math.sin(a + sp) * L); c.fill();
    c.restore();
  }
  for (const n of g.solenoid.nodes) glow(c, n.x, n.y, 22, NODES[n.id].color, 0.18 + n.glow * 0.5);       // node glows show through the fog
}

/** Wind streaks, a direction arrow during the warning, and rain. */
function drawWeather(c, g, t) {
  const w = g.wind;
  if (g.lv.storm) {
    c.strokeStyle = 'rgba(190,215,240,0.32)'; c.lineWidth = 1; c.beginPath();
    const lean = clamp(w.force / 240, -1, 1) * 16 + 4;
    for (let i = 0; i < 90; i++) { const x = (hash(i) * (W + 80) + t * (60 + lean * 6)) % (W + 80) - 40, y = (hash(i + 50) * H + t * (620 + hash(i) * 200)) % H; c.moveTo(x, y); c.lineTo(x + lean * 0.6, y + 13); }
    c.stroke();
  }
  if (!w.on) return;
  const dir = w.gust ? w.gust.dir : 1, power = w.phase === 'gust' ? Math.abs(w.force) / 240 : w.phase === 'warn' ? 0.25 : 0;
  if (power > 0.01) {
    c.strokeStyle = rgba(PAL.white, 0.16 + power * 0.3); c.lineWidth = 1.4; c.beginPath();
    for (let i = 0; i < 26; i++) {
      const sp = 260 + hash(i) * 300, x = ((hash(i + 7) * W + dir * t * sp) % W + W) % W, y = 40 + hash(i + 20) * 460, len = 20 + power * 70;
      c.moveTo(x, y); c.quadraticCurveTo(x + dir * len * 0.5, y + Math.sin(t * 3 + i) * 5, x + dir * len, y);
    }
    c.stroke();
  }
  for (const s of w.shelters) { c.strokeStyle = rgba(PAL.teal, 0.35); c.setLineDash([4, 6]); c.strokeRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1); c.setLineDash([]); c.fillStyle = rgba(PAL.teal, 0.7); c.font = `600 9px ${DISPLAY}`; c.textAlign = 'left'; c.fillText('WIND SHELTER', s.x + 6, s.y + 12); }
  if (w.phase === 'warn') {                                                    // which way the gust will come
    const x = dir > 0 ? 60 : W - 60, a = 0.5 + 0.5 * Math.sin(t * 20);
    c.fillStyle = rgba(PAL.purple, 0.5 + 0.4 * a); c.beginPath(); c.moveTo(x + dir * 26, 270); c.lineTo(x - dir * 10, 250); c.lineTo(x - dir * 10, 290); c.fill();
  }
}

function drawParticles(c, g) {
  for (const p of g.effects.list) {
    const a = Math.min(1, p.life / (p.max * 0.5));
    if (p.kind === 'text') {
      c.font = `700 13px ${DISPLAY}`; c.textAlign = 'center';
      c.fillStyle = `rgba(4,10,18,${0.7 * a})`; c.fillText(p.text, p.x + 1, p.y + 1);
      c.globalAlpha = a; c.fillStyle = p.color; c.fillText(p.text, p.x, p.y); c.globalAlpha = 1;
    } else if (p.kind === 'ring') {                                           // a magnetic pulse leaving a node
      const f = 1 - p.life / p.max;
      c.strokeStyle = rgba(NODES[p.id].color, 0.9 * (1 - f)); c.lineWidth = 3 * (1 - f) + 1; c.beginPath(); c.arc(p.x, p.y, 16 + f * 70, 0, TAU); c.stroke();
    } else { c.globalAlpha = a; c.fillStyle = p.color; c.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size); c.globalAlpha = 1; }
  }
}

/** The rhythm display while a pin-lock is engaged: the sequence, and a ring closing on each beat. */
function drawLockUI(c, g, t) {
  const r = g.locks.run;
  if (!r) return;
  const n = r.seq.length, tile = 30, gap = 6, wide = n * tile + (n - 1) * gap, x0 = W / 2 - wide / 2, y0 = 50, lead = r.t < -r.window;
  c.fillStyle = 'rgba(4,10,18,0.88)'; rbox(c, x0 - 96, y0 - 26, wide + 192, 92, 14); c.fill();
  c.strokeStyle = rgba(r.result === 'fail' && r.resultT > 0 ? PAL.coral : PAL.gold, 0.9); c.lineWidth = 1.5; c.stroke();
  c.fillStyle = PAL.white; c.font = `600 11px ${DISPLAY}`; c.textAlign = 'center';
  c.fillText(`${r.lock.label.toUpperCase()}   STEP ${r.lock.stage + 1} OF ${r.lock.stages.length}`, W / 2, y0 - 10);
  for (let i = 0; i < n; i++) {                                              // sequence tiles
    const id = r.seq[i], col = NODES[id].color, x = x0 + i * (tile + gap), done = i < r.step, cur = i === r.step;
    c.fillStyle = done ? rgba(PAL.teal, 0.9) : cur ? rgba(col, 0.3) : 'rgba(119,139,157,0.16)'; rbox(c, x, y0, tile, tile, 6); c.fill();
    c.strokeStyle = done ? PAL.teal : col; c.lineWidth = cur ? 2.5 : 1; c.stroke();
    c.fillStyle = done ? '#04221a' : col; c.font = `700 18px ${DISPLAY}`; c.fillText(id, x + tile / 2, y0 + 21);
    c.fillStyle = rgba(PAL.white, 0.55); c.font = `600 9px ${DISPLAY}`; c.fillText(g.touch ? '' : NODES[id].key, x + tile / 2, y0 + 42);
  }
  // The beat ring: it closes on the dial as the beat arrives. Pulse when it touches the bright band.
  const due = g.locks.due, col = NODES[due.node].color, cx = x0 - 52, cy = y0 + 18, R = 15;
  const far = clamp(due.in / r.beat, 0, 1);
  c.strokeStyle = rgba(col, 0.35); c.lineWidth = (r.window / r.beat) * 26 * 2; c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.stroke();
  c.strokeStyle = PAL.white; c.lineWidth = 2; c.beginPath(); c.arc(cx, cy, R + far * 26, 0, TAU); c.stroke();
  c.fillStyle = lead ? PAL.steel : col; c.font = `700 16px ${DISPLAY}`; c.fillText(lead ? String(Math.max(1, Math.ceil(-r.t / r.beat))) : due.node, cx, cy + 5.5);
  c.fillStyle = PAL.white; c.font = `600 10px ${DISPLAY}`;
  c.fillText(lead ? 'GET READY' : r.result === 'fail' && r.resultT > 0 ? 'RESET' : 'PULSE ON THE BEAT', x0 + wide + 50, y0 + 22);
}

// ============================================================================================
// DRAWING: THE EXPLORER
// ============================================================================================
// The lighthouse explorer in a yellow storm coat and sou'wester, with a pulse gauntlet on the leading arm.
// Posed by animation state: idle, walk, run, jump, fall, land, pulse, interact, damage, victory, defeat.

const limb = (c, x1, y1, x2, y2, w, color) => { c.strokeStyle = color; c.lineWidth = w; c.lineCap = 'round'; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); };

function drawPlayer(c, g, t) {
  const p = g.player, a = p.anim, at = p.animT;
  if (p.invuln > 0 && !p.dead && Math.floor(t * 16) % 2) return;       // blink while recovering
  const coat = a === 'damage' && Math.floor(t * 20) % 2 ? '#ffd9de' : '#e8b24e', dark = '#8a6522', boot = '#1b2634', skin = '#f1d3b4';
  const charge = g.pulse.lastT < 0.3 && g.pulse.last ? NODES[g.pulse.last].color : g.solenoid.active ? NODES[g.solenoid.active].color : PAL.steel;

  let lean = 0, bob = 0, legA = 0, legB = 0, armF = 0.25, armB = -0.2, tilt = 0, squash = 0;
  if (a === 'idle') bob = Math.sin(t * 2.2) * 0.8;
  else if (a === 'walk' || a === 'run') {
    const sp = a === 'run' ? 15 : 10, amp = a === 'run' ? 0.95 : 0.6, ph = at * sp;
    legA = Math.sin(ph) * amp; legB = -legA; armF = -legA * 0.9; armB = legA * 0.9; lean = a === 'run' ? 0.22 : 0.07; bob = Math.abs(Math.sin(ph)) * (a === 'run' ? 2 : 1);
  } else if (a === 'jump') { legA = 0.5; legB = -0.25; armF = -2.2; armB = -1.9; lean = 0.08; }
  else if (a === 'fall') { legA = -0.35; legB = 0.4; armF = -2.6; armB = -2.5; }
  else if (a === 'land') { squash = 3; legA = 0.5; legB = -0.5; armF = 0.7; armB = -0.7; }
  else if (a === 'pulse') { armF = -1.5; lean = -0.06; }
  else if (a === 'interact') { armF = -1.35 + Math.sin(t * 12) * 0.12; armB = -1.0; lean = 0.1; }
  else if (a === 'damage') { lean = -0.4; armF = -2.2 + Math.sin(t * 30) * 0.5; armB = -2.4; legA = 0.5; legB = -0.4; }
  else if (a === 'victory') { armF = -2.8 + Math.sin(t * 8) * 0.2; armB = -2.8 - Math.sin(t * 8) * 0.2; bob = -Math.abs(Math.sin(t * 6)) * 4; }
  else if (a === 'defeat') { tilt = clamp(p.deadT / 0.6, 0, 1) * 1.45; armF = -0.8; armB = -1.2; legA = 0.3; legB = -0.2; }

  const fx = p.x + p.w / 2, fy = p.y + p.h;
  c.save();
  c.translate(fx, fy);
  c.fillStyle = 'rgba(0,0,0,0.3)'; c.beginPath(); c.ellipse(0, 1, 10, 2.5, 0, 0, TAU); c.fill();
  c.scale(p.face, 1);
  if (tilt) { c.translate(-4, -4); c.rotate(-tilt); }
  c.rotate(lean);
  const hipY = -14 - bob + squash;
  for (const [ang, col] of [[legB, '#2c3e52'], [legA, '#3b5168']]) {                       // legs
    const kx = Math.sin(ang) * 7, ky = hipY + Math.cos(ang) * 7, fx2 = kx + Math.sin(ang * 0.5) * 5, fy2 = Math.min(0, ky + 8);
    limb(c, 0, hipY, kx, ky, 5, col); limb(c, kx, ky, fx2, fy2, 4.5, col); limb(c, fx2 - 1, fy2, fx2 + 3.5, fy2, 3.5, boot);
  }
  limb(c, -1, hipY - 12, -1 + Math.sin(armB) * 8, hipY - 12 + Math.cos(armB) * 8, 4, dark);   // back arm
  c.fillStyle = coat; c.beginPath(); c.moveTo(-6, hipY - 16); c.lineTo(6, hipY - 16); c.lineTo(8, hipY + 4); c.lineTo(-8, hipY + 4); c.closePath(); c.fill();   // coat
  c.fillStyle = dark; c.fillRect(-0.7, hipY - 14, 1.4, 16);
  c.fillStyle = skin; c.beginPath(); c.arc(1, hipY - 21, 5.5, 0, TAU); c.fill();                // face
  c.fillStyle = '#1b2634'; c.fillRect(3.5, hipY - 22.5, 1.6, 1.8);
  c.fillStyle = coat; c.beginPath(); c.ellipse(0, hipY - 24.5, 9, 3, -0.12, 0, TAU); c.fill();  // sou'wester brim
  c.beginPath(); c.arc(0, hipY - 25.5, 5.6, Math.PI, 0); c.fill();
  const ex = 1 + Math.sin(armF) * 8.5, ey = hipY - 12 + Math.cos(armF) * 8.5;                // front arm and gauntlet
  limb(c, 1, hipY - 12, ex, ey, 4.2, coat);
  c.fillStyle = '#243447'; c.beginPath(); c.arc(ex, ey, 3, 0, TAU); c.fill();
  c.fillStyle = charge; c.beginPath(); c.arc(ex, ey, 1.6, 0, TAU); c.fill();
  c.restore();

  if (!p.dead) {                                             // glow from the gauntlet
    const hx = fx + p.face * 6, hy = fy - 22;
    c.save(); c.globalCompositeOperation = 'lighter';
    const gl = c.createRadialGradient(hx, hy, 0, hx, hy, 50); gl.addColorStop(0, rgba(charge === PAL.steel ? PAL.gold : charge, 0.22)); gl.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = gl; c.fillRect(hx - 50, hy - 50, 100, 100);
    c.restore();
  }
}

// ============================================================================================
// DRAWING: ONE FRAME
// ============================================================================================
// Draws one frame. Order: sky and sea, the static room, the circuit, machinery, platforms, tokens,
// hazards, the player, the tide, fog, weather, particles, lighting, then the rhythm display and intro.

function wrap(c, text, x, y, maxW, lineH) {
  let line = '';
  for (const word of text.split(' ')) {
    if (c.measureText(line + word).width > maxW && line) { c.fillText(line.trim(), x, y); y += lineH; line = ''; }
    line += word + ' ';
  }
  c.fillText(line.trim(), x, y);
}

function drawPrompt(c, g, t) {
  const tg = g.objects.target;
  if (!tg || g.state !== 'play' || g.locks.run) return;
  const x = tg.x, y = tg.y - 64 + Math.sin(t * 5) * 1.5, blocked = !!g.objects.blocked;
  c.fillStyle = 'rgba(4,10,18,0.9)'; c.beginPath(); c.arc(x, y, 11, 0, Math.PI * 2); c.fill();
  c.strokeStyle = blocked ? PAL.coral : PAL.gold; c.lineWidth = 1.5; c.stroke();
  c.fillStyle = blocked ? PAL.coral : PAL.white; c.textAlign = 'center'; c.font = '700 13px "Barlow Semi Condensed", sans-serif';
  c.fillText(blocked ? '×' : g.touch ? '●' : 'E', x, y + 4.5);
}

function drawIntro(c, g) {
  const t = g.stateT, lv = g.lv, out = clamp((t - 2.1) / 0.5, 0, 1), a = clamp(t / 0.35, 0, 1) * (1 - out);
  c.fillStyle = `rgba(4,8,16,${0.8 * (1 - out)})`; c.fillRect(0, 0, W, H);
  const bar = 70 * (1 - out);
  c.fillStyle = '#02050a'; c.fillRect(0, 0, W, bar); c.fillRect(0, H - bar, W, bar);
  c.globalAlpha = a; c.textAlign = 'left';
  const x = 110 + (1 - clamp(t / 0.5, 0, 1)) * 30;
  c.fillStyle = PAL.gold; c.fillRect(x, 196, 4, 124);
  c.fillStyle = PAL.cyan; c.font = '700 20px "Barlow Semi Condensed", sans-serif'; c.fillText(`LEVEL 0${lv.id}   ${lv.difficulty.toUpperCase()}`, x + 20, 214);
  c.fillStyle = PAL.white; c.font = '700 50px "Cinzel", serif'; c.fillText(lv.name.toUpperCase(), x + 18, 270);
  c.fillStyle = rgba(PAL.white, 0.8); c.font = '500 17px "Barlow Semi Condensed", sans-serif'; wrap(c, lv.story, x + 20, 302, 620, 22);
  if (lv.countdown) { c.fillStyle = PAL.coral; c.font = '600 15px "Barlow Semi Condensed", sans-serif'; c.fillText(`The lighthouse shuts down in ${lv.countdown} seconds`, x + 20, 356); }
  c.globalAlpha = 1;
}

function renderGame(c, g) {
  const t = g.clock, th = THEMES[g.lv.theme], fx = g.effects;
  c.setTransform(g.scale, 0, 0, g.scale, 0, 0);
  c.fillStyle = PAL.navy; c.fillRect(0, 0, W, H);
  c.save();
  const sh = fx.shake + (g.finale && !g.paused ? 1 + Math.max(0, Math.sin(t * 0.9)) : 0);
  if (sh > 0.1 && !g.preview) c.translate((Math.random() - 0.5) * sh, (Math.random() - 0.5) * sh);

  drawSea(c, g, t);
  c.drawImage(staticLayer(g), 0, 0, W, H);
  drawAmbient(c, g, t);
  drawMachines(c, g, t);
  drawCircuit(c, g, t);
  drawPlatforms(c, g, t);
  drawTokens(c, g, t);
  drawHazards(c, g, t);
  if (!g.preview) drawPlayer(c, g, t);
  drawWater(c, g, t);
  drawFog(c, g, t);
  drawWeather(c, g, t);
  drawParticles(c, g);
  c.restore();

  const p = g.player, lx = p.x + p.w / 2, ly = p.y + 8;                  // the room is dim away from the explorer
  const dark = c.createRadialGradient(lx, ly, 80, lx, ly, 540);
  dark.addColorStop(0, 'rgba(4,8,16,0)'); dark.addColorStop(1, `rgba(4,8,16,${g.preview ? 0.12 : th.dark})`);
  c.fillStyle = dark; c.fillRect(0, 0, W, H);
  if (g.hazards.flash > 0.02) { c.fillStyle = `rgba(244,248,252,${g.hazards.flash * 0.22})`; c.fillRect(0, 0, W, H); }
  if (g.finale) { c.fillStyle = rgba(PAL.gold, 0.05 + 0.05 * Math.sin(t * 5)); c.fillRect(0, 0, W, H); }
  if (fx.flash > 0.01) { c.fillStyle = rgba(fx.flashColor, fx.flash * 0.5); c.fillRect(0, 0, W, H); }
  if (g.state === 'dying') { c.fillStyle = `rgba(4,6,10,${clamp(g.stateT / 1.7, 0, 1) * 0.8})`; c.fillRect(0, 0, W, H); }

  drawPrompt(c, g, t);
  drawLockUI(c, g, t);
  if (g.state === 'intro') drawIntro(c, g);
}

// ============================================================================================
// SOUND
// ============================================================================================
// All sound is synthesised with the Web Audio API: one ambient scene per screen plus sound effects.
// Nothing plays until the first click, tap or key press.

const SCENES = {
  menu:  { drone: [[55, 'sine', 0.45], [82.4, 'sine', 0.25], [110.3, 'triangle', 0.08]], cutoff: 400, bed: ['low', 340, 0.32], events: ['wave', 'windHowl', 'hum', 'bell'] },
  l1:    { drone: [[65.4, 'sine', 0.4], [98, 'sine', 0.22], [196, 'triangle', 0.05]], cutoff: 420, bed: ['low', 300, 0.2], events: ['wave', 'hum', 'bell'] },
  l2:    { drone: [[49, 'sine', 0.45], [73.4, 'sine', 0.25], [110, 'triangle', 0.07]], cutoff: 360, bed: ['low', 520, 0.34], events: ['slosh', 'creak', 'wave', 'gearTick'] },
  l3:    { drone: [[58.3, 'sine', 0.4], [87.3, 'sine', 0.2], [116.5, 'triangle', 0.07], [174.6, 'sine', 0.05]], cutoff: 320, bed: ['low', 260, 0.2], events: ['foghorn', 'windHowl', 'mystery'] },
  l4:    { drone: [[41.2, 'sawtooth', 0.16], [61.7, 'sine', 0.3]], cutoff: 360, bed: ['low', 700, 0.4], rain: 0.2, events: ['windHowl', 'creak', 'alarm'] },
  l5:    { drone: [[36.7, 'sawtooth', 0.2], [55, 'sine', 0.32], [110.6, 'triangle', 0.1], [164.8, 'sine', 0.07], [220, 'sine', 0.05]], cutoff: 480, bed: ['low', 480, 0.3], rain: 0.1, events: ['pulse', 'windHowl', 'strings', 'charge'] },
  win:   { drone: [[65.4, 'sine', 0.4], [98, 'sine', 0.3], [130.8, 'triangle', 0.14], [164.8, 'sine', 0.1]], cutoff: 900, bed: ['low', 300, 0.16], events: ['chime', 'wave'] },
};

class AudioManager {
  constructor() {
    this.ctx = null; this.settings = { music: 0.6, sfx: 0.8, musicOn: true, soundOn: true };
    this.scene = null; this.wanted = null; this.live = null; this.paused = false;
    this.tension = 0; this.finale = false;
    this.last = {}; this.timer = null; this.clock = {};
  }

  /** Call from a user gesture. Creates the audio context the first time. */
  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain(); this.master.connect(this.ctx.destination);
        this.musicBus = this.ctx.createGain(); this.musicBus.connect(this.master);
        this.sfxBus = this.ctx.createGain(); this.sfxBus.connect(this.master);
        const len = this.ctx.sampleRate * 2, buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate), d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        this.noiseBuf = buf;
        this.apply(this.settings);
        this.timer = setInterval(() => this.tick(), 100);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      if (this.wanted !== this.scene) this.setScene(this.wanted);
    } catch { /* audio is optional */ }
  }

  apply(settings) {
    this.settings = { ...this.settings, ...settings };
    if (!this.ctx) return;
    const s = this.settings, now = this.ctx.currentTime;
    this.musicBus.gain.setTargetAtTime(s.musicOn ? s.music * (this.paused ? 0.25 : 1) : 0, now, 0.08);
    this.sfxBus.gain.setTargetAtTime(s.soundOn ? s.sfx : 0, now, 0.05);
  }

  /** Switch ambience. The old scene is faded and stopped so two scenes never overlap. */
  setScene(name) {
    this.wanted = name;
    if (!this.ctx || name === this.scene) return;
    this.scene = name; this.clock = {}; this.finale = false; this.tension = 0;
    const ctx = this.ctx, now = ctx.currentTime;
    if (this.live) {
      const old = this.live;
      old.out.gain.cancelScheduledValues(now); old.out.gain.setTargetAtTime(0, now, 0.25);
      setTimeout(() => { old.nodes.forEach((n) => { try { n.stop(); } catch { /* already stopped */ } }); old.out.disconnect(); }, 1200);
      this.live = null;
    }
    const def = SCENES[name];
    if (!def) return;
    const out = ctx.createGain(); out.gain.value = 0; out.gain.setTargetAtTime(1, now, 0.8); out.connect(this.musicBus);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = def.cutoff; lp.connect(out);
    const nodes = [];
    for (const [f, type, g] of def.drone) {
      const o = ctx.createOscillator(), gn = ctx.createGain();
      o.type = type; o.frequency.value = f; gn.gain.value = g * 0.5;
      const lfo = ctx.createOscillator(), lg = ctx.createGain();
      lfo.frequency.value = 0.05 + Math.random() * 0.12; lg.gain.value = g * 0.2; lfo.connect(lg); lg.connect(gn.gain);
      o.connect(gn); gn.connect(lp); o.start(); lfo.start(); nodes.push(o, lfo);
    }
    const [kind, freq, level] = def.bed;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const bf = ctx.createBiquadFilter(); bf.type = kind === 'band' ? 'bandpass' : 'lowpass'; bf.frequency.value = freq; bf.Q.value = kind === 'band' ? 2.5 : 0.6;
    const bg = ctx.createGain(); bg.gain.value = level * 0.5;
    const swell = ctx.createOscillator(), sg = ctx.createGain(); swell.frequency.value = kind === 'band' ? 6.5 : 0.13; sg.gain.value = level * (kind === 'band' ? 0.12 : 0.22);
    swell.connect(sg); sg.connect(bg.gain); src.connect(bf); bf.connect(bg); bg.connect(out); src.start(); swell.start(); nodes.push(src, swell);
    if (def.rain) {                                         // steady rain for the storm levels
      const rs = ctx.createBufferSource(); rs.buffer = this.noiseBuf; rs.loop = true;
      const rf = ctx.createBiquadFilter(); rf.type = 'highpass'; rf.frequency.value = 2400;
      const rg = ctx.createGain(); rg.gain.value = def.rain;
      rs.connect(rf); rf.connect(rg); rg.connect(out); rs.start(); nodes.push(rs);
    }
    this.live = { out, nodes, def };
  }

  setPaused(p) { this.paused = p; this.apply({}); }
  setFinale(on) { this.finale = on; }

  // ---- building blocks -------------------------------------------------------------------
  tone(freq, dur, o = {}) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay || 0), osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(freq, t);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.to), t + dur);
    const peak = o.gain ?? 0.2;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + (o.attack ?? 0.008)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g); g.connect(o.music ? this.musicBus : this.sfxBus); osc.start(t); osc.stop(t + dur + 0.05);
  }
  noise(dur, o = {}) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay || 0), src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = this.noiseBuf; src.loop = true; src.loopStart = Math.random();
    f.type = o.filter || 'lowpass'; f.frequency.setValueAtTime(o.freq || 800, t); f.Q.value = o.q ?? 0.8;
    if (o.to) f.frequency.exponentialRampToValueAtTime(o.to, t + dur);
    const peak = o.gain ?? 0.2;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peak, t + (o.attack ?? 0.01)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(o.music ? this.musicBus : this.sfxBus); src.start(t, Math.random() * 1.5); src.stop(t + dur + 0.05);
  }

  // ---- ambience events and vitals, driven by a 100 ms timer ---------------------------------
  every(key, seconds, fn) {
    const now = this.ctx.currentTime;
    if (this.clock[key] === undefined) this.clock[key] = now + seconds * (0.3 + Math.random() * 0.7);
    if (now >= this.clock[key]) { this.clock[key] = now + seconds; fn(); }
  }
  tick() {
    if (!this.ctx || this.ctx.state !== 'running' || this.paused) return;
    const m = { music: true }, r = Math.random;
    for (const e of this.live?.def.events || []) {
      if (e === 'wave') this.every(e, 6 + r() * 4, () => this.noise(3.6, { ...m, freq: 700, to: 200, gain: 0.2, attack: 1.5 }));
      else if (e === 'windHowl') this.every(e, 7 + r() * 6, () => this.noise(3, { ...m, filter: 'bandpass', freq: 500, to: 950, q: 3, gain: 0.08, attack: 1.2 }));
      else if (e === 'hum') this.every(e, 4, () => this.tone(110, 1.6, { ...m, type: 'sawtooth', gain: 0.018, attack: 0.5 }));
      else if (e === 'bell') this.every(e, 9 + r() * 8, () => { this.tone(784, 2.2, { ...m, gain: 0.035 }); this.tone(1176, 1.6, { ...m, gain: 0.015 }); });
      else if (e === 'gearTick') this.every(e, 0.9, () => this.tone(240, 0.04, { ...m, type: 'square', gain: 0.012 }));
      else if (e === 'foghorn') this.every(e, 13, () => { this.tone(98, 2.6, { ...m, type: 'sawtooth', to: 92, gain: 0.07, attack: 0.5 }); this.tone(147, 2.4, { ...m, gain: 0.04, attack: 0.5 }); });
      else if (e === 'mystery') this.every(e, 5 + r() * 4, () => this.tone([392, 466, 587][Math.floor(r() * 3)], 2.4, { ...m, gain: 0.03, attack: 0.8 }));
      else if (e === 'alarm') this.every(e, 3, () => { this.tone(660, 0.18, { ...m, type: 'square', gain: 0.018 }); this.tone(520, 0.18, { ...m, type: 'square', gain: 0.018, delay: 0.22 }); });
      else if (e === 'strings') this.every(e, 4.2, () => [110, 164.8, 220, 261.6].forEach((f) => this.tone(f, 3.8, { ...m, type: 'sawtooth', gain: 0.02, attack: 1.5 })));
      else if (e === 'charge') this.every(e, 8, () => this.tone(60, 2.6, { ...m, type: 'triangle', to: 240, gain: 0.06, attack: 1.5 }));
      else if (e === 'sonar') this.every(e, 5.5, () => { this.tone(1180, 1.6, { ...m, gain: 0.07, attack: 0.004 }); this.tone(1180, 1.2, { ...m, gain: 0.025, delay: 0.42 }); });
      else if (e === 'rumble') this.every(e, 9 + r() * 6, () => this.noise(3.2, { ...m, freq: 90, gain: 0.3, attack: 1.2 }));
      else if (e === 'blip') this.every(e, 3.4 + r() * 4, () => this.tone(620 + r() * 700, 0.07, { ...m, type: 'square', gain: 0.012 }));
      else if (e === 'drip') this.every(e, 1.8 + r() * 2.5, () => this.tone(900 + r() * 500, 0.09, { ...m, to: 420, gain: 0.04 }));
      else if (e === 'bubbles') this.every(e, 1.1 + r() * 1.6, () => { for (let i = 0; i < 4; i++) this.tone(260 + r() * 420, 0.07, { ...m, to: 700 + r() * 500, gain: 0.03, delay: i * 0.07 + r() * 0.03 }); });
      else if (e === 'slosh') this.every(e, 3 + r() * 3, () => this.noise(1.6, { ...m, freq: 500, to: 180, gain: 0.16, attack: 0.5 }));
      else if (e === 'creak') this.every(e, 6 + r() * 6, () => this.tone(92 + r() * 30, 1.1, { ...m, type: 'sawtooth', to: 70, gain: 0.05, attack: 0.3 }));
      else if (e === 'beep') this.every(e, 3.2, () => { this.tone(740, 0.12, { ...m, type: 'square', gain: 0.022 }); this.tone(740, 0.12, { ...m, type: 'square', gain: 0.022, delay: 0.2 }); });
      else if (e === 'hiss') this.every(e, 4 + r() * 4, () => this.noise(1.4, { ...m, filter: 'highpass', freq: 2600, gain: 0.05, attack: 0.3 }));
      else if (e === 'crack') this.every(e, 3.5 + r() * 4, () => { this.noise(0.5, { ...m, filter: 'bandpass', freq: 1400, q: 3, gain: 0.12, attack: 0.002 }); this.tone(70, 0.9, { ...m, type: 'sawtooth', to: 38, gain: 0.12 }); });
      else if (e === 'thud') this.every(e, 5 + r() * 5, () => { this.tone(58, 0.7, { ...m, to: 30, gain: 0.3 }); this.noise(0.35, { ...m, freq: 300, gain: 0.16 }); });
      else if (e === 'siren') this.every(e, 2.4, () => this.tone(520, 1.1, { ...m, type: 'sawtooth', to: 760, gain: 0.028, attack: 0.2 }));
      else if (e === 'pulse') this.every(e, this.finale ? 0.34 : 0.62 - this.tension * 0.2, () => this.tone(55, 0.22, { ...m, type: 'triangle', to: 44, gain: 0.3 }));
      else if (e === 'chime') this.every(e, 2.2, () => [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 1.4, { ...m, gain: 0.05, delay: i * 0.16 })));
    }
    if (this.finale) this.every('finaleSiren', 1.3, () => this.tone(440, 1.1, { ...m, type: 'sawtooth', to: 1100, gain: 0.04, attack: 0.3 }));
  }

  // ---- sound effects -------------------------------------------------------------------------
  sfx(name) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    if (this.last[name] && now - this.last[name] < 0.045) return;   // stops the same effect piling up
    this.last[name] = now;
    const T = (f, d, o) => this.tone(f, d, o), N = (d, o) => this.noise(d, o);
    switch (name) {
      case 'hover': T(1400, 0.04, { gain: 0.02 }); break;
      case 'click': T(520, 0.07, { type: 'triangle', to: 300, gain: 0.12 }); N(0.05, { filter: 'highpass', freq: 3000, gain: 0.04 }); break;
      case 'step': N(0.07, { freq: 420, gain: 0.1 }); T(95, 0.05, { gain: 0.05 }); break;
      case 'wade': N(0.22, { freq: 900, to: 300, gain: 0.1, attack: 0.04 }); break;
      case 'jump': T(210, 0.16, { type: 'triangle', to: 420, gain: 0.08 }); N(0.12, { filter: 'bandpass', freq: 900, gain: 0.04 }); break;
      case 'land': N(0.12, { freq: 260, gain: 0.16 }); T(70, 0.1, { gain: 0.1 }); break;
      case 'splash': N(0.5, { freq: 1600, to: 300, gain: 0.2, attack: 0.02 }); break;
      case 'capsule': T(880, 0.1, { gain: 0.1 }); T(1320, 0.18, { gain: 0.09, delay: 0.07 }); N(0.3, { filter: 'highpass', freq: 3000, gain: 0.04 }); break;
      case 'tank': [660, 880, 1320].forEach((f, i) => T(f, 0.2, { gain: 0.1, delay: i * 0.07 })); N(0.6, { filter: 'highpass', freq: 2200, gain: 0.07, attack: 0.1 }); break;
      case 'station': N(0.9, { filter: 'bandpass', freq: 800, to: 3200, q: 1, gain: 0.14, attack: 0.2 }); T(330, 0.8, { to: 990, gain: 0.08 }); T(1320, 0.3, { gain: 0.08, delay: 0.7 }); break;
      case 'work': T(300 + Math.random() * 500, 0.035, { type: 'square', gain: 0.03 }); N(0.03, { filter: 'highpass', freq: 4000, gain: 0.03 }); break;
      case 'card': T(988, 0.08, { type: 'square', gain: 0.05 }); T(1480, 0.2, { type: 'square', gain: 0.05, delay: 0.08 }); break;
      case 'switch': T(180, 0.09, { type: 'square', to: 90, gain: 0.12 }); T(660, 0.14, { gain: 0.08, delay: 0.06 }); break;
      case 'panel': [392, 523, 659, 784].forEach((f, i) => T(f, 0.22, { type: 'triangle', gain: 0.1, delay: i * 0.08 })); break;
      case 'denied': T(170, 0.16, { type: 'square', gain: 0.08 }); T(150, 0.2, { type: 'square', gain: 0.08, delay: 0.16 }); break;
      case 'door': N(0.5, { filter: 'bandpass', freq: 300, to: 900, q: 2, gain: 0.14, attack: 0.05 }); T(90, 0.5, { type: 'sawtooth', to: 140, gain: 0.07 }); break;
      case 'doorClose': N(0.4, { filter: 'bandpass', freq: 800, to: 250, q: 2, gain: 0.14 }); T(60, 0.25, { gain: 0.18, delay: 0.3 }); break;
      case 'exit': T(120, 0.9, { type: 'sawtooth', to: 240, gain: 0.07 }); [523, 784].forEach((f, i) => T(f, 0.4, { gain: 0.09, delay: 0.3 + i * 0.15 })); break;
      case 'spark': N(0.18, { filter: 'highpass', freq: 2400, gain: 0.1 }); T(1900, 0.12, { type: 'sawtooth', to: 300, gain: 0.04 }); break;
      case 'hurt': T(260, 0.3, { type: 'sawtooth', to: 70, gain: 0.2 }); N(0.25, { filter: 'highpass', freq: 1800, gain: 0.16 }); break;
      case 'crack': N(0.2, { filter: 'bandpass', freq: 1800, q: 3, gain: 0.12 }); break;
      case 'crumble': N(0.6, { freq: 700, to: 120, gain: 0.22 }); T(80, 0.4, { to: 40, gain: 0.14 }); break;
      case 'debrisWarn': T(140, 0.5, { type: 'sawtooth', to: 90, gain: 0.05, attack: 0.1 }); N(0.4, { filter: 'bandpass', freq: 2200, q: 4, gain: 0.05 }); break;
      case 'debris': T(62, 0.5, { to: 30, gain: 0.34 }); N(0.3, { freq: 500, gain: 0.26 }); T(870, 0.5, { type: 'triangle', gain: 0.05 }); T(1310, 0.4, { type: 'triangle', gain: 0.03 }); break;
      case 'gas': N(0.8, { filter: 'highpass', freq: 3000, gain: 0.07, attack: 0.2 }); break;
      case 'cough': N(0.12, { filter: 'bandpass', freq: 600, q: 2, gain: 0.12 }); N(0.14, { filter: 'bandpass', freq: 520, q: 2, gain: 0.1, delay: 0.16 }); break;
      case 'vent': N(1.6, { filter: 'bandpass', freq: 160, to: 520, q: 2, gain: 0.2, attack: 0.5 }); T(60, 1.6, { type: 'sawtooth', to: 130, gain: 0.06, attack: 0.5 }); break;
      case 'checkpoint': T(660, 0.12, { type: 'triangle', gain: 0.08 }); T(990, 0.2, { type: 'triangle', gain: 0.08, delay: 0.1 }); break;
      case 'objective': T(587, 0.14, { type: 'triangle', gain: 0.09 }); T(880, 0.3, { type: 'triangle', gain: 0.09, delay: 0.12 }); break;
      case 'tick': T(1040, 0.05, { type: 'square', gain: 0.05 }); break;
      case 'tickLow': T(1240, 0.07, { type: 'square', gain: 0.09 }); T(620, 0.07, { type: 'square', gain: 0.05, delay: 0.08 }); break;
      case 'reactor': T(220, 1.8, { type: 'sawtooth', to: 30, gain: 0.14 }); N(1.5, { freq: 900, to: 80, gain: 0.14 }); break;
      case 'generator': T(50, 1.8, { type: 'sawtooth', to: 180, gain: 0.12, attack: 0.4 }); N(1.6, { filter: 'bandpass', freq: 300, to: 1800, q: 1.5, gain: 0.1, attack: 0.5 }); T(880, 0.4, { gain: 0.08, delay: 1.5 }); break;
      case 'lift': T(70, 2.2, { type: 'sawtooth', to: 110, gain: 0.1, attack: 0.3 }); N(2, { filter: 'bandpass', freq: 400, q: 3, gain: 0.07, attack: 0.3 }); [659, 784, 988].forEach((f, i) => T(f, 0.25, { gain: 0.07, delay: 0.2 + i * 0.12 })); break;
      case 'intro': T(110, 1.4, { to: 55, gain: 0.2, attack: 0.3 }); T(1180, 1.2, { gain: 0.05, delay: 0.5 }); break;
      case 'win': [392, 523, 659, 784, 1047].forEach((f, i) => { T(f, 0.5, { type: 'triangle', gain: 0.12, delay: i * 0.13 }); T(f / 2, 0.6, { gain: 0.08, delay: i * 0.13 }); }); T(1319, 1.4, { gain: 0.08, delay: 0.7 }); break;
      case 'star': T(1047, 0.25, { type: 'triangle', gain: 0.1 }); T(1568, 0.4, { gain: 0.07, delay: 0.06 }); break;
      case 'gameover': T(196, 1.6, { type: 'sawtooth', to: 41, gain: 0.2 }); N(1.4, { filter: 'highpass', freq: 1500, to: 200, gain: 0.12 }); T(880, 1.8, { gain: 0.05, delay: 1.0 }); break;
      // --- the solenoid: each node has its own pitch, so a sequence is a short tune ---
      case 'pulseA': T(392, 0.24, { type: 'triangle', gain: 0.16 }); T(196, 0.2, { gain: 0.1 }); N(0.08, { filter: 'highpass', freq: 3500, gain: 0.05 }); break;
      case 'pulseB': T(523, 0.24, { type: 'triangle', gain: 0.16 }); T(261.6, 0.2, { gain: 0.1 }); N(0.08, { filter: 'highpass', freq: 3500, gain: 0.05 }); break;
      case 'pulseC': T(659, 0.24, { type: 'triangle', gain: 0.16 }); T(329.6, 0.2, { gain: 0.1 }); N(0.08, { filter: 'highpass', freq: 3500, gain: 0.05 }); break;
      case 'release': T(300, 0.2, { to: 150, gain: 0.05 }); break;
      case 'jam': T(150, 0.14, { type: 'square', gain: 0.07 }); N(0.12, { filter: 'highpass', freq: 2500, gain: 0.06 }); break;
      case 'engage': T(500, 0.06, { type: 'square', gain: 0.05 }); T(700, 0.08, { type: 'square', gain: 0.05, delay: 0.07 }); break;
      case 'beat': T(880, 0.045, { type: 'square', gain: 0.045 }); break;
      case 'beatLead': T(660, 0.05, { type: 'square', gain: 0.03 }); break;
      case 'pin': T(1400, 0.03, { type: 'square', gain: 0.05 }); T(300, 0.07, { gain: 0.1, delay: 0.02 }); break;
      case 'seqFail': T(150, 0.22, { type: 'sawtooth', gain: 0.12 }); T(112, 0.3, { type: 'sawtooth', gain: 0.12, delay: 0.14 }); break;
      case 'seqOk': [523, 659, 784].forEach((f, i) => T(f, 0.18, { type: 'triangle', gain: 0.1, delay: i * 0.07 })); break;
      case 'lockOpen': T(80, 0.4, { to: 50, gain: 0.25 }); N(0.2, { freq: 600, gain: 0.14 }); [392, 523, 659, 784, 1047].forEach((f, i) => T(f, 0.3, { type: 'triangle', gain: 0.09, delay: 0.15 + i * 0.07 })); break;
      case 'lens': T(1200, 1.3, { type: 'triangle', to: 600, gain: 0.06, attack: 0.2 }); N(1.2, { filter: 'bandpass', freq: 2400, to: 900, q: 6, gain: 0.05, attack: 0.3 }); break;
      case 'token': T(988, 0.08, { gain: 0.1 }); T(1319, 0.2, { gain: 0.09, delay: 0.06 }); break;
      case 'tokenDrop': T(1200, 0.4, { to: 520, gain: 0.05 }); break;
      case 'tokenLost': T(500, 0.36, { to: 160, type: 'triangle', gain: 0.1 }); break;
      case 'gustWarn': N(0.9, { filter: 'bandpass', freq: 400, to: 1400, q: 2, gain: 0.1, attack: 0.5 }); T(880, 0.1, { type: 'square', gain: 0.04 }); break;
      case 'gust': N(2.0, { freq: 900, to: 300, gain: 0.24, attack: 0.4 }); break;
      case 'thunder': N(2.6, { freq: 220, to: 60, gain: 0.5, attack: 0.02 }); T(52, 1.6, { to: 30, gain: 0.3 }); break;
      case 'defeat': T(196, 1.5, { type: 'sawtooth', to: 41, gain: 0.2 }); N(1.2, { filter: 'highpass', freq: 1500, to: 200, gain: 0.1 }); break;
      default: break;
    }
  }

  dispose() { clearInterval(this.timer); try { this.ctx?.close(); } catch { /* ignore */ } this.ctx = null; }
}

// ============================================================================================
// GAME ENGINE
// ============================================================================================
// The game loop and rules. One fixed 120 Hz simulation step keeps physics, wind and the pin-lock beat
// identical at any frame rate; requestAnimationFrame only decides how often we draw.

const STEP = 1 / 120, INTRO = 2.6;
const SILENT = { sfx() {}, setFinale() {}, setScene() {}, setPaused() {}, unlock() {} };
const CAUSES = { health: 'You ran out of health.', countdown: 'The lighthouse systems shut down before the circuit was restored.' };
const FAILS = { wrong: 'Wrong node. The sequence starts again.', early: 'Too early. Wait for the ring to close.', late: 'Too late. The sequence starts again.', missed: 'Missed the beat. The sequence starts again.' };

class GameEngine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas || null;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.audio = opts.audio || SILENT;
    this.onEvent = opts.onEvent || (() => {});
    this.touch = !!opts.touch;
    this.input = new Input();
    this.raf = 0; this.last = 0; this.acc = 0; this.running = false; this.paused = false;
    this.scale = 1; this.clock = 0;
    this.load(opts.levelId || 1);
  }

  /** Set up (or reset) a level from its data. */
  load(levelId) {
    const lv = this.lv = getLevel(levelId);
    this.staticSolids = lv.solids.map(([x, y, w, h]) => ({ x, y, w, h }));
    this.staticOneways = (lv.oneways || []).map(([x, y, w]) => ({ x, y, w, h: 10 }));
    this.player = createPlayer(lv.start[0] - PLAYER.w / 2, lv.start[1]);
    this.solenoid = new SolenoidSystem(lv);
    this.locks = new PinLockSystem(lv);
    this.pulse = new MagneticPulse();
    this.wind = new WindSystem(lv);
    this.fog = new FogSystem(lv);
    this.objects = new ObjectManager(lv);
    this.platforms = new Platforms(lv);
    this.hazards = new Hazards(lv);
    this.effects = new Effects(!!this.canvas);
    this.world = { solids: this.staticSolids, oneways: this.staticOneways };
    this.state = 'intro'; this.stateT = 0;
    this.time = 0;
    this.countdown = lv.countdown || 0;
    this.stats = { damage: 0 };
    this.finale = false; this.cause = null; this.result = null;
    this.tips = (lv.tips || []).map((t) => ({ ...t, shown: false }));
    this.hudT = 0; this.lastTick = 999; this.jamT = 0;
    this.input.clear();
    this.audio.setFinale(false);
    this.emitHud();
  }

  // ---- loop --------------------------------------------------------------------------------
  start() {
    if (this.running) return;
    this.running = true; this.input.attach(); this.last = 0;
    const loop = (now) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
      this.last = now;
      this.advance(dt);
      this.render();
    };
    this.raf = requestAnimationFrame(loop);
  }
  /** Run the simulation forward by real seconds (also used by the headless tests). */
  advance(seconds) {
    this.clock += seconds;
    if (this.paused) return;
    this.acc += seconds;
    while (this.acc >= STEP) { this.acc -= STEP; this.step(STEP); }
  }
  destroy() { this.running = false; cancelAnimationFrame(this.raf); this.input.detach(); this.audio.setFinale(false); }
  setPaused(p) {
    if (this.state === 'over' || this.state === 'done') return;
    this.paused = p; this.input.clear(); this.audio.setPaused(p);
  }
  restart() { this.paused = false; this.audio.setPaused(false); this.load(this.lv.id); this.audio.sfx('intro'); }
  resize() {
    const c = this.canvas; if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(c.clientWidth * dpr));
    if (c.width !== w) { c.width = w; c.height = Math.round(w * H / W); }
    this.scale = c.width / W;
    this.render();
  }
  render() { if (this.ctx) renderGame(this.ctx, this); }
  /** A click or tap on the canvas at logical coordinates: pulses the node under the pointer. */
  clickAt(x, y) {
    const n = this.solenoid.nodes.find((o) => Math.hypot(o.x - x, o.y - y) < 26);
    if (n) this.input.clickNode(n.id);
    return !!n;
  }

  // ---- one simulation step -------------------------------------------------------------------
  step(dt) {
    this.stateT += dt;
    this.effects.update(dt);
    if (this.state === 'intro') {
      const input = this.input.poll();
      if (this.stateT > INTRO || (this.stateT > 0.5 && input.any)) { this.state = 'play'; this.stateT = 0; }
      return;
    }
    if (this.state === 'dying') {
      this.stepWorld(dt, null);
      if (this.stateT > 1.8) { this.state = 'over'; this.onEvent('defeat', this.result); }
      return;
    }
    if (this.state === 'winning') {
      this.player.vx = 0;
      this.stepWorld(dt, null);
      if (this.stateT > 1.6) { this.state = 'done'; this.onEvent('complete', this.result); }
      return;
    }
    if (this.state !== 'play') return;

    const input = this.pad = this.input.poll(), p = this.player;
    this.time += dt; this.jamT = Math.max(0, this.jamT - dt);
    this.pulse.update(dt);
    if (input.pulse) this.firePulse(input.pulse);
    this.stepWorld(dt, input);
    if (this.state !== 'play') return;

    for (const e of this.objects.update(dt, this)) this.onObject(e);
    if (this.state !== 'play') return;
    for (const e of this.locks.update(dt)) this.onLock(e);

    const hz = this.hazards.check(p);
    if (hz.shock) this.hurt('shock');
    else if (hz.rotor) this.hurt('rotor');
    if (p.submerged) this.hurt('water', true);
    else if (p.y > H + 30) this.hurt('fall', true);
    if (this.state !== 'play') return;

    if (this.lv.countdown) {
      this.countdown = Math.max(0, this.countdown - dt);
      const whole = Math.ceil(this.countdown);
      if (whole !== this.lastTick && whole <= 20) { this.lastTick = whole; if (!this.locks.run) this.audio.sfx(whole <= 10 ? 'tickLow' : 'tick'); }
      if (this.countdown <= 0) { this.die('countdown'); return; }
    }
    for (const tip of this.tips) if (!tip.shown && p.x >= tip.x) { tip.shown = true; this.onEvent('toast', { text: this.touch ? tip.touch : tip.text, tip: true }); }
    this.hudT -= dt;
    if (this.hudT <= 0) { this.hudT = 0.1; this.emitHud(); }
  }

  /** Send a pulse to node A, B or C. */
  firePulse(id) {
    if (this.state !== 'play') return;
    const p = this.player;
    const res = this.pulse.fire(id, { solenoid: this.solenoid, locks: this.locks, jammed: (n) => this.hazards.jammed(n) });
    if (!res.ok) {
      if (res.why === 'jammed' && this.jamT <= 0) { this.jamT = 1.5; this.audio.sfx('jam'); this.onEvent('toast', { text: `Node ${id} is jammed while the circuit is live. Wait for it to go quiet.`, warn: true }); }
      return;
    }
    this.audio.sfx(`pulse${id}`);
    for (const n of this.solenoid.nodes) if (n.id === id) { n.glow = 1; n.plunger = 1; this.effects.ring(n.x, n.y, id); }
    if (res.where === 'node') { p.action = 'pulse'; p.actionT = 0.24; this.objects.pulsed.add(id); }
    for (const e of res.events) this.onLock(e);
  }

  /** Move platforms, machinery, weather and the player. input is null once the level is decided. */
  stepWorld(dt, input) {
    const p = this.player, idle = { left: false, right: false, jump: false, run: false, interact: false, jumpPressed: false };
    for (const e of this.platforms.update(dt, p)) {
      if (e.type === 'crack') this.audio.sfx('crack');
      else if (e.type === 'crumble') { this.audio.sfx('crumble'); this.effects.burst(e.x + e.w / 2, e.y + 4, 12, { color: '#778B9D', speed: 90, life: 0.7, g: 600, size: 3, jitter: e.w, kind: 'chip' }); this.effects.kick(3); }
    }
    if (this.solenoid.update(dt) === 'release') this.audio.sfx('release');
    const gust = this.wind.update(dt);
    if (gust === 'warn') { this.audio.sfx('gustWarn'); this.onEvent('toast', { text: `Gust coming from the ${this.wind.gust.dir > 0 ? 'left' : 'right'}`, warn: true, brief: true }); }
    else if (gust === 'gust') this.audio.sfx('gust');
    this.fog.update(dt);
    for (const e of this.hazards.update(dt)) {
      if (e.type === 'spark') { this.audio.sfx('spark'); this.effects.burst(e.x, e.y, 8, { color: '#F4F8FC', speed: 150, life: 0.3, g: 400 }); }
      else if (e.type === 'thunder') { this.audio.sfx('thunder'); this.effects.kick(3); }
    }
    const solids = this.staticSolids.concat(this.platforms.solids(), this.objects.doorSolids());
    const oneways = this.staticOneways.concat(this.platforms.oneways(), this.solenoid.oneways());
    this.world = { solids, oneways };
    if (input) for (const g of this.platforms.solids()) {
      if (!overlap(p, g)) continue;
      if (g.dy > 0.01) { this.hurt('crush', true); break; }
      p.x = p.x + p.w / 2 < g.x + g.w / 2 ? g.x - p.w : g.x + g.w;
    }
    if (this.locks.run && input) { p.action = 'interact'; p.actionT = 0.2; }       // braced at a console
    const events = stepPlayer(p, input || idle, { solids, oneways, waterY: this.hazards.waterY, push: this.wind.at(p.x + p.w / 2, p.y + p.h / 2) }, dt);
    for (const e of events) {
      if (e === 'jump') this.audio.sfx('jump');
      else if (e === 'land') { this.audio.sfx('land'); this.effects.burst(p.x + p.w / 2, p.y + p.h, 6, { color: '#778B9D', speed: 50, life: 0.35, angle: -Math.PI / 2, spread: 3 }); }
      else if (e === 'step') this.audio.sfx('step');
    }
  }

  // ---- reactions -------------------------------------------------------------------------------
  onLock(e) {
    const fx = this.effects, l = e.lock;
    if (e.type === 'beat') this.audio.sfx(e.lead ? 'beatLead' : 'beat');
    else if (e.type === 'hit') { this.audio.sfx('pin'); fx.burst(l.x, l.y - 44, 6, { color: '#42F5C5', speed: 80, life: 0.35 }); }
    else if (e.type === 'fail') { this.audio.sfx('seqFail'); fx.kick(4); fx.tint('#FF657A', 0.22); this.onEvent('toast', { text: FAILS[e.reason], warn: true, brief: true }); }
    else if (e.type === 'stage') { this.audio.sfx('seqOk'); this.onEvent('toast', { text: `Step ${l.stage} of ${l.stages.length} clear. Next sequence.`, good: true, brief: true }); }
    else if (e.type === 'open') {
      const eff = l.effect || {};
      this.audio.sfx('lockOpen'); fx.kick(3); fx.tint('#FFC66D', 0.3);
      fx.burst(l.x, l.y - 40, 22, { color: '#FFC66D', speed: 130, life: 0.7 });
      if (eff.plates) this.solenoid.lockOn(l.id);
      if (eff.lens) { this.hazards.alignLens(); this.fog.align(); this.audio.sfx('lens'); }
      if (eff.finale) { this.finale = true; this.audio.setFinale(true); fx.kick(8); }
      this.onEvent('toast', { text: eff.finale ? 'The beacon-prism is alive. Step into the core.' : eff.lens ? 'Lens aligned. The fog thins and the arms lock level.' : `${l.label} open`, good: true });
    }
  }

  onObject(e) {
    const fx = this.effects;
    switch (e.type) {
      case 'token': this.audio.sfx('token'); fx.text(e.x, e.y - 14, '+100', '#FFC66D'); fx.burst(e.x, e.y, 9, { color: '#35E0F2', speed: 90, life: 0.5 }); break;
      case 'tokenDrop': this.audio.sfx('tokenDrop'); break;
      case 'tokenLand': this.audio.sfx('pin'); break;
      case 'tokenLost': this.audio.sfx('tokenLost'); fx.text(e.x, e.y - 10, 'Token lost', '#FF657A'); break;
      case 'checkpoint': this.audio.sfx('checkpoint'); fx.text(e.x, e.y - 50, 'Checkpoint', '#42F5C5'); break;
      case 'engage': this.audio.sfx('engage'); break;
      case 'denied': this.audio.sfx('denied'); this.onEvent('toast', { text: e.text, warn: true }); break;
      case 'barrier': this.audio.sfx('door'); break;
      case 'objective': this.audio.sfx('objective'); this.onEvent('toast', { text: `Done: ${e.text}`, good: true }); break;
      case 'exitOpen': this.audio.sfx('exit'); this.onEvent('toast', { text: 'The exit is open', good: true }); break;
      case 'escaped': this.win(); break;
      default: break;
    }
  }

  /** Take one point of damage. respawn=true also returns the player to the last checkpoint. */
  hurt(kind, respawn = false) {
    const p = this.player;
    if (this.state !== 'play' || (p.invuln > 0 && !respawn)) return;
    p.hp -= 1; this.stats.damage += 1; p.invuln = 1.6;
    this.locks.release();
    this.audio.sfx('hurt'); this.effects.kick(7); this.effects.tint('#FF657A', 0.35);
    this.effects.burst(p.x + p.w / 2, p.y + p.h / 2, 12, { color: kind === 'shock' ? '#F4F8FC' : '#FF657A', speed: 160, life: 0.4 });
    if (p.hp <= 0) { this.die('health'); return; }
    if (respawn) {
      const [sx, sy] = this.objects.spawn;
      p.x = sx - p.w / 2; p.y = sy - p.h; p.vx = 0; p.vy = 0; p.ground = null; p.stun = 0.35;
      this.onEvent('toast', { text: kind === 'water' ? 'The tide took you. Back at the last checkpoint.' : kind === 'crush' ? 'Caught by the machinery. Back at the last checkpoint.' : 'You fell. Back at the last checkpoint.', warn: true });
    } else { p.stun = 0.55; p.vx = -p.face * 150; p.vy = -230; p.ground = null; }
  }

  liveStats() { return { objectives: this.objects.objectivesDone, sequences: this.locks.sequences, tokens: this.objects.tokensTaken }; }

  die(cause) {
    if (this.state !== 'play') return;
    this.state = 'dying'; this.stateT = 0; this.cause = cause; this.locks.release();
    this.player.dead = true; this.player.deadT = 0;
    this.audio.sfx('defeat'); this.effects.tint('#FF657A', 0.6); this.effects.kick(5);
    this.result = { levelId: this.lv.id, cause, reason: CAUSES[cause], time: this.time, score: liveScore(this.liveStats()), objectives: this.objects.objectivesDone, objectiveTotal: this.objects.objectives.length };
    this.emitHud();
  }

  win() {
    if (this.state !== 'play') return;
    this.state = 'winning'; this.stateT = 0;
    const p = this.player, o = this.objects, k = this.locks;
    p.action = 'victory'; p.actionT = 9; p.vx = 0;
    const run = { time: this.time, par: this.lv.par, objectives: o.objectives.length, sequences: k.sequences, mistakes: k.mistakes, tokens: o.tokensTaken, tokensLost: o.tokensLost, hp: p.hp };
    const parts = scoreRun(run);
    this.result = { levelId: this.lv.id, ...run, tokenTotal: o.tokens.length, damage: this.stats.damage, pulses: this.pulse.count, score: parts.total, parts, stars: starsFor(parts.total, this.lv.stars) };
    this.audio.sfx('win'); this.effects.tint('#FFC66D', 0.45);
    this.effects.burst(p.x + p.w / 2, p.y, 30, { color: '#FFC66D', speed: 170, life: 1 });
    this.emitHud();
  }

  // ---- HUD -------------------------------------------------------------------------------------
  emitHud() {
    const o = this.objects, p = this.player, k = this.locks, s = this.solenoid, r = k.run;
    const key = this.touch ? 'the hand button' : 'E';
    const low = this.lv.countdown && this.countdown <= 20 && this.state === 'play';
    const fog = this.fog.at(p.x + p.w / 2, p.y + p.h / 2);
    const stagesTotal = k.locks.reduce((n, l) => n + l.stages.length, 0);
    let prompt = null;
    if (this.state === 'play' && !r && o.target) prompt = o.blocked ? { text: o.blocked, blocked: true } : { text: `Press ${key} to engage the ${o.target.label.toLowerCase()}` };
    else if (this.state === 'play' && r) prompt = { text: `Pulse the node shown on each beat. ${this.touch ? 'Tap the hand button' : 'Press E'} to step back.` };
    this.onEvent('hud', {
      levelId: this.lv.id, name: this.lv.name, state: this.state,
      objective: o.objective.text, objectiveIndex: Math.min(o.objectives.length, o.objectivesDone + 1), objectiveTotal: o.objectives.length,
      hp: Math.max(0, p.hp), maxHp: PLAYER.hp, time: this.time, score: liveScore(this.liveStats()),
      tokens: o.tokensTaken, tokenTotal: o.tokens.length, tokensLost: o.tokensLost,
      energy: stagesTotal ? k.sequences / stagesTotal : 0,
      nodes: s.ids, active: s.active, hold: s.fraction, cooldown: this.pulse.charge, lastPulse: this.pulse.lastT < 0.25 ? this.pulse.last : null,
      lock: r ? { label: r.lock.label, seq: r.seq, step: r.step, stage: r.lock.stage + 1, stages: r.lock.stages.length, lead: r.t < -r.window } : null,
      wind: this.wind.status, fog: { level: fog, label: fog > 0.6 ? 'Dense' : fog > 0.15 ? 'Light' : 'Clear' },
      countdown: this.lv.countdown ? this.countdown : null, countdownLow: !!low,
      prompt, finale: this.finale,
      warning: this.state !== 'play' ? null : low ? 'The lighthouse is about to shut down.' : this.wind.phase === 'gust' && this.wind.gust.force >= 200 ? 'Strong gust. Hold your ground.' : p.hp === 1 ? 'One health left.' : null,
    });
  }
}

/** Draw a still picture of a level, for the level-select thumbnails. */
function renderPreview(canvas, levelId) {
  const g = new GameEngine(canvas, { levelId });
  g.state = 'play'; g.preview = true;
  g.scale = canvas.width / W;
  g.advance(0.4);
  g.render();
}

// ============================================================================================
// SAVED PROGRESS
// ============================================================================================
// Saved progress and settings. Everything lives in the browser's LocalStorage; if storage is blocked
// the game still works and keeps progress in memory for the session.

const KEY = 'fresnel-solenoid:save:v3';
const DEFAULT_SETTINGS = { music: 0.6, sfx: 0.8, musicOn: true, soundOn: true };

const ACHIEVEMENTS = [
  { id: 'first-pulse', name: 'First Pulse', text: 'Activate your first solenoid' },
  { id: 'perfect-rhythm', name: 'Perfect Rhythm', text: 'Finish a level without a single sequence mistake' },
  { id: 'fog-walker', name: 'Fog Walker', text: 'Complete the Fogbound Passage' },
  { id: 'storm-survivor', name: 'Storm Survivor', text: 'Complete the Storm Circuit' },
  { id: 'beacon-restored', name: 'Beacon Restored', text: 'Finish the final level' },
  { id: 'token-keeper', name: 'Token Keeper', text: 'Collect every token in a level without losing one' },
  { id: 'steady-hands', name: 'Steady Hands', text: 'Finish a level without taking damage' },
  { id: 'master-keeper', name: 'Master Keeper', text: 'Earn three stars on all five levels' },
];

const blank = () => ({ version: 3, started: false, unlocked: 1, lastLevel: 1, levels: {}, achievements: [], settings: { ...DEFAULT_SETTINGS } });
let memory = null;

function loadSave() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const d = JSON.parse(raw), unlocked = Math.max(1, Math.min(LEVEL_COUNT, d.unlocked || 1));
      return { ...blank(), ...d, unlocked, lastLevel: Math.max(1, Math.min(unlocked, d.lastLevel || 1)), settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) } };
    }
  } catch { /* fall through to memory */ }
  return memory || blank();
}

function persist(save) {
  memory = save;
  try { localStorage.setItem(KEY, JSON.stringify(save)); } catch { /* storage unavailable */ }
  return save;
}

/** Erase progress but keep the player's sound settings. */
const resetProgress = (save) => persist({ ...blank(), settings: save.settings });

/** Merge a completed level into the save. Returns the new save and what changed. */
function recordResult(save, r) {
  const prev = save.levels[r.levelId];
  const isBest = !prev || r.score > prev.bestScore;
  const entry = {
    completed: true,
    bestScore: Math.max(prev?.bestScore || 0, r.score),
    bestTime: prev ? Math.min(prev.bestTime, r.time) : r.time,
    stars: Math.max(prev?.stars || 0, r.stars),
    tokens: Math.max(prev?.tokens || 0, r.tokens),
    tokenTotal: r.tokenTotal,
    sequences: Math.max(prev?.sequences || 0, r.sequences),
    plays: (prev?.plays || 0) + 1,
  };
  const levels = { ...save.levels, [r.levelId]: entry };
  const earned = new Set(save.achievements);
  const add = (id, ok) => { if (ok) earned.add(id); };
  add('first-pulse', r.sequences > 0);
  add('perfect-rhythm', r.mistakes === 0 && r.sequences > 0);
  add('fog-walker', r.levelId === 3);
  add('storm-survivor', r.levelId === 4);
  add('beacon-restored', r.levelId === LEVEL_COUNT);
  add('token-keeper', r.tokensLost === 0 && r.tokens === r.tokenTotal);
  add('steady-hands', r.damage === 0);
  add('master-keeper', LEVEL_META.every((l) => levels[l.id]?.stars === 3));
  const achievements = ACHIEVEMENTS.map((a) => a.id).filter((id) => earned.has(id));
  const next = persist({
    ...save, started: true, levels, achievements,
    unlocked: Math.max(save.unlocked, Math.min(LEVEL_COUNT, r.levelId + 1)),
    lastLevel: Math.min(LEVEL_COUNT, r.levelId + 1),
  });
  return { save: next, isBest, bestScore: entry.bestScore, newAchievements: achievements.filter((id) => !save.achievements.includes(id)) };
}

function totals(save) {
  const done = LEVEL_META.filter((l) => save.levels[l.id]?.completed);
  return {
    cleared: done.length,
    score: done.reduce((n, l) => n + save.levels[l.id].bestScore, 0),
    time: done.reduce((n, l) => n + save.levels[l.id].bestTime, 0),
    stars: done.reduce((n, l) => n + save.levels[l.id].stars, 0),
    tokens: done.reduce((n, l) => n + save.levels[l.id].tokens, 0),
    tokenTotal: LEVEL_META.reduce((n, l) => n + l.tokens, 0),
  };
}

// ============================================================================================
// MENU BACKDROP: THE LIGHTHOUSE
// ============================================================================================
/** Start the animated lighthouse scene on a canvas. mode is "home" or "restored". Returns a function that stops it. */
function mountHero(canvas, mode) {
    const ctx = canvas.getContext('2d');
    let raf = 0, W = 0, H = 0, t0 = performance.now(), alive = true;
    const restored = mode === 'restored';
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      W = canvas.clientWidth; H = canvas.clientHeight;
      canvas.width = Math.max(1, Math.round(W * dpr)); canvas.height = Math.max(1, Math.round(H * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const glow = (x, y, r, c, a) => { const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba(c, a)); g.addColorStop(1, rgba(c, 0)); ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2); };
    const draw = (now) => {
      if (!alive) return;
      raf = requestAnimationFrame(draw);
      if (document.hidden || !W) return;
      const t = (now - t0) / 1000, hz = H * 0.64, u = H / 100;
      const lx = W * (W > 760 ? 0.74 : 0.7), base = hz + u * 3, top = base - u * 46, lampY = top - u * 4.5;
      // sky
      const sky = ctx.createLinearGradient(0, 0, 0, hz);
      sky.addColorStop(0, '#050c18'); sky.addColorStop(0.6, PAL.deep); sky.addColorStop(1, restored ? '#3d5a7a' : PAL.ocean);
      ctx.fillStyle = sky; ctx.fillRect(0, 0, W, hz + 2);
      if (restored) glow(W * 0.3, hz, H * 0.6, PAL.gold, 0.35);
      for (let i = 0; i < 90; i++) {
        const a = (0.25 + 0.6 * hash(i)) * (0.6 + 0.4 * Math.sin(t * (0.6 + hash(i + 1) * 2) + i));
        ctx.fillStyle = rgba(PAL.white, a * (restored ? 0.5 : 1));
        ctx.fillRect(hash(i + 20) * W, hash(i + 40) * hz * 0.85, 1 + hash(i + 60) * 1.2, 1 + hash(i + 60) * 1.2);
      }
      const mx = W * 0.5, my = H * 0.13;
      glow(mx, my, u * 18, PAL.white, 0.3);
      ctx.fillStyle = PAL.white; ctx.beginPath(); ctx.arc(mx, my, u * 2.6, 0, TAU); ctx.fill();
      ctx.fillStyle = 'rgba(18,59,93,0.16)'; ctx.beginPath(); ctx.arc(mx - u * 0.8, my - u * 0.5, u * 0.7, 0, TAU); ctx.arc(mx + u * 0.9, my + u * 0.8, u * 0.5, 0, TAU); ctx.fill();
      // distant headlands (+ the four outer beacons in the ending)
      ctx.fillStyle = '#081627';
      ctx.beginPath(); ctx.moveTo(0, hz);
      for (let x = 0; x <= W * 0.56; x += 24) ctx.lineTo(x, hz - u * (2 + 5 * Math.abs(Math.sin(x * 0.006 + 1)) * (1 - x / (W * 0.6))));
      ctx.lineTo(W * 0.56, hz); ctx.closePath(); ctx.fill();
      if (restored) for (let i = 0; i < 4; i++) {
        const bx = W * (0.07 + i * 0.125), by = hz - u * (7 - i * 0.9), on = Math.min(1, Math.max(0, t * 0.8 - i * 0.7));
        ctx.fillStyle = '#081627'; ctx.fillRect(bx - 2, by - u * 2, 4, u * 5);
        if (on > 0) {
          ctx.save(); ctx.globalCompositeOperation = 'lighter'; glow(bx, by - u * 2, u * 9 * on, i % 2 ? PAL.cyan : PAL.gold, 0.7 * on);
          const a = t * 0.8 + i; ctx.fillStyle = rgba(PAL.gold, 0.16 * on);
          ctx.beginPath(); ctx.moveTo(bx, by - u * 2); ctx.lineTo(bx + Math.cos(a) * W * 0.3, by - u * 2 - u * 3); ctx.lineTo(bx + Math.cos(a) * W * 0.3, by - u * 2 + u * 3); ctx.closePath(); ctx.fill();
          ctx.restore();
          ctx.fillStyle = PAL.white; ctx.beginPath(); ctx.arc(bx, by - u * 2, 2.5, 0, TAU); ctx.fill();
        }
      }
      // rotating beams
      ctx.save(); ctx.globalCompositeOperation = 'lighter';
      for (let b = 0; b < 2; b++) {
        const a = t * 0.42 + b * Math.PI, c = Math.cos(a), s = Math.sin(a);
        const len = Math.max(W, H) * (0.25 + 0.95 * Math.abs(c)), spread = len * (0.07 + 0.1 * Math.abs(s)), dir = Math.sign(c) || 1;
        const col = restored && b ? PAL.cyan : PAL.gold;
        const g = ctx.createLinearGradient(lx, lampY, lx + dir * len, lampY);
        g.addColorStop(0, rgba(col, 0.5 * (0.35 + 0.65 * Math.abs(c)))); g.addColorStop(1, rgba(col, 0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(lx, lampY - u * 0.8); ctx.lineTo(lx + dir * len, lampY - spread - s * u * 6); ctx.lineTo(lx + dir * len, lampY + spread - s * u * 6); ctx.lineTo(lx, lampY + u * 0.8); ctx.closePath(); ctx.fill();
        if (s > 0.9) glow(lx, lampY, u * 40 * (s - 0.9) * 10, PAL.gold, 0.5);
      }
      glow(lx, lampY, u * 14, PAL.gold, 0.6);
      ctx.restore();
      // ocean
      const sea = ctx.createLinearGradient(0, hz, 0, H);
      sea.addColorStop(0, restored ? '#1c5078' : PAL.ocean); sea.addColorStop(0.4, PAL.deep); sea.addColorStop(1, PAL.navy);
      ctx.fillStyle = sea; ctx.fillRect(0, hz, W, H - hz);
      for (let l = 0; l < 6; l++) {
        const y = hz + u * (1.5 + l * l * 1.15), amp = u * (0.25 + l * 0.32), f = 0.02 - l * 0.0024, sp = 0.5 + l * 0.22;
        ctx.beginPath(); ctx.moveTo(0, H);
        for (let x = 0; x <= W + 20; x += 20) ctx.lineTo(x, y + Math.sin(x * f + t * sp + l * 2) * amp + Math.sin(x * f * 2.7 - t * sp * 1.3) * amp * 0.4);
        ctx.lineTo(W, H); ctx.closePath();
        ctx.fillStyle = `rgba(${7 + l * 2},${17 + (5 - l) * 7},${31 + (5 - l) * 10},0.55)`; ctx.fill();
        ctx.strokeStyle = rgba(l % 2 ? PAL.cyan : PAL.white, 0.05 + l * 0.02); ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.save(); ctx.globalCompositeOperation = 'lighter'; // light on the water
      for (let i = 0; i < 26; i++) {
        const y = hz + u * 1.2 + i * u * 1.35, w = u * (3 + i * 0.9) * (0.5 + 0.5 * Math.sin(t * 1.4 + i * 1.9));
        ctx.fillStyle = rgba(i % 5 === 0 ? PAL.cyan : PAL.gold, 0.2 - i * 0.006);
        ctx.fillRect(lx - w / 2 + Math.sin(t * 0.9 + i) * u * 1.5, y, w, Math.max(1, u * 0.22));
      }
      ctx.restore();
      // rock + tower
      ctx.fillStyle = '#040a14';
      ctx.beginPath(); ctx.moveTo(lx - u * 30, H); ctx.quadraticCurveTo(lx - u * 22, base + u * 1, lx - u * 9, base - u * 1.5);
      ctx.lineTo(lx + u * 10, base - u * 1.5); ctx.quadraticCurveTo(lx + u * 24, base + u * 3, lx + u * 42, H); ctx.closePath(); ctx.fill();
      const bw = u * 6.4, tw = u * 4.1;
      const tg = ctx.createLinearGradient(lx - bw, 0, lx + bw, 0);
      tg.addColorStop(0, '#5c6f88'); tg.addColorStop(0.45, PAL.white); tg.addColorStop(1, '#31445e');
      ctx.fillStyle = tg; ctx.beginPath(); ctx.moveTo(lx - bw, base); ctx.lineTo(lx - tw, top); ctx.lineTo(lx + tw, top); ctx.lineTo(lx + bw, base); ctx.closePath(); ctx.fill();
      ctx.save(); ctx.clip(); ctx.fillStyle = 'rgba(11,29,51,0.86)';
      for (const k of [0.2, 0.52, 0.84]) ctx.fillRect(lx - bw, base - (base - top) * k - u * 3.4, bw * 2, u * 5);
      ctx.restore();
      ctx.fillStyle = rgba(PAL.gold, 0.95);
      for (const k of [0.36, 0.68]) { const wy = base - (base - top) * k; ctx.beginPath(); ctx.roundRect(lx - u * 0.75, wy - u * 1.6, u * 1.5, u * 2.6, [u, u, 0, 0]); ctx.fill(); }
      ctx.fillStyle = '#0b1626'; ctx.beginPath(); ctx.roundRect(lx - u * 1.3, base - u * 4.6, u * 2.6, u * 4.6, [u * 1.3, u * 1.3, 0, 0]); ctx.fill();
      ctx.fillStyle = '#0d1a2b'; ctx.fillRect(lx - tw - u * 1.6, top - u * 1, (tw + u * 1.6) * 2, u * 1.2);
      ctx.strokeStyle = '#0d1a2b'; ctx.lineWidth = Math.max(1, u * 0.22);
      for (let i = -4; i <= 4; i++) { ctx.beginPath(); ctx.moveTo(lx + i * u * 1.3, top - u * 1); ctx.lineTo(lx + i * u * 1.3, top - u * 2.6); ctx.stroke(); }
      ctx.beginPath(); ctx.moveTo(lx - tw - u * 1.6, top - u * 2.6); ctx.lineTo(lx + tw + u * 1.6, top - u * 2.6); ctx.stroke();
      const lg = ctx.createLinearGradient(lx - u * 3, 0, lx + u * 3, 0);
      lg.addColorStop(0, rgba(PAL.gold, 0.75)); lg.addColorStop(0.5, PAL.white); lg.addColorStop(1, rgba(PAL.gold, 0.75));
      ctx.fillStyle = lg; ctx.fillRect(lx - u * 2.9, top - u * 7.6, u * 5.8, u * 6.6);
      ctx.strokeStyle = '#0d1a2b'; ctx.lineWidth = Math.max(1.2, u * 0.3);
      for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.moveTo(lx + i * u * 1.45, top - u * 7.6); ctx.lineTo(lx + i * u * 1.45, top - u * 1); ctx.stroke(); }
      ctx.fillStyle = '#0d1a2b'; ctx.beginPath(); ctx.moveTo(lx - u * 3.6, top - u * 7.4); ctx.quadraticCurveTo(lx, top - u * 13.5, lx + u * 3.6, top - u * 7.4); ctx.closePath(); ctx.fill();
      ctx.fillRect(lx - u * 0.22, top - u * 13.4, u * 0.44, u * 3); ctx.beginPath(); ctx.arc(lx, top - u * 13.4, u * 0.6, 0, TAU); ctx.fill();
      // low fog and drifting motes
      for (let i = 0; i < 7; i++) {
        const span = W + 700, x = ((hash(i) * span + t * (10 + i * 4)) % span) - 350;
        glow(x, hz + u * (2 + hash(i + 3) * 16), u * (26 + hash(i + 5) * 22), '#9fb6d6', 0.07);
      }
      for (let i = 0; i < 44; i++) {
        const life = (t * (0.03 + hash(i) * 0.05) + hash(i + 9)) % 1;
        const x = hash(i + 2) * W + Math.sin(t * 0.6 + i) * 22, y = H - life * H * 0.95;
        ctx.fillStyle = rgba(i % 3 ? PAL.cyan : PAL.gold, Math.sin(life * Math.PI) * 0.6);
        ctx.beginPath(); ctx.arc(x, y, 1 + hash(i + 4) * 1.5, 0, TAU); ctx.fill();
      }
      const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.3, W / 2, H / 2, Math.max(W, H) * 0.8);
      vg.addColorStop(0, 'rgba(3,6,12,0)'); vg.addColorStop(1, 'rgba(3,6,12,0.7)'); ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
    };
    resize();
    const ro = new ResizeObserver(resize); ro.observe(canvas);
    raf = requestAnimationFrame(draw);
    return () => { alive = false; cancelAnimationFrame(raf); ro.disconnect(); };
}

// ============================================================================================
// ICONS (SVG path data)
// ============================================================================================
const ICONS = {
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  sound: 'M4 9v6h4l5 4V5L8 9H4zm11.5 3a4 4 0 0 0-2-3.4v6.8a4 4 0 0 0 2-3.4zm-2-8v2.1a6.5 6.5 0 0 1 0 11.8V20a8.5 8.5 0 0 0 0-16z',
  mute: 'M4 9v6h4l5 4V5L8 9H4zm17 .4L19.6 8 17.5 10.1 15.4 8 14 9.4l2.1 2.1L14 13.6l1.4 1.4 2.1-2.1 2.1 2.1 1.4-1.4-2.1-2.1z',
  gear: 'M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z',
  lock: 'M17 9h-1V7a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-7-2a2 2 0 0 1 4 0v2h-4z',
  check: 'M9.5 16.6 5.4 12.5 4 13.9l5.5 5.5L20 8.9l-1.4-1.4z',
  back: 'M20 11H7.8l4.6-4.6L11 5l-7 7 7 7 1.4-1.4L7.8 13H20z',
  left: 'M15 5 7 12l8 7z',
  right: 'M9 5l8 7-8 7z',
  jump: 'M12 4l7 8h-4v8H9v-8H5z',
  hand: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zm0 2a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 3.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  run: 'M13.5 5.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9.9 19.4l1-4.4 2.1 2v6h2v-7.5l-2.1-2 .6-3a7.3 7.3 0 0 0 5.5 2.5v-2a5.3 5.3 0 0 1-4.5-2.5l-1-1.6a2 2 0 0 0-2.5-.8L5 8.3V13h2V9.6l1.8-.7-1.6 8.1-4.9-1-.4 2z',
  star: 'M12 2.5l2.9 6.2 6.6.8-4.9 4.6 1.3 6.6L12 17.4l-5.9 3.3 1.3-6.6L2.5 9.5l6.6-.8z',
  heart: 'M12 20.5l-1.3-1.2C5.5 14.6 3 12.3 3 9.2A4.7 4.7 0 0 1 7.7 4.5c1.6 0 3.2.8 4.3 2 1.1-1.2 2.7-2 4.3-2A4.7 4.7 0 0 1 21 9.2c0 3.1-2.5 5.4-7.7 10.1z',
  capsule: 'M12 2.5a5 5 0 0 0-5 5v9a5 5 0 0 0 10 0v-9a5 5 0 0 0-5-5zm-3 5a3 3 0 0 1 6 0V11H9z',
  card: 'M4 6h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 18H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 6zm1 3v2h14V9zm1 4.5V15h5v-1.5z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 2a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm-1 2.5v5.4l4 2.4 1-1.7-3-1.8V7.5z',
  trophy: 'M7 4h10v2h3v3a4 4 0 0 1-3.2 3.9A5 5 0 0 1 13 15.9V18h3v2H8v-2h3v-2.1A5 5 0 0 1 7.2 12.9 4 4 0 0 1 4 9V6h3zm0 4H6v1a2 2 0 0 0 1 1.7zm10 0v2.7A2 2 0 0 0 18 9V8z',
  full: 'M5 5h5v2H7v3H5zm9 0h5v5h-2V7h-3zM5 14h2v3h3v2H5zm12 0h2v5h-5v-2h3z',
  restart: 'M12 5V2L7.5 6 12 10V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z',
};

// ============================================================================================
// INTERFACE: menus, pages, HUD, pause / victory / defeat screens, mouse and touch controls.
// Plain DOM, no framework. Screens are built from HTML strings; clicks are handled by one
// delegated listener that looks up the button's data-act in the ACTIONS table.
// ============================================================================================
Object.assign(ICONS, {
  token: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm0 3a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm0 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  wind: 'M3 9h10a3 3 0 1 0-3-3h2a1 1 0 1 1 1 1H3zm0 4h15a3 3 0 1 1-3 3h2a1 1 0 1 0 1-1H3zM3 5h4v2H3z',
  fog: 'M4 7h16v2H4zm2 4h14v2H6zm-2 4h12v2H4z',
});
const root = document.getElementById('app');
const audio = new AudioManager();
const app = { save: loadSave(), screen: 'home', levelId: 1, engine: null, hero: null, overlay: null, result: null, pauseView: 'menu' };

const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
const isTouch = () => window.matchMedia?.('(pointer: coarse)').matches || 'ontouchstart' in window;

/** Buttons. variant: cyan (main action), gold (completion and key actions), purple (navigation), coral (restart), glass (menu and settings), icon (round). */
function button({ act, text = '', variant = 'glass', size, icon: ic, sub, label, disabled, arg, focus }) {
  const cls = `btn btn--${variant}${size ? ` btn--${size}` : ''}${sub ? ' btn--sub' : ''}`;
  const body = text ? `<span class="btn__text"><span>${esc(text)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span>` : '';
  return `<button type="button" class="${cls}" data-act="${act}"${arg !== undefined ? ` data-arg="${esc(arg)}"` : ''}${label ? ` aria-label="${esc(label)}"` : ''}${variant === 'icon' && label ? ` title="${esc(label)}"` : ''}${disabled ? ' disabled' : ''}${focus ? ' data-focus' : ''}>${ic ? icon(ic) : ''}${body}</button>`;
}
const stars = (count, size) => `<span class="stars${size ? ` stars--${size}` : ''}" aria-label="${count} of 3 stars">${[1, 2, 3].map((n) => `<i class="${n <= count ? 'is-on' : ''}" style="animation-delay:${0.25 + n * 0.28}s">${icon('star')}</i>`).join('')}</span>`;
const page = (title, body, wide) => `<section class="page${wide ? ' page--wide' : ''}"><header class="page__head">${button({ act: 'go', arg: 'home', variant: 'icon', icon: 'back', label: 'Back to the main menu' })}<h1>${title}</h1></header>${body}</section>`;

// ---- saved progress and settings ---------------------------------------------------------------
function update(next) { app.save = next; persist(next); }
function changeSettings(patch) { update({ ...app.save, settings: { ...app.save.settings, ...patch } }); audio.apply(app.save.settings); }
const anySound = () => app.save.settings.soundOn || app.save.settings.musicOn;
const soundButton = () => button({ act: 'sound', variant: 'icon', icon: anySound() ? 'sound' : 'mute', label: anySound() ? 'Mute all sound' : 'Turn sound on' });

// ---- menu pages ----------------------------------------------------------------------------------
function homeHtml() {
  const s = app.save, t = totals(s), resume = Math.min(s.lastLevel || 1, s.unlocked), next = LEVEL_META[resume - 1];
  const canContinue = s.started || t.cleared > 0;
  return `<section class="home">
    <div class="home__top">${soundButton()}</div>
    <div class="home__main">
      <h1 class="logo" aria-label="Fresnel Solenoid"><span class="logo__full">FRESNEL</span><span class="logo__empty">SOLENOID</span></h1>
      <p class="tagline">Pulse the Light. Control the Storm.</p>
      <nav class="mainmenu" aria-label="Main menu">
        ${button({ act: 'play', arg: 1, text: 'Start Adventure', variant: 'cyan', size: 'lg', icon: 'play' })}
        ${button({ act: 'play', arg: resume, text: 'Continue Game', variant: canContinue ? 'gold' : 'glass', size: 'lg', disabled: !canContinue,
          sub: canContinue ? `Level 0${next.id}, ${next.name}. ${t.cleared} of ${LEVEL_COUNT} beacons lit.` : 'No saved game yet' })}
        <div class="mainmenu__grid">
          ${button({ act: 'go', arg: 'levels', text: 'Select Level', variant: 'purple' })}${button({ act: 'go', arg: 'howto', text: 'How to Play', variant: 'purple' })}
          ${button({ act: 'go', arg: 'achievements', text: 'Achievements', variant: 'purple' })}${button({ act: 'go', arg: 'settings', text: 'Settings' })}
        </div>
      </nav>
    </div>
  </section>`;
}

function levelsHtml() {
  const cards = LEVEL_META.map((l) => {
    const rec = app.save.levels[l.id], locked = l.id > app.save.unlocked;
    return `<li class="card${locked ? ' is-locked' : ''}${rec?.completed ? ' is-done' : ''}">
      <div class="card__art"><canvas class="card__thumb" width="480" height="270" data-thumb="${l.id}" aria-hidden="true"></canvas><span class="card__num">0${l.id}</span>
        ${locked ? `<span class="card__lock">${icon('lock')}</span>` : ''}${rec?.completed ? `<span class="card__done">${icon('check')}Beacon lit</span>` : ''}</div>
      <div class="card__body">
        <p class="card__diff">${l.difficulty}</p><h2>${l.name}</h2>
        <p class="card__blurb">${locked ? `Complete level 0${l.id - 1} to unlock this chamber.` : l.blurb}</p>
        <div class="card__stats">${stars(rec?.stars || 0)}<span><small>Best score</small><b>${rec ? rec.bestScore.toLocaleString() : 'None yet'}</b></span></div>
        ${button({ act: 'play', arg: l.id, variant: locked ? 'glass' : rec?.completed ? 'gold' : 'cyan', disabled: locked, icon: locked ? 'lock' : 'play',
          label: locked ? `Level ${l.id} is locked` : `Play level ${l.id}, ${l.name}`, text: locked ? 'Locked' : rec?.completed ? 'Play again' : 'Play' })}
      </div></li>`;
  }).join('');
  return page('Select level', `<ul class="levels">${cards}</ul>`, true);
}

const CONTROLS = [['Move', 'A / D or Left / Right arrows'], ['Jump', 'Space'], ['Run', 'Hold Shift'], ['Pulse Node A', 'J, or click the node'], ['Pulse Node B', 'K, or click the node'], ['Pulse Node C', 'L, or click the node'], ['Interact with a pin-lock', 'E'], ['Pause', 'Esc'], ['Restart level', 'R']];

function howtoHtml() {
  const keys = [['A', 'Left', 'Move left'], ['D', 'Right', 'Move right'], ['Space', '', 'Jump'], ['Shift', '', 'Run (hold)'], ['J', '', 'Pulse Node A'], ['K', '', 'Pulse Node B'], ['L', '', 'Pulse Node C (from level 2)'], ['E', '', 'Engage or leave a pin-lock'], ['Esc', '', 'Pause'], ['R', '', 'Restart level']];
  const section = (title, body) => `<section><h2>${title}</h2>${body}</section>`;
  return page('How to play', `<div class="howto">
    ${section('Controls', `<dl class="keys keys--caps">${keys.map(([a, b, what]) => `<div><dt><kbd>${a}</kbd>${b ? `<span>or</span><kbd>${b}</kbd>` : ''}</dt><dd>${what}</dd></div>`).join('')}</dl>
      <p class="note">You can also click a node with the mouse. On a phone or tablet, on-screen buttons cover moving, jumping, running, the node pulses and interacting.</p>`)}
    ${section('Magnetic pulses', `<p>Every chamber has a solenoid with two or three nodes. A pulse energises one node for a few seconds. One node is live at a time.</p>
      <ul class="plain"><li><b>Magnetic plates</b> carry a node's letter. They are only solid while that node is live, and they flicker just before they let go.</li>
      <li><b>Sliding platforms</b> are pushed along their rail toward the node you pulse.</li>
      <li><b>Cooldown.</b> There is a short pause between pulses. The Pulse bar in the HUD shows when the next one is ready.</li></ul>`)}
    ${section('Pin-locks and rhythm', `<p>Stand at a pin-lock console and press E. The lock shows a sequence of nodes, for example A, B, A, B. A ring closes on the dial once per beat: pulse the node shown just as the ring reaches the bright band.</p>
      <ul class="plain"><li>A correct pulse retracts a pin and moves to the next node.</li><li>A wrong node, an early pulse or a missed beat resets the sequence, with a short count-in before it starts again.</li>
      <li>Later locks have more than one step, are faster, and are wired in order: some will not start until an earlier lock is open.</li></ul>`)}
    ${section('Sea fog', `<p>Fog bands drift across the room and hide the plates and their indicators. The lighthouse beam cuts through the fog as it sweeps, and the node glows always show through. Aligning the lens thins the fog for good.</p>`)}
    ${section('Wind', `<p>Gusts are announced a moment before they arrive, with an arrow showing the direction. A gust pushes you, harder in the air than on the ground. You are braced while working a pin-lock, and marked wind shelters are calm.</p>
      <p>White-ringed tokens are lightweight: gusts slide them along their ledge and off the edge. Collect them quickly, or keep them on a live magnetic plate, which holds them.</p>`)}
    ${section('Tokens and hazards', `<ul class="plain"><li><b>Tokens</b> are worth 100 points each. Some fall from the ceiling: catch them or give them somewhere to land.</li>
      <li><b>Rotating lens arms</b> and <b>live circuits</b> cost one health. A live circuit also jams the node it is wired to.</li>
      <li><b>The sea and the tide</b>, and collapsing plates over a drop, cost one health and return you to the last lantern checkpoint.</li></ul>`)}
    ${section('Winning and losing', `<p>Open every lock on the objective list and the exit lights up. Walk into it to complete the level. Complete all five to restore the beacon.</p>
      <p>You fail a level if you lose all three health points, or if the countdown in the storm levels reaches zero. Score rewards clean sequences, speed, tokens, health and not losing tokens to the wind. Each level awards up to three stars.</p>`)}
  </div>`, true);
}

function achievementsHtml() {
  const s = app.save, t = totals(s);
  const rows = LEVEL_META.map((l) => {
    const r = s.levels[l.id];
    return `<tr class="${r ? '' : 'is-empty'}"><th>0${l.id} ${l.name}</th><td>${stars(r?.stars || 0)}</td><td>${r ? r.bestScore.toLocaleString() : 'Not completed'}</td><td>${r ? fmtTime(r.bestTime) : '-'}</td><td>${r ? `${r.tokens} of ${r.tokenTotal}` : `0 of ${l.tokens}`}</td><td>${r ? r.sequences : '-'}</td></tr>`;
  }).join('');
  const ach = ACHIEVEMENTS.map((a) => { const has = s.achievements.includes(a.id); return `<li class="${has ? 'is-won' : ''}">${icon(has ? 'trophy' : 'lock')}<div><strong>${a.name}</strong><span>${a.text}</span></div></li>`; }).join('');
  return page('Achievements', `
    <div class="summary"><div><span>Achievements earned</span><strong>${s.achievements.length} of ${ACHIEVEMENTS.length}</strong></div><div><span>Beacons lit</span><strong>${t.cleared} of ${LEVEL_COUNT}</strong></div><div><span>Stars</span><strong>${t.stars} of ${LEVEL_COUNT * 3}</strong></div><div><span>Total best score</span><strong>${t.score.toLocaleString()}</strong></div></div>
    <ul class="achievements">${ach}</ul>
    <h2 class="page__h">Records</h2>
    <div class="tablewrap"><table class="records"><thead><tr><th>Level</th><th>Rating</th><th>Best score</th><th>Best time</th><th>Tokens</th><th>Sequences</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="note">Saved in this browser on this device.</p>`, true);
}

/** The settings controls, shared by the Settings page and the pause menu. */
function settingsHtml(withReset) {
  const s = app.save.settings;
  const slider = (key, label, off) => `<label class="field${off ? ' is-off' : ''}"><span class="field__label">${label}</span><input type="range" min="0" max="100" step="5" value="${Math.round(s[key] * 100)}" data-setting="${key}" style="--fill:${s[key] * 100}%"${off ? ' disabled' : ''}><output>${Math.round(s[key] * 100)}</output></label>`;
  const toggle = (key, label) => `<div class="field"><span class="field__label">${label}</span><button type="button" role="switch" aria-checked="${s[key]}" aria-label="${label}" class="toggle${s[key] ? ' is-on' : ''}" data-act="toggle" data-arg="${key}"><i></i></button><output>${s[key] ? 'On' : 'Off'}</output></div>`;
  return `<div class="settings">
    <fieldset><legend>Sound</legend>${toggle('musicOn', 'Music')}${slider('music', 'Music volume', !s.musicOn)}${toggle('soundOn', 'Sound effects')}${slider('sfx', 'Sound effects volume', !s.soundOn)}</fieldset>
    <fieldset><legend>Display</legend><div class="field"><span class="field__label">Fullscreen</span>${button({ act: 'fullscreen', icon: 'full', text: document.fullscreenElement ? 'Leave fullscreen' : 'Go fullscreen' })}</div></fieldset>
    <fieldset><legend>Controls</legend><dl class="keys">${CONTROLS.map(([a, k]) => `<div><dt>${a}</dt><dd>${k}</dd></div>`).join('')}</dl><p class="note">On a phone or tablet, on-screen buttons appear for moving, jumping, running, the node pulses and interacting.</p></fieldset>
    ${withReset ? `<fieldset><legend>Progress</legend><div class="field"><span class="field__label">Erase unlocked levels, scores, stars and achievements</span>${button({ act: 'askReset', variant: 'coral', icon: 'restart', text: 'Reset progress' })}</div></fieldset>` : ''}
  </div>`;
}
const confirmResetHtml = () => `<div class="overlay overlay--top" role="alertdialog" aria-modal="true" aria-labelledby="reset-title"><div class="dialog">
  <h2 id="reset-title">Erase all progress?</h2><p>Unlocked levels, best scores, stars and achievements will be deleted from this browser. Your sound settings stay. This cannot be undone.</p>
  <div class="row">${button({ act: 'doReset', variant: 'coral', text: 'Erase progress' })}${button({ act: 'cancelReset', text: 'Keep progress', focus: true })}</div></div></div>`;

// ---- screen switching ---------------------------------------------------------------------------
const PAGES = { home: homeHtml, levels: levelsHtml, howto: howtoHtml, achievements: achievementsHtml, settings: () => page('Settings', settingsHtml(true)) };

function render() {
  if (app.engine) { app.engine.destroy(); app.engine = null; }
  if (app.hero) { app.hero(); app.hero = null; }
  app.overlay = null;
  if (app.screen === 'game') { mountGame(); return; }
  audio.setPaused(false); audio.setScene('menu');
  root.innerHTML = `<main class="menu menu--${app.screen}"><canvas class="hero" aria-hidden="true"></canvas><div class="menu__shade"></div><div class="menu__content">${PAGES[app.screen]()}</div></main>`;
  app.hero = mountHero(root.querySelector('.hero'), 'home');
  paintThumbs();
}
function refreshPage() { const c = root.querySelector('.menu__content'); if (c) { c.innerHTML = PAGES[app.screen](); paintThumbs(); } }
function paintThumbs() {
  const paint = () => root.querySelectorAll('[data-thumb]').forEach((cv) => { try { renderPreview(cv, Number(cv.dataset.thumb)); } catch { /* thumbnails are decorative */ } });
  paint();
  if (document.fonts?.ready) document.fonts.ready.then(paint);
}
function go(screen) { app.screen = screen; render(); }
function play(id) {
  const lvl = Math.max(1, Math.min(Number(id), app.save.unlocked));
  update({ ...app.save, started: true, lastLevel: lvl });         // remember the latest played level
  app.levelId = lvl; app.screen = 'game'; render();
}

// ---- the play screen -------------------------------------------------------------------------------
function mountGame() {
  const meta = LEVEL_META[app.levelId - 1], touch = isTouch(), ids = getLevel(app.levelId).solenoid.nodes.map((n) => n.id).filter((v, i, a) => a.indexOf(v) === i).sort();
  const nodeBtn = (id) => `<button type="button" class="node node--${id}" data-node="${id}" aria-label="Pulse Node ${id}"><b>${id}</b><small>${NODES[id].key}</small></button>`;
  root.innerHTML = `<div class="stage stage--stable${touch ? ' stage--touch' : ''}">
    <header class="hud">
      <div class="hud__id"><span class="hud__level">Level 0${meta.id}</span><span class="hud__name">${meta.name}</span><p class="hud__objective"><b data-h="objN"></b><span data-h="obj"></span></p></div>
      <div class="sol" data-h="sol" aria-label="Solenoid">
        <div class="sol__nodes">${ids.map(nodeBtn).join('')}</div>
        <div class="sol__meters">
          <div class="meter" title="Pulse cooldown"><span>Pulse</span><i><b data-h="cool"></b></i><em data-h="coolText">Ready</em></div>
          <div class="meter meter--gold" title="Solenoid energy: share of pin-lock steps cleared"><span>Energy</span><i><b data-h="energy"></b></i><em data-h="energyText">0%</em></div>
        </div>
        <div class="sol__seq" data-h="seq" aria-live="off"></div>
      </div>
      <div class="hud__side"><div class="hud__stats">
        <span class="chip chip--count" data-h="countChip" title="Time until the lighthouse shuts down" hidden>${icon('clock')}<b data-h="count"></b><small>left</small></span>
        <span class="chip" title="Timer"><small>Time</small><b data-h="time">0:00</b></span>
        <span class="chip" title="Score"><small>Score</small><b data-h="score">0</b></span>
        <span class="chip" title="Magnetic tokens collected">${icon('token')}<b data-h="tokens">0</b><small data-h="tokensOf"></small></span>
        <span class="chip chip--wind" data-h="windChip" title="Wind">${icon('wind')}<b data-h="wind">Still</b></span>
        <span class="chip chip--fog" data-h="fogChip" title="Fog intensity">${icon('fog')}<b data-h="fog">Clear</b></span>
        <span class="chip chip--hp" title="Health" data-h="hp"></span>
      </div><div class="hud__buttons">${button({ act: 'pause', variant: 'icon', icon: 'pause', label: 'Pause' })}<span data-h="soundBtn">${soundButton()}</span></div></div>
    </header>
    <div class="stage__view"><div class="stage__frame">
      <canvas class="stage__canvas" aria-label="Level ${meta.id}, ${meta.name}. Game canvas"></canvas><div class="edge" aria-hidden="true"></div>
      <div class="warning" role="status" data-h="warning" hidden></div><div class="toasts" aria-live="polite" data-h="toasts"></div>
      <div class="prompt" data-h="prompt" hidden><span data-h="promptText"></span></div>
    </div></div>
    ${touch ? `<p class="rotate">Turn your phone sideways for a bigger view.</p>
    <div class="touch" data-h="touch"><div class="touch__pad"><button type="button" class="pad" aria-label="Move left" data-hold="left">${icon('left')}</button><button type="button" class="pad" aria-label="Move right" data-hold="right">${icon('right')}</button></div>
      <div class="touch__pad touch__pad--right touch__pad--nodes">${ids.map((id) => `<button type="button" class="pad pad--sm pad--node pad--${id}" aria-label="Pulse Node ${id}" data-node="${id}">${id}</button>`).join('')}
        <button type="button" class="pad pad--sm" aria-label="Run" aria-pressed="false" data-run>${icon('run')}</button><button type="button" class="pad pad--sm" aria-label="Interact" data-hold="interact">${icon('hand')}</button><button type="button" class="pad pad--lg" aria-label="Jump" data-hold="jump">${icon('jump')}</button></div></div>` : ''}
    <div data-h="overlay"></div>
  </div>`;
  const stage = root.firstElementChild, h = {};
  stage.querySelectorAll('[data-h]').forEach((n) => { h[n.dataset.h] = n; });
  const canvas = stage.querySelector('canvas'), nodeButtons = [...stage.querySelectorAll('.sol .node')];

  const showToast = (t) => {
    const node = document.createElement('div');
    node.className = `toast${t.good ? ' toast--good' : ''}${t.warn ? ' toast--warn' : ''}`; node.textContent = t.text;
    h.toasts.append(node);
    while (h.toasts.children.length > 3) h.toasts.firstChild.remove();
    setTimeout(() => node.remove(), t.tip ? 5200 : t.brief ? 1500 : 2800);
  };
  const updateHud = (d) => {
    const mood = d.hp === 1 ? 'emergency' : d.countdownLow ? 'critical' : d.wind.level >= 1 ? 'caution' : 'stable';
    stage.className = `stage stage--${mood}${touch ? ' stage--touch' : ''}${d.finale ? ' stage--finale' : ''}`;
    h.objN.textContent = `Objective ${d.objectiveIndex} of ${d.objectiveTotal}`; h.obj.textContent = d.objective;
    for (const b of nodeButtons) { const id = b.dataset.node; b.classList.toggle('is-active', d.active === id); b.classList.toggle('is-fired', d.lastPulse === id); }
    h.cool.style.width = `${d.cooldown * 100}%`; h.coolText.textContent = d.cooldown >= 1 ? 'Ready' : 'Charging';
    h.sol.classList.toggle('is-ready', d.cooldown >= 1); h.sol.classList.toggle('is-locked', !!d.lock);
    h.energy.style.width = `${d.energy * 100}%`; h.energyText.textContent = `${Math.round(d.energy * 100)}%`;
    const seqKey = d.lock ? `${d.lock.label}${d.lock.stage}${d.lock.step}${d.lock.lead}` : `idle${d.active}`;
    if (h.seq.dataset.v !== seqKey) {                                // sequence progress
      h.seq.dataset.v = seqKey;
      h.seq.innerHTML = d.lock
        ? `<span class="sol__label">${esc(d.lock.label)}, step ${d.lock.stage} of ${d.lock.stages}</span><span class="tiles">${[...d.lock.seq].map((id, i) => `<i class="tile tile--${id}${i < d.lock.step ? ' is-done' : i === d.lock.step ? ' is-next' : ''}">${id}</i>`).join('')}</span>`
        : `<span class="sol__label">${d.active ? `Node ${d.active} is live` : 'No node live. No pin-lock engaged.'}</span>`;
    }
    h.toasts.classList.toggle('is-low', !!d.lock);                    // keep messages clear of the rhythm display
    h.countChip.hidden = d.countdown === null;
    if (d.countdown !== null) { h.count.textContent = fmtTime(Math.ceil(d.countdown)); h.countChip.classList.toggle('is-low', d.countdownLow); }
    h.time.textContent = fmtTime(d.time); h.score.textContent = d.score.toLocaleString();
    h.tokens.textContent = d.tokens; h.tokensOf.textContent = `of ${d.tokenTotal}${d.tokensLost ? `, ${d.tokensLost} lost` : ''}`;
    h.wind.textContent = d.wind.dir ? `${d.wind.label} ${d.wind.dir > 0 ? '→' : '←'}` : d.wind.label; h.windChip.className = `chip chip--wind is-w${d.wind.level}`;
    h.fog.textContent = d.fog.label; h.fogChip.className = `chip chip--fog${d.fog.level > 0.15 ? ' is-on' : ''}`;
    if (h.hp.dataset.v !== String(d.hp)) { h.hp.dataset.v = d.hp; h.hp.innerHTML = Array.from({ length: d.maxHp }, (_, i) => `<i class="${i < d.hp ? 'is-on' : ''}">${icon('heart')}</i>`).join(''); h.hp.setAttribute('aria-label', `Health ${d.hp} of ${d.maxHp}`); }
    const warn = d.warning && !app.overlay;
    h.warning.hidden = !warn;
    if (warn) { h.warning.textContent = d.warning; h.warning.className = `warning warning--${mood}`; }
    const pr = d.prompt && !app.overlay ? d.prompt : null;
    h.prompt.hidden = !pr;
    if (pr) { h.promptText.textContent = pr.text; h.prompt.className = `prompt${pr.blocked ? ' prompt--blocked' : ''}`; }
    if (h.touch) h.touch.hidden = !!app.overlay;
  };

  const engine = app.engine = new GameEngine(canvas, {
    levelId: app.levelId, audio, touch,
    onEvent: (type, data) => {
      if (type === 'hud') updateHud(data);
      else if (type === 'toast') showToast(data);
      else if (type === 'complete') {
        const out = recordResult(app.save, data);
        app.save = out.save; app.result = { ...data, isBest: out.isBest, bestScore: out.bestScore, newAchievements: out.newAchievements };
        setOverlay('win');
        if (data.levelId === LEVEL_COUNT) audio.setScene('win');
        for (let i = 0; i < data.stars; i++) setTimeout(() => audio.sfx('star'), 550 + i * 280);
      } else if (type === 'defeat') { app.result = data; setOverlay('over'); }
    },
  });
  try { if (localStorage.getItem('fresnel-solenoid:debug')) window.__fresnel = engine; } catch { /* storage blocked */ }
  engine.input.onPause = () => ACTIONS.pause();
  engine.input.onRestart = () => { if (app.overlay !== 'win') ACTIONS.restart(); };
  engine.input.onFirst = () => audio.unlock();
  const ro = new ResizeObserver(() => engine.resize()); ro.observe(canvas);
  const destroy = engine.destroy.bind(engine);
  engine.destroy = () => { ro.disconnect(); destroy(); audio.setPaused(false); };

  // Mouse or finger on the canvas: pulse the node under the pointer.
  canvas.addEventListener('pointerdown', (e) => {
    const r = canvas.getBoundingClientRect();
    if (engine.clickAt(((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H)) e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect(), x = ((e.clientX - r.left) / r.width) * W, y = ((e.clientY - r.top) / r.height) * H;
    canvas.style.cursor = engine.solenoid.nodes.some((n) => Math.hypot(n.x - x, n.y - y) < 26) ? 'pointer' : '';
  });
  stage.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); audio.unlock(); engine.input.clickNode(b.dataset.node); }));
  stage.querySelectorAll('[data-hold]').forEach((b) => {
    const set = (on) => (e) => { e.preventDefault(); if (on) { b.setPointerCapture?.(e.pointerId); audio.unlock(); } engine.input.setVirtual(b.dataset.hold, on); b.classList.toggle('is-down', on); };
    b.addEventListener('pointerdown', set(true)); b.addEventListener('pointerup', set(false)); b.addEventListener('pointercancel', set(false));
  });
  const runBtn = stage.querySelector('[data-run]');
  runBtn?.addEventListener('pointerdown', (e) => { e.preventDefault(); const on = runBtn.getAttribute('aria-pressed') !== 'true'; runBtn.setAttribute('aria-pressed', on); runBtn.classList.toggle('is-latched', on); engine.input.setVirtual('run', on); });

  audio.setPaused(false); audio.setScene(`l${app.levelId}`); audio.sfx('intro');
  engine.resize(); engine.start();
}

/** Show or clear the pause, victory or defeat screen. */
function setOverlay(kind) {
  app.overlay = kind;
  const host = root.querySelector('[data-h="overlay"]');
  if (!host) return;
  const meta = LEVEL_META[app.levelId - 1], r = app.result;
  if (!kind) host.innerHTML = '';
  else if (kind === 'pause') {
    host.innerHTML = app.pauseView === 'settings'
      ? `<div class="overlay" role="dialog" aria-modal="true" aria-label="Settings"><div class="dialog dialog--wide"><h2>Settings</h2>${settingsHtml(false)}<div class="row">${button({ act: 'pauseView', arg: 'menu', variant: 'cyan', icon: 'back', text: 'Back to pause menu' })}</div></div></div>`
      : `<div class="overlay" role="dialog" aria-modal="true" aria-label="Paused"><div class="dialog"><h2>Paused</h2><p class="dialog__sub">Level 0${meta.id}, ${meta.name}. The storm waits for you.</p>
          <div class="stack">${button({ act: 'resume', variant: 'cyan', icon: 'play', text: 'Resume', focus: true })}${button({ act: 'restart', variant: 'coral', icon: 'restart', text: 'Restart Level' })}${button({ act: 'pauseView', arg: 'settings', icon: 'gear', text: 'Settings' })}${button({ act: 'go', arg: 'home', variant: 'purple', text: 'Main Menu' })}</div></div></div>`;
  } else if (kind === 'win') {
    const final = r.levelId === LEVEL_COUNT, t = totals(app.save);
    const parts = [['objectives', 'Objectives'], ['sequences', 'Pulse sequences'], ['tokens', 'Tokens'], ['time', 'Pace'], ['health', 'Health left'], ['rhythm', 'Clean rhythm'], ['keeper', 'No tokens lost']];
    const names = (r.newAchievements || []).map((id) => ACHIEVEMENTS.find((a) => a.id === id)?.name || id);
    host.innerHTML = `<div class="overlay overlay--win${final ? ' overlay--final' : ''}" role="dialog" aria-modal="true" aria-label="Level completed">${final ? '<canvas class="hero" aria-hidden="true"></canvas>' : ''}
      <div class="dialog dialog--wide dialog--win">${final ? '<p class="final__kicker">The beacon is lit. The whole coast can see it.</p>' : ''}
        <h2 class="win__title">Level completed</h2><p class="dialog__sub">Level 0${r.levelId}: ${meta.name}</p>${stars(r.stars, 'lg')}
        <dl class="stats"><div><dt>Score</dt><dd>${r.score.toLocaleString()}${r.isBest ? '<em>New best</em>' : ''}</dd></div><div><dt>Time taken</dt><dd>${fmtTime(r.time)}</dd></div><div><dt>Tokens collected</dt><dd>${r.tokens} of ${r.tokenTotal}</dd></div><div><dt>Pulse sequences</dt><dd>${r.sequences}${r.mistakes ? `<em class="is-warn">${r.mistakes} reset${r.mistakes > 1 ? 's' : ''}</em>` : '<em>No mistakes</em>'}</dd></div></dl>
        <ul class="parts">${parts.map(([k, label]) => `<li><span>${label}</span><b>${r.parts[k].toLocaleString()}</b></li>`).join('')}<li class="parts__best"><span>Best score</span><b>${r.bestScore.toLocaleString()}</b></li></ul>
        ${final ? `<p class="final__total">All five beacons: ${t.score.toLocaleString()} points, ${t.stars} of 15 stars, ${fmtTime(t.time)} total.</p>` : ''}
        ${names.length ? `<p class="unlocks">Achievement unlocked: ${names.join(', ')}</p>` : ''}
        <div class="row">${final ? button({ act: 'go', arg: 'achievements', variant: 'gold', text: 'Achievements', focus: true }) : button({ act: 'play', arg: r.levelId + 1, variant: 'gold', icon: 'play', text: 'Next Level', focus: true })}${button({ act: 'restart', variant: 'purple', icon: 'restart', text: 'Replay Level' })}${button({ act: 'go', arg: 'home', text: 'Main Menu' })}</div>
      </div></div>`;
    if (final) { app.hero?.(); app.hero = mountHero(host.querySelector('.hero'), 'restored'); }
  } else {
    host.innerHTML = `<div class="overlay overlay--over" role="dialog" aria-modal="true" aria-label="Level failed"><div class="dialog dialog--over">
      <h2 class="over__title">Level failed</h2>
      <p class="dialog__sub">${r.reason} ${meta.name}, objective ${Math.min(r.objectiveTotal, r.objectives + 1)} of ${r.objectiveTotal}.</p>
      <dl class="stats stats--two"><div><dt>Final score</dt><dd>${r.score.toLocaleString()}</dd></div><div><dt>Time</dt><dd>${fmtTime(r.time)}</dd></div></dl>
      <div class="row">${button({ act: 'restart', variant: 'coral', icon: 'restart', text: 'Retry Level', focus: true })}${button({ act: 'go', arg: 'home', text: 'Main Menu' })}</div></div></div>`;
  }
  host.querySelector('[data-focus]')?.focus();
  const touchPad = root.querySelector('[data-h="touch"]'); if (touchPad) touchPad.hidden = !!kind;
}

// ---- what every button does ----------------------------------------------------------------------
const ACTIONS = {
  go: (screen) => go(screen),
  play: (id) => play(id),
  sound: () => { const on = !anySound(); changeSettings({ soundOn: on, musicOn: on }); const slot = root.querySelector('[data-h="soundBtn"]'); if (slot) slot.innerHTML = soundButton(); else refreshPage(); },
  toggle: (key) => { changeSettings({ [key]: !app.save.settings[key] }); refreshSettings(); },
  fullscreen: async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch { /* not available in this frame */ } refreshSettings(); },
  askReset: () => { document.body.insertAdjacentHTML('beforeend', confirmResetHtml()); document.querySelector('.overlay--top [data-focus]')?.focus(); },
  cancelReset: () => document.querySelector('.overlay--top')?.remove(),
  doReset: () => { update(resetProgress(app.save)); document.querySelector('.overlay--top')?.remove(); refreshPage(); },
  pause: () => {
    const e = app.engine; if (!e) return;
    if (app.overlay === null && (e.state === 'play' || e.state === 'intro')) { e.setPaused(true); app.pauseView = 'menu'; setOverlay('pause'); }
    else if (app.overlay === 'pause') { if (app.pauseView === 'settings') { app.pauseView = 'menu'; setOverlay('pause'); } else ACTIONS.resume(); }
  },
  resume: () => { app.engine?.setPaused(false); setOverlay(null); },
  pauseView: (view) => { app.pauseView = view; setOverlay('pause'); },
  restart: () => { if (!app.engine) return; setOverlay(null); app.result = null; root.querySelector('[data-h="toasts"]').innerHTML = ''; audio.setScene(`l${app.levelId}`); app.engine.restart(); },
};
function refreshSettings() { if (app.overlay === 'pause') setOverlay('pause'); else refreshPage(); }

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  audio.unlock(); audio.sfx('click');
  ACTIONS[b.dataset.act]?.(b.dataset.arg);
});
document.addEventListener('mouseover', (e) => { const b = e.target.closest?.('.btn'); if (b && !b.disabled && !b.contains(e.relatedTarget)) audio.sfx('hover'); });
document.addEventListener('input', (e) => {                      // volume sliders update in place while dragged
  const key = e.target.dataset?.setting; if (!key) return;
  const v = Number(e.target.value) / 100;
  changeSettings({ [key]: v }); e.target.style.setProperty('--fill', `${v * 100}%`); e.target.nextElementSibling.textContent = Math.round(v * 100);
  if (key === 'sfx') audio.sfx('token');
});
// Sound may only start after the first click, tap or key press.
window.addEventListener('pointerdown', () => audio.unlock());
window.addEventListener('keydown', (e) => {
  audio.unlock();
  if (e.code !== 'Escape') return;
  const confirm = document.querySelector('.overlay--top');
  if (confirm) confirm.remove(); else if (app.screen !== 'game' && app.screen !== 'home') go('home');
});
document.addEventListener('visibilitychange', () => { if (document.hidden && app.engine && app.overlay === null) ACTIONS.pause(); });
document.addEventListener('contextmenu', (e) => { if (e.target.closest('.touch')) e.preventDefault(); });

audio.apply(app.save.settings);
render();

})();
