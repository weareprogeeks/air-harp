/* Air Harp — strings of light drawn between your hands.
   Hand tracking: MediaPipe HandLandmarker (vendored, runs fully in-browser).
   Rendering: canvas 2D additive glow. Audio: Karplus-Strong plucks (Web Audio).
   Camera never leaves the device. */

'use strict';

const params = new URLSearchParams(location.search);
const MODE_DEMO = params.has('demo');
const FIXTURE = params.get('fixture');       // URL of a video file to use instead of the camera
const AUTO = params.has('auto');             // skip the start tap (testing)
const FIXED = params.has('fixed');           // deterministic 30fps virtual clock (frame-capture)

/* ---------------------------------------------------------------- dom */
const video = document.getElementById('cam');
const canvas = document.getElementById('fx');
const ctx2d = canvas.getContext('2d');
const startEl = document.getElementById('start');
const goBtn = document.getElementById('go');
const loadEl = document.getElementById('load');
const errEl = document.getElementById('err');
const helpEl = document.getElementById('help');

let W = 0, H = 0, DPR = 1;
function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
}
window.addEventListener('resize', resize);
resize();

const diag = () => Math.hypot(W, H);
const px = (nx) => nx * W, py = (ny) => ny * H;

/* ---------------------------------------------------------------- palette */
const PALETTE = [
  { core: '#eaffff', glow: '#35f0ff' },
  { core: '#fff0fd', glow: '#ff3df0' },
  { core: '#fffbe6', glow: '#ffd23d' },
  { core: '#f0fff4', glow: '#54ff9f' },
  { core: '#f4f0ff', glow: '#9d6bff' },
];
let colorIdx = 0;

/* ---------------------------------------------------------------- state */
const strings = [];   // {ax,ay,bx,by, color, bornAt, pluckT, pluckS, pluckVel, id}
let stringId = 0;
const sparks = [];    // {x,y,px,py,vx,vy,life,maxLife,glow}
const MAX_STRINGS = 24;

/* visual FX state: shockwaves, ambient dust, fingertip ribbons, audio-reactive level */
const waves = [];     // {x,y,born,life,maxR,glow}
const dust = [];      // {x,y,vx,vy,r,hue,phase}
let dustReady = false;
const ribbons = [];   // per-hand index-fingertip trail: {pts:[{x,y,t}], col}
let analyser = null, levelBuf = null, audioLevel = 0, audioKick = 0;

/* live thread being stretched between two pinching hands */
let live = null;      // {ax,ay,bx,ay2.. , since, armed}

/* ---------------------------------------------------------------- audio */
let actx = null, outTrim, master, pluckBus, wet, tension = null;

function audioInit() {
  actx = new (window.AudioContext || window.webkitAudioContext)();
  master = actx.createDynamicsCompressor();
  master.threshold.value = -18; master.ratio.value = 6;
  outTrim = actx.createGain(); outTrim.gain.value = 0.55;   // headroom: avoid clipping when drone, echo and plucks stack
  master.connect(outTrim); outTrim.connect(actx.destination);
  analyser = actx.createAnalyser(); analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.8;
  outTrim.connect(analyser); levelBuf = new Uint8Array(analyser.fftSize);

  pluckBus = actx.createGain(); pluckBus.gain.value = 0.85;
  pluckBus.connect(master);

  // simple generated-impulse reverb for air
  const irLen = Math.floor(actx.sampleRate * 1.4);
  const ir = actx.createBuffer(2, irLen, actx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    for (let i = 0; i < irLen; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLen, 2.6);
  }
  const conv = actx.createConvolver(); conv.buffer = ir;
  wet = actx.createGain(); wet.gain.value = 0.16;
  pluckBus.connect(conv); conv.connect(wet); wet.connect(master);

  // ping-pong-ish echo
  echoSend = actx.createGain(); echoSend.gain.value = mus.echo ? 0.3 : 0;
  const dl = actx.createDelay(1.5); dl.delayTime.value = 0.34;
  const dr = actx.createDelay(1.5); dr.delayTime.value = 0.51;
  const fb = actx.createGain(); fb.gain.value = 0.42;
  const lp = actx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600;
  const merger = actx.createChannelMerger(2);
  pluckBus.connect(echoSend); echoSend.connect(dl); dl.connect(lp); lp.connect(fb); fb.connect(dr); dr.connect(dl);
  dl.connect(merger, 0, 0); dr.connect(merger, 0, 1); merger.connect(master);
}
let echoSend = null;

const NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const SCALES = [
  { name: 'Major Pentatonic', steps: [0,2,4,7,9] },
  { name: 'Minor Pentatonic', steps: [0,3,5,7,10] },
  { name: 'Bhairav scale',     steps: [0,1,4,5,7,8,11] },
  { name: 'Yaman scale',       steps: [0,2,4,6,7,9,11] },
  { name: 'Major',            steps: [0,2,4,5,7,9,11] },
  { name: 'Minor',            steps: [0,2,3,5,7,8,10] },
  { name: 'Free (no snap)',   steps: null },
];
const VOICES = ['Harp', 'Sitar', 'Bell'];
const mus = { scale: 0, root: 0, voice: 0, drone: false, echo: true, loop: 'idle' };

function rawFreqForLen(lenPx) {
  const ratio = Math.min(1, Math.max(0.06, lenPx / diag()));
  return 660 * Math.pow(2, -(ratio - 0.06) * 3);   // ~A5 down to ~F#2 (longer = lower)
}
/* length -> {freq, label}; snaps to the chosen scale/key unless Free */
function noteForLen(lenPx) {
  const f = rawFreqForLen(lenPx);
  const sc = SCALES[mus.scale];
  const midiF = 69 + 12 * Math.log2(f / 440);
  if (!sc.steps) return { freq: f, label: NOTE_NAMES[((Math.round(midiF) % 12) + 12) % 12], pc: ((Math.round(midiF) % 12) + 12) % 12 };
  let best = null, bd = 1e9;
  const base = Math.floor(midiF / 12) * 12;
  for (let o = -12; o <= 12; o += 12) for (const st of sc.steps) {
    const m = base + o + mus.root + st;
    const d = Math.abs(m - midiF);
    if (d < bd) { bd = d; best = m; }
  }
  const pc = ((best % 12) + 12) % 12;
  return { freq: 440 * Math.pow(2, (best - 69) / 12), label: NOTE_NAMES[pc] + Math.floor(best / 12 - 1), pc };
}
const freqForLen = (l) => noteForLen(l).freq;

