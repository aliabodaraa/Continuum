// The robot that does the mouse enrolment pad's tasks (sdk/guard.js mouseTasks) with real mouse input in headless Chrome
// (Input.dispatchMouseEvent): a click, a double click, a drag. Shared by e2e_headless_sdk_mouse.mjs and
// e2e_headless_sdk_mouse_use.mjs since 2026-11-29 (each had its own copy of it before).
//
// How it moves (2026-11-29). Until then every step was 5 to 13 px, however long the movement and however small the target,
// so the steps of its samples said nothing about what the tasks asked for. Now a movement goes as people's aimed movements
// do: a fast primary movement with a bell-shaped speed (the minimum-jerk profile, Flash & Hogan 1985, J. Neuroscience 5,
// 1688-1703), a little curved and ending a little short and to the side, then a slow correction onto the target (Meyer et
// al. 1988, Psychological Review 95, 340-370). It lasts as Fitts' law has it for the distance A and the target's size W,
// MT = 0.1 s + 0.15 s x log2(A/W + 1) (the Shannon form, MacKenzie 1992, Human-Computer Interaction 7, 91-139), give or take
// 15%. The pointer is read along that path every EVENT_MS (a 125 Hz mouse), so its steps are small where the movement is
// slow (its start, its end, a small target) and large where it is fast (the middle of a long movement). It is a robot:
// its numbers compare two pads, not two people.
// pace(true), for the measurement: each event waits until EVENT_MS after the one before (as long as the system's timers
// allow, about 16 ms on Windows) and the pointer is read at the time it is sent, so the page sees a mouse's timing and the
// steps a movement of that speed gives. Otherwise the events go as fast as Chrome takes them, as before.
export const EVENT_MS = 8;