/* Karplus-Strong pluck rendered into a buffer */
function makePluckBuffer(freq, vel, voice) {
  voice = voice === undefined ? mus.voice : voice;
  if (voice === 2) return makeBellBuffer(freq, vel);
  const sr = actx.sampleRate;
  const dur = Math.min(2.6, Math.max(1.0, 2.4 * (140 / freq)));
  const len = Math.floor(sr * dur);
  const N = Math.max(2, Math.round(sr / freq));
  const buf = actx.createBuffer(1, len, sr);
  const out = buf.getChannelData(0);
  const ring = new Float32Array(N);
  for (let i = 0; i < N; i++) ring[i] = (Math.random() * 2 - 1) * (1 - 0.35 * i / N);
  const sitar = voice === 1;
  const damp = (sitar ? 0.9985 : 0.996) - 0.002 * Math.min(1, freq / 900);
  let w = 0;
  for (let n = 0; n < len; n++) {
    const cur = ring[w], nxt = ring[(w + 1) % N];
    out[n] = sitar ? Math.tanh(cur * vel * 3.2) * 0.55 : cur * vel;   // sitar: bridge buzz via soft clipping
    ring[w] = (cur + nxt) * 0.5 * damp;
    w = (w + 1) % N;
  }
  for (let i = 0; i < 8 && i < len; i++) out[i] *= i / 8;   // click-free attack
  return buf;
}

/* Bell: additive inharmonic partials with individual decays */
function makeBellBuffer(freq, vel) {
  const sr = actx.sampleRate, dur = 3.0, len = Math.floor(sr * dur);
  const buf = actx.createBuffer(1, len, sr), out = buf.getChannelData(0);
  const parts = [[1, 1, 2.6], [2.76, 0.5, 1.6], [5.4, 0.28, 1.0], [8.93, 0.14, 0.6], [0.5, 0.35, 3.2]];
  for (const [r, amp, decay] of parts) {
    const w = 2 * Math.PI * freq * r / sr;
    if (freq * r > sr / 2.2) continue;
    for (let n = 0; n < len; n++) out[n] += Math.sin(w * n) * amp * Math.exp(-n / sr / (decay / 3)) * vel * 0.5;
  }
  for (let i = 0; i < 40 && i < len; i++) out[i] *= i / 40;
  return buf;
}

const pluckLog = [];
function playPluck(freq, vel, pan) {
  if (!actx) return;
  const src = actx.createBufferSource();
  src.buffer = makePluckBuffer(freq, vel);
  const p = actx.createStereoPanner ? actx.createStereoPanner() : null;
  if (p) { p.pan.value = Math.max(-1, Math.min(1, pan)); src.connect(p); p.connect(pluckBus); }
  else src.connect(pluckBus);
  src.start();
  pluckLog.push({ t: actx.currentTime, freq: Math.round(freq), vel: +vel.toFixed(2) });
  if (pluckLog.length > 200) pluckLog.shift();
}

function tensionStart() {
  if (!actx || tension) return;
  const osc = actx.createOscillator(); osc.type = 'sine';
  const g = actx.createGain(); g.gain.value = 0.0;
  osc.connect(g); g.connect(master);
  osc.start();
  g.gain.setTargetAtTime(0.045, actx.currentTime, 0.08);
  tension = { osc, g };
}
function tensionSet(freq) {
  if (tension) tension.osc.frequency.setTargetAtTime(freq, actx.currentTime, 0.03);
}
function tensionStop() {
  if (!tension) return;
  const { osc, g } = tension; tension = null;
  g.gain.setTargetAtTime(0, actx.currentTime, 0.05);
  setTimeout(() => { try { osc.stop(); } catch (e) {} }, 300);
}

/* ---------------------------------------------------------------- geometry helpers */
function distPointSeg(pxx, pyy, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((pxx - ax) * dx + (pyy - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return { d: Math.hypot(pxx - cx, pyy - cy), s: t, cx, cy };
}

/* ---------------------------------------------------------------- gestures */
const PINCH_ON = 0.30, PINCH_OFF = 0.55;     // thumb-index distance / hand scale (open hand is typically ~0.9+)
const MIN_THREAD = () => 0.14 * diag();      // px
const HIT_R = () => Math.max(9, 0.010 * diag());

let prevHands = [];
function trackHands(raw) {
  // nearest-neighbour continuity across frames (mirrored coords already applied)
  const used = new Set();
  const out = raw.map(h => {
    let best = -1, bestD = 1e9;
    prevHands.forEach((p, i) => {
      if (used.has(i) || !p.present) return;
      const d = Math.hypot(h.ix - p.ix, h.iy - p.iy);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best >= 0) used.add(best);
    const prev = best >= 0 ? prevHands[best] : null;
    const sm = prev ? 0.45 : 0.0;            // smoothing
    const mix = (a, b) => prev ? a * (1 - sm) + b * sm : a;
    const hand = {
      present: true,
      landmarks: h.landmarks,
      pinchRaw: h.pinchRaw,
      ix: mix(h.ix, prev ? prev.ix : h.ix), iy: mix(h.iy, prev ? prev.iy : h.iy),
      px_: mix(h.px_, prev ? prev.px_ : h.px_), py_: mix(h.py_, prev ? prev.py_ : h.py_),
      prevIx: prev ? prev.ix : h.ix, prevIy: prev ? prev.iy : h.iy,
      pinch: prev ? prev.pinch : false,
    };
    // hysteresis
    if (!hand.pinch && h.pinchRaw < PINCH_ON) hand.pinch = true;
    if (hand.pinch && h.pinchRaw > PINCH_OFF) hand.pinch = false;
    return hand;
  });
  prevHands = out;
  return out;
}

function processGestures(hands, now, dtMs) {
  const pinching = hands.filter(h => h.pinch);

  if (pinching.length === 2) {
    const [h1, h2] = pinching;
    const ax = px(h1.px_), ay = py(h1.py_), bx = px(h2.px_), by = py(h2.py_);
    const len = Math.hypot(bx - ax, by - ay);
    if (!live) live = { since: now };
    live.ax = ax; live.ay = ay; live.bx = bx; live.by = by; live.len = len;
    live.armed = len >= MIN_THREAD() && (now - live.since) > 120;
    if (live.armed) { tensionStart(); tensionSet(freqForLen(len)); }
  } else {
    if (live) {
      if (live.armed) {
        strings.push({
          id: ++stringId,
          ax: live.ax / W, ay: live.ay / H, bx: live.bx / W, by: live.by / H,
          color: PALETTE[colorIdx++ % PALETTE.length],
          bornAt: now, pluckT: -1e9, pluckS: 0.5, pluckVel: 0.5,
        });
        if (strings.length > MAX_STRINGS) strings.shift();
        logEvent({ type: 'anchor', len: Math.round(live.len) });
      }
      live = null;
      tensionStop();
    }
  }

  // plucking: free index fingertips crossing strings
  const hitR = HIT_R();
  for (const h of hands) {
    if (h.pinch) continue;
    const ix = px(h.ix), iy = py(h.iy);
    const pix_ = px(h.prevIx), piy = py(h.prevIy);
    const speed = Math.hypot(ix - pix_, iy - piy) / Math.max(dtMs, 1) * 1000; // px/s
    for (const s of strings) {
      const c = distPointSeg(ix, iy, px(s.ax), py(s.ay), px(s.bx), py(s.by));
      const p = distPointSeg(pix_, piy, px(s.ax), py(s.ay), px(s.bx), py(s.by));
      if (c.d < hitR && p.d >= hitR * 0.8 && speed > 0.18 * diag() && now - s.pluckT > 130) {
        const vel = Math.min(1, 0.35 + speed / (2.2 * diag()));
        s.pluckT = now; s.pluckS = c.s; s.pluckVel = vel;
        const lenPx = Math.hypot(px(s.bx) - px(s.ax), py(s.by) - py(s.ay));
        const nt = noteForLen(lenPx);
        playPluck(nt.freq, vel, (c.cx / W) * 2 - 1);
        loopRecord(now, s.id, nt.freq, vel, (c.cx / W) * 2 - 1);
        sympathetic(s, nt.pc, now, vel);
        s.flashNote = now;
        spawnSparks(c.cx, c.cy, px(s.bx) - px(s.ax), py(s.by) - py(s.ay), speed, s.color);
        spawnWave(c.cx, c.cy, s.color, vel, now);
        dustBurst(c.cx, c.cy, vel);
        audioKick = Math.min(1, audioKick + 0.35 + 0.5 * vel);
        logEvent({ type: 'pluck', s: +c.s.toFixed(2), speed: Math.round(speed) });
      }
    }
  }
}

/* strings on the same pitch class or a fifth above shimmer in sympathy (visual only) */
function sympathetic(src, pc, now, vel) {
  for (const o of strings) {
    if (o === src || now - o.pluckT < 400) continue;
    const l = Math.hypot(px(o.bx) - px(o.ax), py(o.by) - py(o.ay));
    const op = noteForLen(l).pc;
    if (op === pc || op === (pc + 7) % 12) { o.pluckT = now; o.pluckVel = 0.22 * vel; o.pluckS = 0.5; }
  }
}

/* ---- looper: record 8s of plucks, then replay forever ---- */
const LOOP_MS = 8000;
const loopEv = []; let loopT0 = 0, loopLastT = 0;
function loopRecord(now, id, freq, vel, pan) {
  if (mus.loop === 'rec') loopEv.push({ t: now - loopT0, id, freq, vel, pan, done: false });
}
function loopButton(state) {
  const b = document.getElementById('btn-loop');
  b.textContent = state === 'rec' ? 'Rec 8' : state === 'play' ? 'Loop on' : 'Loop';
  b.classList.toggle('on', state !== 'idle');
}
function loopToggle() {
  if (!actx) return;
  if (mus.loop === 'idle') { loopEv.length = 0; mus.loop = 'rec'; loopT0 = lastTs; loopLastT = 0; }
  else { mus.loop = 'idle'; loopEv.length = 0; }
  loopButton(mus.loop);
}
function loopTick(now) {
  if (mus.loop === 'idle') return;
  const pos = now - loopT0;
  if (mus.loop === 'rec') {
    const left = Math.max(0, Math.ceil((LOOP_MS - pos) / 1000));
    document.getElementById('btn-loop').textContent = 'Rec ' + left;
    if (pos >= LOOP_MS) {
      if (!loopEv.length) { mus.loop = 'idle'; loopButton('idle'); return; }
      mus.loop = 'play'; loopT0 = now; loopLastT = 0; loopButton('play');
    }
    return;
  }
  let p = pos % LOOP_MS;
  const cyc = Math.floor(pos / LOOP_MS);
  const wrapped = cyc > (loopTick.cyc || 0); loopTick.cyc = cyc;
  for (const e of loopEv) {
    const inWin = wrapped ? (e.t > loopLastT || e.t <= p) : (e.t > loopLastT && e.t <= p);
    if (inWin) {
      playPluck(e.freq, e.vel * 0.9, e.pan);
      const s = strings.find(q => q.id === e.id);
      if (s) { s.pluckT = now; s.pluckVel = e.vel; s.pluckS = 0.5; s.flashNote = now;
        spawnSparks((px(s.ax) + px(s.bx)) / 2, (py(s.ay) + py(s.by)) / 2, px(s.bx) - px(s.ax), py(s.by) - py(s.ay), 0.3 * diag(), s.color);
        spawnWave((px(s.ax) + px(s.bx)) / 2, (py(s.ay) + py(s.by)) / 2, s.color, e.vel * 0.6, now); }
    }
  }
  loopLastT = p;
}

/* ---- drone: tanpura-like bed on the root and its fifth ---- */
let droneNodes = null;
function droneUpdate() {
  document.getElementById('btn-drone').classList.toggle('on', mus.drone);
  if (!actx) return;
  if (droneNodes) { const d = droneNodes; droneNodes = null; d.g.gain.setTargetAtTime(0, actx.currentTime, 0.4); setTimeout(() => d.oscs.forEach(o => { try { o.stop(); } catch (e) {} }), 2500); }
  if (!mus.drone) return;
  const rootF = 440 * Math.pow(2, (mus.root + 48 - 69) / 12);      // root around C3..B3
  const g = actx.createGain(); g.gain.value = 0;
  const lp = actx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 700; lp.Q.value = 2;
  const lfo = actx.createOscillator(); lfo.frequency.value = 0.18;
  const lg = actx.createGain(); lg.gain.value = 260; lfo.connect(lg); lg.connect(lp.frequency);
  const oscs = [lfo];
  [[0.5, 0.9], [1, 0.7], [1.5, 0.55], [1, 0.5]].forEach(([r, a], i) => {
    const o = actx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = rootF * r; o.detune.value = (i - 1.5) * 4;
    const og = actx.createGain(); og.gain.value = a * 0.07;
    const sl = actx.createGain(); sl.gain.value = 1;           // slow swell per string like a tanpura cycle
    const sw = actx.createOscillator(); sw.frequency.value = 0.21 + i * 0.037;
    const swg = actx.createGain(); swg.gain.value = 0.5; sw.connect(swg); swg.connect(sl.gain);
    o.connect(og); og.connect(sl); sl.connect(lp); o.start(); sw.start(); oscs.push(o, sw);
  });
  lp.connect(g); g.connect(master); lfo.start();
  g.gain.setTargetAtTime(1, actx.currentTime, 0.8);
  droneNodes = { g, oscs };
}

function spawnSparks(x, y, dx, dy, speed, color) {
  const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
  const n = Math.min(40, 10 + Math.floor(speed / (0.05 * diag())));
  for (let i = 0; i < n; i++) {
    const dir = Math.random() < 0.5 ? 1 : -1;
    const along = (0.25 + Math.random() * 0.9) * 0.35 * diag() * dir;
    const perp = (Math.random() - 0.5) * 0.12 * diag();
    sparks.push({
      x, y, px: x, py: y,
      vx: dx * along - dy * perp,
      vy: dy * along + dx * perp - 0.03 * diag() * Math.random(),
      life: 0, maxLife: 0.35 + Math.random() * 0.65,
      glow: color.glow,
    });
  }
}

/* ---------------------------------------------------------------- FX systems */
/* smoothed loudness of the real audio output, drives the aurora */
function updateAudioLevel(dt) {
  let target = 0;
  if (analyser && actx && actx.state === 'running') {
    analyser.getByteTimeDomainData(levelBuf);
    let sum = 0, n = 0;
    for (let i = 0; i < levelBuf.length; i += 4) { const v = (levelBuf[i] - 128) / 128; sum += v * v; n++; }
    target = Math.min(1, Math.sqrt(sum / n) * 3.4);
  }
  audioLevel += (target - audioLevel) * Math.min(1, dt * (target > audioLevel ? 16 : 4));
  audioKick *= Math.max(0, 1 - dt * 3.0);
}

/* pluck shockwave rings */
function spawnWave(x, y, color, vel, now) {
  waves.push({ x, y, born: now, life: 0.75 + 0.45 * vel, maxR: (0.09 + 0.15 * vel) * diag(), glow: color.glow });
  if (waves.length > 14) waves.shift();
}
function drawWaves(now) {
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter'; ctx2d.lineCap = 'round';
  for (let i = waves.length - 1; i >= 0; i--) {
    const w = waves[i], k = (now - w.born) / 1000 / w.life;
    if (k >= 1) { waves.splice(i, 1); continue; }
    const a = (1 - k) * (1 - k);
    const r = (0.12 + 0.88 * k) * w.maxR;
    ctx2d.strokeStyle = w.glow; ctx2d.globalAlpha = a * 0.55; ctx2d.lineWidth = 5 * (1 - k) + 1;
    ctx2d.beginPath(); ctx2d.arc(w.x, w.y, r, 0, 7); ctx2d.stroke();
    ctx2d.strokeStyle = '#ffffff'; ctx2d.globalAlpha = a * 0.35; ctx2d.lineWidth = 1.4;
    ctx2d.beginPath(); ctx2d.arc(w.x, w.y, r * 0.82, 0, 7); ctx2d.stroke();
  }
  ctx2d.restore();
}

/* ambient dust: drifting motes that swirl toward hands and blow out on plucks */
const DUST_HUES = ['#7df3ff', '#c39bff', '#ffd9f4', '#a8ffc9'];
let dustSprites = null;
function dustSprite(color) {
  const c = document.createElement('canvas'); c.width = c.height = 24;
  const g2 = c.getContext('2d');
  const g = g2.createRadialGradient(12, 12, 0, 12, 12, 12);
  g.addColorStop(0, '#ffffff'); g.addColorStop(0.25, color); g.addColorStop(1, 'transparent');
  g2.fillStyle = g; g2.beginPath(); g2.arc(12, 12, 12, 0, 7); g2.fill();
  return c;
}
function dustInit() {
  dustSprites = DUST_HUES.map(dustSprite);
  const n = Math.max(48, Math.min(120, Math.round(W * H / 12000)));
  for (let i = 0; i < n; i++) {
    dust.push({
      x: Math.random() * W, y: Math.random() * H, vx: 0, vy: 0,
      r: 3 + Math.random() * 8, hue: i % dustSprites.length, phase: Math.random() * 7,
    });
  }
  dustReady = true;
}
function dustBurst(x, y, vel) {
  const R = 0.42 * diag();
  for (const p of dust) {
    const dx = p.x - x, dy = p.y - y, d = Math.hypot(dx, dy);
    if (d > R || d < 1) continue;
    const f = (1 - d / R) * (0.10 + 0.22 * vel) * diag();
    p.vx += (dx / d) * f; p.vy += (dy / d) * f;
  }
}
function dustStepDraw(dt, now, hands) {
  if (!dustReady) dustInit();
  const t = now / 1000, D = diag();
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter';
  for (const p of dust) {
    // slow curl drift
    p.vx += Math.sin(p.y * 0.0016 + t * 0.24 + p.phase) * 0.006 * D * dt;
    p.vy += Math.cos(p.x * 0.0014 - t * 0.19 + p.phase * 1.7) * 0.005 * D * dt;
    // swirl toward the nearest hand
    let hd = 1e9, hx = 0, hy = 0;
    for (const h of hands) {
      const d = Math.hypot(px(h.ix) - p.x, py(h.iy) - p.y);
      if (d < hd) { hd = d; hx = px(h.ix); hy = py(h.iy); }
    }
    if (hd < 0.30 * D && hd > 1) {
      const dx = (hx - p.x) / hd, dy = (hy - p.y) / hd;
      const s = (1 - hd / (0.30 * D)) * 0.16 * D;
      p.vx += (-dy * s + dx * s * 0.22) * dt * 8;
      p.vy += (dx * s + dy * s * 0.22) * dt * 8;
    }
    p.vx *= (1 - 1.7 * dt); p.vy *= (1 - 1.7 * dt);
    p.x += p.vx * dt; p.y += p.vy * dt;
    if (p.x < -20) p.x = W + 20; else if (p.x > W + 20) p.x = -20;
    if (p.y < -20) p.y = H + 20; else if (p.y > H + 20) p.y = -20;
    const tw = 0.35 + 0.3 * Math.sin(t * 1.7 + p.phase * 3);
    ctx2d.globalAlpha = tw * (0.5 + 0.5 * Math.min(1, Math.hypot(p.vx, p.vy) / (0.05 * D)));
    const s2 = p.r * 2;
    ctx2d.drawImage(dustSprites[p.hue], p.x - p.r, p.y - p.r, s2, s2);
  }
  ctx2d.restore();
}

/* sound-reactive aurora backdrop (additive, sits behind everything) */
function drawAurora(now, level) {
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter';
  const t = now / 1000;
  const bands = [
    { hue: 190, x: 0.30 + 0.16 * Math.sin(t * 0.11), y: 0.30 + 0.10 * Math.sin(t * 0.07 + 1), r: 0.62 },
    { hue: 268, x: 0.72 + 0.14 * Math.sin(t * 0.09 + 2), y: 0.58 + 0.11 * Math.sin(t * 0.13), r: 0.55 },
    { hue: 318, x: 0.48 + 0.18 * Math.sin(t * 0.07 + 4), y: 0.84 + 0.07 * Math.sin(t * 0.1 + 3), r: 0.48 },
  ];
  for (const b of bands) {
    const X = b.x * W, Y = b.y * H, R = b.r * diag() * 0.55;
    const a = 0.016 + level * 0.06;
    const g = ctx2d.createRadialGradient(X, Y, 0, X, Y, R);
    g.addColorStop(0, `hsla(${b.hue + 18 * Math.sin(t * 0.05)}, 90%, 55%, ${a})`);
    g.addColorStop(1, 'transparent');
    ctx2d.fillStyle = g; ctx2d.beginPath(); ctx2d.arc(X, Y, R, 0, 7); ctx2d.fill();
  }
  ctx2d.restore();
}

/* electric arc between the two hands while a string is being stretched */
function drawArc(ax, ay, bx, by, color, now) {
  const SEG = 14;
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len;
  const jit = Math.min(0.05 * diag(), len * 0.12);
  const pass = (width, alpha, style) => {
    ctx2d.strokeStyle = style; ctx2d.lineWidth = width; ctx2d.globalAlpha = alpha;
    ctx2d.beginPath();
    for (let i = 0; i <= SEG; i++) {
      const s = i / SEG;
      const env = Math.sin(Math.PI * s);            // pinned ends
      const off = (Math.random() - 0.5) * 2 * jit * env;
      const X = ax + dx * s + nx * off, Y = ay + dy * s + ny * off;
      i ? ctx2d.lineTo(X, Y) : ctx2d.moveTo(X, Y);
    }
    ctx2d.stroke();
  };
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter'; ctx2d.lineCap = 'round'; ctx2d.lineJoin = 'round';
  pass(7, 0.16, color.glow);
  pass(2.6, 0.5, color.glow);
  pass(1.1, 0.9, '#ffffff');
  ctx2d.restore();
}

/* fingertip light ribbons: fading trail behind each index finger */
const RIBBON_COLS = ['#8feaff', '#e0a8ff'];
function ribbonsUpdate(hands, now) {
  for (let i = 0; i < hands.length; i++) {
    if (!ribbons[i]) ribbons[i] = { pts: [], col: RIBBON_COLS[i % RIBBON_COLS.length] };
    const pts = ribbons[i].pts;
    const X = px(hands[i].ix), Y = py(hands[i].iy);
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(X - last.x, Y - last.y) > 3) pts.push({ x: X, y: Y, t: now });
    while (pts.length && now - pts[0].t > 420) pts.shift();
  }
  for (let i = hands.length; i < ribbons.length; i++) ribbons[i].pts.length = 0;
}
function ribbonsDraw(now) {
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter'; ctx2d.lineCap = 'round'; ctx2d.lineJoin = 'round';
  for (const r of ribbons) {
    const pts = r.pts;
    for (let i = 1; i < pts.length; i++) {
      const age = (now - pts[i].t) / 420;
      const a = (1 - age);
      ctx2d.strokeStyle = r.col; ctx2d.globalAlpha = a * a * 0.55;
      ctx2d.lineWidth = 0.5 + 4.5 * (1 - age);
      ctx2d.beginPath(); ctx2d.moveTo(pts[i - 1].x, pts[i - 1].y); ctx2d.lineTo(pts[i].x, pts[i].y); ctx2d.stroke();
    }
  }
  ctx2d.restore();
}

/* ---------------------------------------------------------------- rendering */
const HAND_CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]
];