export function padRobot({ send, ev, waitFor, sleep, SH }) {
  let pos = { x: 640, y: 450 }, seed = 1, paced = false, trail = null;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const now = () => performance.now();
  async function until(ms) { for (let left = ms - now(); left > 0; left = ms - now()) await sleep(Math.max(1, Math.floor(left))); }
  // every event sent, while a measurement records (record / stopRecording): its time, kind and place, signed
  const mouse = (s, type, extra = {}) => {
    const x = Math.round(pos.x), y = Math.round(pos.y);
    if (trail) trail.push({ t: now(), type, x, y, held: !!extra.buttons });
    return send("Input.dispatchMouseEvent", { type, x, y, ...extra }, s);
  };
  // A random walk of steps of 4-29 px in every direction inside the window, one event per step: movement, no task.
  async function move(s, n) {
    for (let i = 0; i < n; i++) {
      const a = rnd() * 2 * Math.PI, d = 4 + Math.floor(rnd() * 26);
      let x = pos.x + d * Math.cos(a), y = pos.y + d * Math.sin(a);
      if (x < 50 || x > 1230) x = pos.x - d * Math.cos(a);   // turn back at the edges, so every step moves
      if (y < 50 || y > 850) y = pos.y - d * Math.sin(a);
      pos = { x, y };
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(pos.x), y: Math.round(pos.y) }, s);
      if (i % 4 === 0) await sleep(4);
    }
    await sleep(900);   // the recorder looks every 400 ms; a save and its answer
  }
  // To (x, y), a target w px across, as described above; `held`: with the button down (a drag).
  async function glide(s, x, y, held, w = 24) {
    const btn = held ? { button: "left", buttons: 1 } : {};
    const sx = pos.x, sy = pos.y, A = Math.hypot(x - sx, y - sy);
    if (A < 1) { pos = { x, y }; return; }
    const T = (0.1 + 0.15 * Math.log2(A / Math.max(6, w) + 1)) * (0.85 + 0.3 * rnd()), T1 = T * 0.8, T2 = T - T1;
    const ux = (x - sx) / A, uy = (y - sy) / A, short = 0.03 + 0.05 * rnd(), side = (rnd() - 0.5) * Math.min(w, 30) * 0.5, bend = (rnd() - 0.5) * 0.12 * A;
    const p1 = { x: x - ux * A * short - uy * side, y: y - uy * A * short + ux * side };   // where the primary movement ends
    const mj = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * u * (10 - 15 * u + 6 * u * u));
    const path = (t) => {
      if (t < T1) { const u = t / T1, f = mj(u), b = bend * Math.sin(Math.PI * u); return { x: sx + (p1.x - sx) * f - uy * b, y: sy + (p1.y - sy) * f + ux * b }; }
      const f = mj((t - T1) / T2); return { x: p1.x + (x - p1.x) * f, y: p1.y + (y - p1.y) * f };
    };
    const t0 = now();
    let t = 0, n = 0, sent = t0, rx = Math.round(sx), ry = Math.round(sy);
    while (t < T) {
      if (paced) { await until(sent + EVENT_MS); t = (now() - t0) / 1000; } else t += EVENT_MS / 1000;
      n++;
      const p = path(Math.min(t, T)), qx = Math.round(p.x), qy = Math.round(p.y);
      if (qx === rx && qy === ry) continue;   // a mouse that has not moved sends nothing
      pos = p; rx = qx; ry = qy;
      await mouse(s, "mouseMoved", btn);
      sent = now();
      if (!paced && n % 4 === 0) await sleep(4);
    }
    pos = { x, y };
    if (Math.round(x) !== rx || Math.round(y) !== ry) await mouse(s, "mouseMoved", btn);
  }
  const press = (s, n = 1) => mouse(s, "mousePressed", { button: "left", buttons: 1, clickCount: n });
  const release = (s, n = 1) => mouse(s, "mouseReleased", { button: "left", buttons: 0, clickCount: n });
  const click = async (s) => { await press(s); await sleep(30); await release(s); };
  const drag = async (s, a, b) => { await glide(s, a.x, a.y, false, a.w); await press(s); await sleep(30); await glide(s, b.x, b.y, true, b.w); await sleep(30); await release(s); };
  // The task on the pad: its kind, its number, where its start (data-tk-a), its end (data-tk-b) and the target to click
  // next (data-tk-next) are on the page, each with its size (w: the smaller side), and the stage itself.
  const TASK = `(() => { const sh = ${SH}; const pad = sh && sh.querySelector('#cpad'); const st = pad && pad.querySelector('.tk-stage'); if (!st) return null;
    const c = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.min(r.width, r.height) }; };
    const all = (q) => [...st.querySelectorAll(q)].map(c), sr = st.getBoundingClientRect();
    return { kind: st.getAttribute('data-kind'), seq: st.getAttribute('data-seq'), a: c(st.querySelector('[data-tk-a]')), b: c(st.querySelector('[data-tk-b]')),
      next: c(st.querySelector('[data-tk-next]')), words: all('.tk-w'), chips: all('.tk-chip'), dot: c(st.querySelector('.pt')),
      stage: { x: sr.left, y: sr.top, w: sr.width, h: sr.height }, say: pad.querySelector('.tk-say').textContent,
      pips: pad.querySelectorAll('.tk-n i.on').length, text: pad.textContent + ' ' + (sh.querySelector('#mdiag') || {}).textContent + ' ' + (sh.querySelector('.msamp') || {}).textContent }; })()`;
  // Does the task on the pad; returns its kind once the pad has moved on to the next one, null otherwise.
  async function doTask(s, before) {
    const k = await ev(s, TASK);
    if (!k || !k.kind) { await sleep(150); return null; }
    if (before) await before(k);
    if (k.kind === "ring" || k.kind === "dots") {   // one target at a time, the one lit now (the pad before 29 Nov: its dot)
      for (let i = 0; i < 12; i++) {
        const t = await ev(s, TASK), g = t && t.seq === k.seq && (t.next || t.dot);
        if (!g) break;
        await glide(s, g.x, g.y, false, g.w); await click(s); await sleep(40);
      }
    }
    else if (k.kind === "chips") { for (const c of k.chips) { await glide(s, c.x, c.y, false, c.w); await click(s); await sleep(30); } }
    else if (k.kind === "word") { await glide(s, k.a.x, k.a.y, false, k.a.w); await press(s, 1); await release(s, 1); await sleep(40); await press(s, 2); await release(s, 2); }
    else if (k.kind === "phrase" || k.kind === "slider" || k.kind === "drop") await drag(s, k.a, k.b);
    else if (k.kind === "seek") { await glide(s, k.b.x, k.b.y, false, k.b.w); await click(s); }
    else if (k.kind === "line") { for (const w of k.words) await glide(s, w.x, w.y, false, w.w * 2); }
    else if (k.kind === "menu") { await glide(s, k.a.x, k.a.y, false, k.a.w); await click(s); await sleep(150); const m = await ev(s, TASK); if (m && m.b) { await glide(s, m.b.x, m.b.y, false, m.b.w); await click(s); } }   // the pad may have closed meanwhile (a saved sample ended the flow)
    const moved = await waitFor(s, `(() => { const k = ${TASK}; return !k || k.seq !== ${JSON.stringify(k.seq)}; })()`, 3000);
    return moved ? k.kind : null;
  }
  return {
    TASK, doTask, move, glide, press, release, click, drag, rnd,
    pace(on) { paced = !!on; },
    record() { trail = []; },
    stopRecording() { const t = trail || []; trail = null; return t; },
  };
}