function glowStroke(pathFn, color, width, alpha) {
  ctx2d.save();
  ctx2d.globalCompositeOperation = 'lighter';
  ctx2d.strokeStyle = color; ctx2d.lineWidth = width; ctx2d.globalAlpha = alpha;
  ctx2d.lineCap = 'round'; ctx2d.lineJoin = 'round';
  ctx2d.beginPath(); pathFn(); ctx2d.stroke();
  ctx2d.restore();
}

function drawString(ax, ay, bx, by, color, vibAmp, vibPhase, alphaScale) {
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len;         // perpendicular
  const SEG = 26;
  const path = (ampScale) => () => {
    for (let i = 0; i <= SEG; i++) {
      const s = i / SEG;
      const off = vibAmp * ampScale * (
        Math.sin(Math.PI * s) * Math.sin(vibPhase)
        + 0.45 * Math.sin(2 * Math.PI * s) * Math.sin(vibPhase * 2.03)
        + 0.24 * Math.sin(3 * Math.PI * s) * Math.sin(vibPhase * 3.07));
      const x = ax + dx * s + nx * off, y = ay + dy * s + ny * off;
      i ? ctx2d.lineTo(x, y) : ctx2d.moveTo(x, y);
    }
  };
  const a = alphaScale;
  glowStroke(path(1), color.glow, 11, 0.10 * a);
  glowStroke(path(1), color.glow, 4.5, 0.30 * a);
  glowStroke(path(1), color.core, 1.6, 0.95 * a);

  // endpoint orbs
  for (const [ex, ey] of [[ax, ay], [bx, by]]) {
    const g = ctx2d.createRadialGradient(ex, ey, 0, ex, ey, 14);
    g.addColorStop(0, color.core); g.addColorStop(0.35, color.glow + 'aa'); g.addColorStop(1, 'transparent');
    ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter'; ctx2d.globalAlpha = 0.8 * a;
    ctx2d.fillStyle = g; ctx2d.beginPath(); ctx2d.arc(ex, ey, 14, 0, 7); ctx2d.fill(); ctx2d.restore();
  }
}

let labelsThisFrame = [];
function drawNoteLabel(s, lenPx, now) {
  const nt = noteForLen(lenPx);
  const mx = (px(s.ax) + px(s.bx)) / 2;
  let my = (py(s.ay) + py(s.by)) / 2;
  // collision: if another label sits within 40px horizontally and 22px vertically, stack this one upward
  for (let k = 0; k < 6; k++) {
    if (labelsThisFrame.some(l => Math.abs(l.x - mx) < 40 && Math.abs(l.y - my) < 22)) my -= 22; else break;
  }
  labelsThisFrame.push({ x: mx, y: my });
  const hot = Math.max(0, 1 - (now - (s.flashNote || -1e9)) / 700);
  ctx2d.save();
  ctx2d.font = (12 + 8 * hot) + 'px "Avenir Next", system-ui, sans-serif';
  ctx2d.textAlign = 'center'; ctx2d.textBaseline = 'bottom';
  ctx2d.globalAlpha = 0.55 + 0.45 * hot;
  ctx2d.shadowColor = s.color.glow; ctx2d.shadowBlur = 8 + 14 * hot;
  ctx2d.fillStyle = hot > 0.05 ? '#ffffff' : s.color.core;
  ctx2d.fillText(nt.label, mx, my - 8 - 6 * hot);
  ctx2d.restore();
}