// What the robot did on the pad, measured (2026-11-29), from its own events while it recorded (`runs`: one per pad opened,
// { trail, stage } with the stage's place on the page) and from the samples the SDK saved (`samples`: the windows of
// |dx|, |dy| the model sees).
//   movements: the straight way between two presses or releases, 24 px or more (as mouseTasks counts them), by direction
//              (eight, 0 = right, then every 45 degrees round as seen: 2 up, 4 left, 6 down) and distance (under 150 px,
//              150-400, 400 or more)
//   area:      where the presses were on the stage, in a 6 x 4 grid: the share of its parts used, how evenly (the entropy
//              of the counts over the 24 parts, 1 = all alike), and how much of the stage's width and height the middle
//              90% of them spans
//   steps:     the saved windows' steps (median, under 2 px, 90th percentile, 25 px or more; the folded directions the
//              model sees: sideways, slanted, up or down) and, from the robot's own events, the steps by direction and
//              how many were slower than 300 px/s (about 2 px a step at the owner's 150 or so events a second)
export function padMeasure(runs, samples) {
  const sector = (dx, dy) => Math.floor(((Math.atan2(-dy, dx) + 2.125 * Math.PI) % (2 * Math.PI)) / (Math.PI / 4)) % 8;
  const pct = (a, p) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p / 100 * b.length))]; };
  const share = (a) => { const t = a.reduce((x, y) => x + y, 0) || 1; return a.map((x) => x / t); };
  const sec = new Array(8).fill(0), bands = [0, 0, 0], dists = [], grid = new Array(24).fill(0), xs = [], ys = [], stepSec = new Array(8).fill(0);
  let slow = 0, timed = 0, events = 0, span = 0;
  for (const { trail, stage } of runs) {
    let last = null, prev = null;
    for (const e of trail) {
      if (e.type === "mousePressed" || e.type === "mouseReleased") {
        if (last) {
          const dx = e.x - last.x, dy = e.y - last.y, d = Math.hypot(dx, dy);
          if (d >= 24) { sec[sector(dx, dy)]++; bands[d < 150 ? 0 : d < 400 ? 1 : 2]++; dists.push(d); }
        }
        last = e;
        if (e.type === "mousePressed" && stage) {
          const fx = (e.x - stage.x) / stage.w, fy = (e.y - stage.y) / stage.h;
          if (fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1) { grid[Math.min(3, Math.floor(fy * 4)) * 6 + Math.min(5, Math.floor(fx * 6))]++; xs.push(fx); ys.push(fy); }
        }
      } else if (e.type === "mouseMoved") {
        events++;
        if (prev) {
          const dx = e.x - prev.x, dy = e.y - prev.y, dt = (e.t - prev.t) / 1000;
          if (dx || dy) { stepSec[sector(dx, dy)]++; if (dt > 0 && dt <= 0.5) { timed++; span += dt; if (Math.hypot(dx, dy) / dt < 300) slow++; } }
        }
        prev = e;
      }
    }
  }
  const used = grid.filter((c) => c > 0).length, tot = grid.reduce((x, y) => x + y, 0) || 1;
  const entropy = -grid.reduce((h, c) => (c ? h + (c / tot) * Math.log(c / tot) : h), 0) / Math.log(24);
  const steps = [], fold = [0, 0, 0];
  for (const smp of samples) for (const w of smp.windows || []) for (const [dx, dy] of w) {
    steps.push(Math.hypot(dx, dy));
    if (dx || dy) { const a = Math.atan2(dy, dx) * 180 / Math.PI; fold[a < 22.5 ? 0 : a < 67.5 ? 1 : 2]++; }
  }
  const st = runs.length && runs[0].stage;
  return {
    stage: st ? { w: Math.round(st.w), h: Math.round(st.h) } : null,
    movements: dists.length, sectors: share(sec), bands: share(bands), medianDistance: pct(dists, 50),
    area: { used: used / 24, evenness: entropy, width: pct(xs, 95) - pct(xs, 5), height: pct(ys, 95) - pct(ys, 5), presses: xs.length },
    steps: { n: steps.length, median: pct(steps, 50), under2: steps.filter((x) => x < 2).length / (steps.length || 1), p90: pct(steps, 90),
      over25: steps.filter((x) => x >= 25).length / (steps.length || 1), folded: share(fold) },
    robot: { stepSectors: share(stepSec), slow: slow / (timed || 1), eventsPerSecond: timed / (span || 1), events },
  };
}