function render(now, dt, hands) {
  labelsThisFrame = [];
  updateAudioLevel(dt);
  // neon afterglow: fade the previous frame toward transparent instead of clearing
  ctx2d.save();
  ctx2d.globalCompositeOperation = 'destination-out';
  ctx2d.fillStyle = 'rgba(0,0,0,0.30)';
  ctx2d.fillRect(0, 0, canvas.width, canvas.height);
  ctx2d.restore();
  ctx2d.save(); ctx2d.scale(DPR, DPR);

  drawAurora(now, Math.min(1, audioLevel + audioKick * 0.7));
  dustStepDraw(dt, now, hands);

  // hand presence: soft palm aura + faint skeleton
  for (const h of hands) {
    if (!h.landmarks) continue;
    const ax = px((h.landmarks[0].x + h.landmarks[9].x) / 2), ay = py((h.landmarks[0].y + h.landmarks[9].y) / 2);
    ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter';
    const ag = ctx2d.createRadialGradient(ax, ay, 0, ax, ay, 52);
    ag.addColorStop(0, 'rgba(160,220,255,0.10)'); ag.addColorStop(1, 'transparent');
    ctx2d.fillStyle = ag; ctx2d.beginPath(); ctx2d.arc(ax, ay, 52, 0, 7); ctx2d.fill();
    ctx2d.restore();
    ctx2d.save();
    ctx2d.strokeStyle = 'rgba(70,255,150,0.13)'; ctx2d.lineWidth = 1.1;
    ctx2d.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx2d.moveTo(px(h.landmarks[a].x), py(h.landmarks[a].y));
      ctx2d.lineTo(px(h.landmarks[b].x), py(h.landmarks[b].y));
    }
    ctx2d.stroke();
    ctx2d.fillStyle = 'rgba(255,90,90,0.30)';
    for (const lm of h.landmarks) {
      ctx2d.beginPath(); ctx2d.arc(px(lm.x), py(lm.y), 1.8, 0, 7); ctx2d.fill();
    }
    ctx2d.restore();
  }

  // anchored strings
  for (const s of strings) {
    const age = (now - s.pluckT) / 1000;
    const lenPx = Math.hypot(px(s.bx) - px(s.ax), py(s.by) - py(s.ay));
    const vibAmp = age < 1.6 ? 0.045 * lenPx * s.pluckVel * Math.exp(-age * 3.2) : 0;
    const vibPhase = age * 2 * Math.PI * 13;
    const flash = Math.max(0, 1 - (now - s.bornAt) / 350);
    drawString(px(s.ax), py(s.ay), px(s.bx), py(s.by), s.color, vibAmp, vibPhase, 0.85 + 0.6 * flash);
    drawNoteLabel(s, lenPx, now);
  }

  // live thread being stretched
  if (live) {
    const pulse = 0.55 + 0.35 * Math.sin(now / 90);
    const c = PALETTE[colorIdx % PALETTE.length];
    drawString(live.ax, live.ay, live.bx, live.by, c, 0, 0, live.armed ? 1 : pulse * 0.7);
    if (live.armed) drawArc(live.ax, live.ay, live.bx, live.by, c, now);
    if (live.armed) drawNoteLabel({ ax: live.ax / W, ay: live.ay / H, bx: live.bx / W, by: live.by / H, color: c, flashNote: now }, live.len, now);
  }

  // pluck shockwaves
  drawWaves(now);

  // sparks
  ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter'; ctx2d.lineCap = 'round';
  for (let i = sparks.length - 1; i >= 0; i--) {
    const sp = sparks[i];
    sp.life += dt;
    if (sp.life > sp.maxLife) { sparks.splice(i, 1); continue; }
    sp.px = sp.x; sp.py = sp.y;
    sp.x += sp.vx * dt; sp.y += sp.vy * dt;
    sp.vx *= (1 - 1.6 * dt); sp.vy *= (1 - 1.6 * dt); sp.vy += 0.10 * diag() * dt * 0.2;
    const a = 1 - sp.life / sp.maxLife;
    ctx2d.strokeStyle = sp.glow; ctx2d.globalAlpha = a * 0.9;
    ctx2d.lineWidth = 1.4;
    ctx2d.beginPath(); ctx2d.moveTo(sp.px, sp.py); ctx2d.lineTo(sp.x, sp.y); ctx2d.stroke();
    ctx2d.globalAlpha = a;
    ctx2d.fillStyle = '#ffffff';
    ctx2d.beginPath(); ctx2d.arc(sp.x, sp.y, 1.3, 0, 7); ctx2d.fill();
  }
  ctx2d.restore();

  // fingertip markers + pinch rings
  ribbonsUpdate(hands, now);
  for (const h of hands) {
    const tips = [[h.ix, h.iy], [h.tx, h.ty]];
    ctx2d.save(); ctx2d.globalCompositeOperation = 'lighter';
    for (const [tx, ty] of tips) {
      if (tx === undefined) continue;
      const X = px(tx), Y = py(ty);
      const g = ctx2d.createRadialGradient(X, Y, 0, X, Y, 9);
      g.addColorStop(0, 'rgba(255,255,255,.95)'); g.addColorStop(1, 'transparent');
      ctx2d.fillStyle = g; ctx2d.beginPath(); ctx2d.arc(X, Y, 9, 0, 7); ctx2d.fill();
    }
    ctx2d.restore();
    if (h.pinch) {
      ctx2d.save();
      ctx2d.strokeStyle = 'rgba(255,255,255,.75)'; ctx2d.lineWidth = 1.6;
      ctx2d.beginPath(); ctx2d.arc(px(h.px_), py(h.py_), 10 + 3 * Math.sin(now / 120), 0, 7); ctx2d.stroke();
      ctx2d.restore();
    }
  }
  ribbonsDraw(now);
  ctx2d.restore();
}

/* ---------------------------------------------------------------- inputs */
function handFromLandmarks(lm) {
  const handScale = Math.hypot(lm[0].x - lm[9].x, lm[0].y - lm[9].y) || 1e-6;
  const pinchRaw = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handScale;
  const m = (lm2) => ({ x: 1 - lm2.x, y: lm2.y });           // mirror to match the on-screen selfie view
  const landmarks = lm.map(m);
  return {
    landmarks,
    pinchRaw,
    ix: landmarks[8].x, iy: landmarks[8].y,
    tx: landmarks[4].x, ty: landmarks[4].y,
    px_: (landmarks[4].x + landmarks[8].x) / 2,
    py_: (landmarks[4].y + landmarks[8].y) / 2,
  };
}

let landmarker = null;
async function initLandmarker() {
  const { FilesetResolver, HandLandmarker } = await import('./vendor/vision_bundle.mjs');
  const vision = await FilesetResolver.forVisionTasks('./vendor');
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: './vendor/hand_landmarker.task', delegate },
    runningMode: 'VIDEO', numHands: 2,
    minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  try { landmarker = await HandLandmarker.createFromOptions(vision, opts('GPU')); }
  catch (e) { landmarker = await HandLandmarker.createFromOptions(vision, opts('CPU')); }
}

async function startCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
  });
  video.srcObject = stream;
  await video.play();
}

function startFixture(url) {
  video.src = url; video.loop = true; video.muted = true;
  return video.play();
}

/* ---- demo puppet: synthetic hands so the whole pipeline can run headless ---- */
function synthHand(cx, cy, pinchT, spread) {
  // cx,cy = palm centre (normalised, already mirrored space); pinchT 0=open 1=pinched
  const s = 0.09;                       // hand size
  const out = new Array(21);
  out[0] = { x: cx, y: cy + s * 1.15 };                                   // 0 wrist
  const pinchX = cx + Math.cos(-2.05) * s * 0.8, pinchY = cy + Math.sin(-2.05) * s * 0.8;
  const fingers = [
    { base: 1,  a: -2.85, seg: 0.30, toPinch: true  },                    // thumb  1-4
    { base: 5,  a: -1.85, seg: 0.36, toPinch: true  },                    // index  5-8
    { base: 9,  a: -1.57, seg: 0.40, toPinch: false },                    // middle 9-12
    { base: 13, a: -1.25, seg: 0.36, toPinch: false },                    // ring   13-16
    { base: 17, a: -0.95, seg: 0.28, toPinch: false },                    // pinky  17-20
  ];
  for (const f of fingers) {
    const bx = cx + Math.cos(f.a) * s * 0.45, by = cy + Math.sin(f.a) * s * 0.45;
    for (let j = 0; j < 4; j++) {
      let x, y;
      const r = s * f.seg * (j + 1) * (1 - 0.15 * pinchT);
      const ang = f.a - spread * 0.06 * ((f.base - 9) / 8);
      x = bx + Math.cos(ang) * r; y = by + Math.sin(ang) * r;
      if (f.toPinch && j === 3) {
        x = x + (pinchX - x) * pinchT;
        y = y + (pinchY - y) * pinchT;
      }
      out[f.base + j] = { x, y };
    }
  }
  const pinchDist = Math.hypot(out[4].x - out[8].x, out[4].y - out[8].y);
  const scale = Math.hypot(out[0].x - out[9].x, out[0].y - out[9].y) || 1e-6;
  return {
    landmarks: out,
    pinchRaw: pinchDist / scale,
    ix: out[8].x, iy: out[8].y, tx: out[4].x, ty: out[4].y,
    px_: (out[4].x + out[8].x) / 2, py_: (out[4].y + out[8].y) / 2,
  };
}

const ease = (t) => t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t);
function demoHands(now) {
  const t = (now / 1000) % 16;            // 16s loop
  const L = { x: 0.32, y: 0.55 }, R = { x: 0.68, y: 0.55 };
  let pinchL = 0, pinchR = 0, lx = L.x, ly = L.y, rx = R.x, ry = R.y;

  if (t < 0.8) { /* rest */ }
  else if (t < 1.2) { pinchL = pinchR = ease((t - 0.8) / 0.4); }
  else if (t < 2.6) { pinchL = pinchR = 1; const k = ease((t - 1.2) / 1.4); lx = 0.48 - 0.26 * k; rx = 0.52 + 0.26 * k; }
  else if (t < 3.2) { const k = ease((t - 2.6) / 0.6); pinchL = pinchR = 1 - k; lx = 0.22; rx = 0.78; }
  else if (t < 3.8) { lx = 0.30 + 0.08 * ease((t - 3.2) / 0.6); rx = 0.70 - 0.08 * ease((t - 3.2) / 0.6); ly = ry = 0.38; pinchL = pinchR = ease((t - 3.2) / 0.6); }
  else if (t < 5.0) { pinchL = pinchR = 1; ly = ry = 0.38; const k = ease((t - 3.8) / 1.2); lx = 0.42 - 0.13 * k; rx = 0.58 + 0.13 * k; }
  else if (t < 5.6) { pinchL = pinchR = 1 - ease((t - 5.0) / 0.6); }
  else if (t < 6.6) { const k = (t - 5.6) / 1.0; rx = 0.85 - 0.7 * k; ry = 0.45 + 0.05 * Math.sin(k * 9); }   // strum sweep
  else if (t < 8.0) { rx = 0.15 + 0.7 * ease((t - 6.6) / 1.4); ry = 0.62; }
  else if (t < 9.0) { const k = (t - 8.0) / 1.0; rx = 0.85 - 0.7 * k; ry = 0.30; }                            // fast flick
  else if (t < 10.4) { rx = 0.5; ry = 0.75; lx = 0.3; ly = 0.7; pinchL = ease((t - 9.4)); }
  else { const k = (t - 10.4) / 5.6; lx = 0.3 + 0.1 * Math.sin(k * 6); ly = 0.7 + 0.08 * Math.cos(k * 5); rx = 0.6 + 0.12 * Math.sin(k * 4.4); ry = 0.5 + 0.1 * Math.cos(k * 3.7); }

  return [synthHand(lx, ly, pinchL, 1), synthHand(rx, ry, pinchR, 1)];
}

/* ---------------------------------------------------------------- event log (testing hooks) */
const eventLog = [];
function logEvent(e) { eventLog.push({ ...e, at: performance.now() }); if (eventLog.length > 400) eventLog.shift(); }

window.__airharp = {
  strings: () => strings.length,
  state: () => ({ live: !!live, armed: !!(live && live.armed), liveLen: live ? Math.round(live.len) : 0, pinch: prevHands.map(h => h.pinch), pinchRaw: prevHands.map(h => +h.pinchRaw.toFixed(3)) }),
  fixtureStats: () => ({ ...fixtureStats }),
  events: () => eventLog.slice(),
  plucks: () => pluckLog.slice(),
  mus, noteForLen, loopEv: () => loopEv.length, droneOn: () => !!droneNodes,
  rec: () => { if (!actx) audioInit(); const d = actx.createMediaStreamDestination(); outTrim.connect(d); const chunks = []; const r = new MediaRecorder(d.stream); r.ondataavailable = e => chunks.push(e.data); r.start(); window.__rec = { r, chunks }; },
  recStop: () => new Promise(res => { window.__rec.r.onstop = async () => { const buf = await new Blob(window.__rec.chunks).arrayBuffer(); res(Array.from(new Uint8Array(buf))); }; window.__rec.r.stop(); }),
  note: (f, v = 0.8, p = 0) => playPluck(f, v, p), droneToggle: () => { mus.drone = !mus.drone; droneUpdate(); },
  audioState: () => actx ? actx.state : 'none',
  clear: () => { strings.length = 0; },
  testPluck: (freq, vel = 0.8) => {
    if (!actx) audioInit();
    const b = makePluckBuffer(freq, vel);
    const d = b.getChannelData(0);
    let peak = 0, zc = 0, r0 = 0, r1 = 0;
    for (let i = 0; i < d.length; i++) {
      peak = Math.max(peak, Math.abs(d[i]));
      if (i > 0 && Math.sign(d[i]) !== Math.sign(d[i - 1])) zc++;
      if (i < 2000) r0 += d[i] * d[i];
      if (i > d.length - 2000) r1 += d[i] * d[i];
    }
    const durS = d.length / b.sampleRate;
    return { durS: +durS.toFixed(2), peak: +peak.toFixed(3), estFreq: +(zc / 2 / durS).toFixed(1), rmsStart: +Math.sqrt(r0 / 2000).toFixed(4), rmsEnd: +Math.sqrt(r1 / 2000).toFixed(4) };
  },
};

/* ---------------------------------------------------------------- main loop */
let running = false, lastTs = 0, lastVideoTime = -1, fixtureStats = { frames: 0, withHands: 0 };

async function main() {
  goBtn.style.display = 'none';
  errEl.style.display = 'none';
  loadEl.style.display = 'block';
  const setLoad = (t) => { loadEl.textContent = t; };
  try {
    if (!MODE_DEMO && !FIXTURE && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      throw new Error('NO_CAMERA_API');
    }
    // Camera first: the permission prompt is the immediate feedback that the tap worked.
    if (FIXTURE) { setLoad('starting video'); await startFixture(FIXTURE); }
    else if (!MODE_DEMO) { setLoad('starting camera'); await startCamera(); }
    else video.style.display = 'none';

    if (!MODE_DEMO) {
      setLoad('loading hand tracking');
      const slow = setTimeout(() => setLoad('loading hand tracking - large first download, keep this tab open'), 9000);
      try { await initLandmarker(); } finally { clearTimeout(slow); }
    }
  } catch (e) {
    if (video.srcObject) { video.srcObject.getTracks().forEach(t => t.stop()); video.srcObject = null; }
    loadEl.style.display = 'none';
    goBtn.style.display = '';
    errEl.style.display = 'block';
    errEl.textContent = (e && e.message === 'NO_CAMERA_API')
      ? 'This browser cannot open the camera here. Open this link in Chrome or Safari (not inside another app) and try again.'
      : (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError'))
      ? 'Camera permission was denied. The harp needs your camera to see your hands - allow it and try again. Nothing is recorded or uploaded.'
      : 'Could not start: ' + (e && e.message ? e.message : e);
    return;
  }
  if (!actx) audioInit();
  if (actx.state === 'suspended') { try { await actx.resume(); } catch (e) {} }
  startEl.style.display = 'none';
  if (FIXTURE && params.has('seed')) {   // verification fixture: pre-anchor strings so real hand sweeps can pluck them
    const t = performance.now();
    [[0.12, 0.30, 0.88, 0.26], [0.15, 0.52, 0.85, 0.58], [0.10, 0.74, 0.90, 0.82]].forEach(([ax, ay, bx, by]) => {
      strings.push({ id: ++stringId, ax, ay, bx, by, color: PALETTE[colorIdx++ % PALETTE.length], bornAt: t, pluckT: -1e9, pluckS: 0.5, pluckVel: 0.5 });
    });
  }
  document.body.classList.add('playing');
  running = true;
  requestAnimationFrame(loop);
}

let detectBusy = false, vnow = 0;
function loop(ts) {
  if (!running) return;
  if (FIXED) { vnow += 1000 / 30; ts = vnow; }
  const dtMs = lastTs ? ts - lastTs : 16.7;
  const dt = Math.min(dtMs / 1000, 0.05);
  lastTs = ts;

  let hands = [];
  if (MODE_DEMO) {
    hands = trackHands(demoHands(ts));
  } else if (landmarker && video.readyState >= 2 && video.currentTime !== lastVideoTime && !detectBusy) {
    lastVideoTime = video.currentTime;
    detectBusy = true;
    let res = null;
    try { res = landmarker.detectForVideo(video, ts); } catch (e) { /* transient */ }
    detectBusy = false;
    fixtureStats.frames++;
    if (res && res.landmarks && res.landmarks.length) {
      fixtureStats.withHands += res.landmarks.length;
      hands = trackHands(res.landmarks.map(handFromLandmarks));
    } else {
      hands = trackHands([]);
    }
  }
  if (MODE_DEMO || hands.length) processGestures(hands, ts, dtMs);
  loopTick(ts);
  render(ts, dt, hands);
  requestAnimationFrame(loop);
}

/* ---------------------------------------------------------------- ui wiring */
goBtn.addEventListener('click', main);
const scaleBtn = document.getElementById('btn-scale'), keyBtn = document.getElementById('btn-key'), voiceBtn = document.getElementById('btn-voice'), echoBtn = document.getElementById('btn-echo');
function refreshLabels() {
  scaleBtn.textContent = SCALES[mus.scale].name;
  keyBtn.textContent = 'Key ' + NOTE_NAMES[mus.root];
  voiceBtn.textContent = VOICES[mus.voice];
  echoBtn.classList.toggle('on', mus.echo);
}
scaleBtn.addEventListener('click', () => { mus.scale = (mus.scale + 1) % SCALES.length; refreshLabels(); });
keyBtn.addEventListener('click', () => { mus.root = (mus.root + 7) % 12; refreshLabels(); droneUpdate(); });   // cycles by fifths: C G D A ...
voiceBtn.addEventListener('click', () => { mus.voice = (mus.voice + 1) % VOICES.length; refreshLabels(); if (actx) playPluck(noteForLen(0.4 * diag()).freq, 0.7, 0); });
echoBtn.addEventListener('click', () => { mus.echo = !mus.echo; if (echoSend) echoSend.gain.setTargetAtTime(mus.echo ? 0.3 : 0, actx.currentTime, 0.05); refreshLabels(); });
document.getElementById('btn-drone').addEventListener('click', () => { mus.drone = !mus.drone; droneUpdate(); });
document.getElementById('btn-loop').addEventListener('click', loopToggle);
refreshLabels();
document.getElementById('btn-clear').addEventListener('click', () => { strings.length = 0; });
document.getElementById('btn-help').addEventListener('click', () => helpEl.classList.toggle('on'));
window.addEventListener('keydown', (e) => {
  if (e.key === 'c' || e.key === 'C') strings.length = 0;
  if (e.key === 'h' || e.key === 'H') helpEl.classList.toggle('on');
});

// privacy note + auto start for tests
(function () {
  const note = document.createElement('p');
  note.className = 'sub'; note.style.fontSize = '11px'; note.style.opacity = '.7';
  note.textContent = 'Your camera stays on this device. Nothing is recorded or uploaded.';
  startEl.insertBefore(note, loadEl);
  if (AUTO) main();
})();
