/* measure.mjs (the demo-video skill) — measures a rendered film's motion, so "no stutter" is a number, not a feeling.

    import { frameDiffs, stutters } from '<skill>/motion/measure.mjs';
    const d = frameDiffs('film.mp4');            // d[i]: mean change from frame i-1 to frame i, 0..255, at 320x180 grey
    const s = stutters(d);                        // frames that froze in the middle of a move

A stutter is a frame that repeats its neighbour while the frames either side of it move: the jank a 25 fps source
resampled to 30 makes every 6th frame, or a capture that missed a frame. A longer stop is one too when the move breaks
off and goes on at speed, or when the film only steps at a low frame rate. A hold (a move that settles, a run of still
frames) is not one. */
import { execFileSync } from 'node:child_process';

const FFMPEG = process.env.FFMPEG || '/usr/bin/ffmpeg';

/** Per-frame change of `mp4`: d[0] = 0, d[i] = mean absolute difference of frame i from frame i-1, in grey levels. */
export function frameDiffs(mp4, { w = 320, h = 180 } = {}) {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', mp4, '-vf', `scale=${w}:${h}:flags=area,format=gray`,
    '-f', 'rawvideo', '-'], { maxBuffer: 1 << 30 });
  const n = Math.floor(raw.length / (w * h)), d = [0];
  // each frame's mean brightness rides along, for flashFrames
  d.means = Array.from({ length: n }, (_, i) => { let s = 0; for (let k = 0; k < w * h; k++) s += raw[i * w * h + k]; return s / (w * h); });
  for (let i = 1; i < n; i++) {
    let s = 0;
    const a = (i - 1) * w * h, b = i * w * h;
    for (let k = 0; k < w * h; k++) s += Math.abs(raw[b + k] - raw[a + k]);
    d.push(s / (w * h));
  }
  return d;
}

/** Indices of single frames that don't belong: one frame much brighter or darker than both neighbours, while those two agree (a black
 *  frame, a stray render). A hard cut is ruled out because the neighbours differ across it; a real flare lasts more than one frame. */
export function flashFrames(d, { min = 8, ratio = .4, agree = .4 } = {}) {
  const m = d.means, out = [];
  for (let i = 1; i + 1 < m.length; i++) {
    const mid = (m[i - 1] + m[i + 1]) / 2, off = Math.abs(m[i] - mid);
    if (off > Math.max(min, ratio * mid) && Math.abs(m[i - 1] - m[i + 1]) < off * agree) out.push(i);
  }
  return out;
}

/** Indices of frozen frames inside motion: still frames (change <= `still`) with real motion (> `moving`) on both sides.
 *  Up to `run` of them are always a stutter. More are a hold, unless they are
 *  - a freeze: up to `freeze` frames, with four moving frames before the stop and four after the first frame out of it, all
 *    within 3x of one speed. A move into a hold slows down first, so it doesn't match;
 *  - a low frame rate: four stops or more in a row, one moving frame apart, of one length (give or take a frame, up to
 *    `gap`) and with steps of about one size. Typing is uneven, so it doesn't match.
 *  Encoder noise sits under 0.05 grey levels a frame, so a repeated frame reads as about 0. */
export function stutters(d, { still = 0.05, moving = 0.25, run = 2, freeze = 15, gap = 10 } = {}) {
  const stops = [], out = [], within = (a, k) => Math.max(...a) <= k * Math.min(...a);
  for (let i = 1; i < d.length - 1; i++) {
    if (d[i] > still || d[i - 1] <= moving) continue;
    let j = i;
    while (j < d.length && d[j] <= still) j++;
    if (j < d.length && d[j] > moving) stops.push({ i, j, n: j - i });
    i = j;
  }
  let first = 0;   // the stop the present row of even ones began at
  stops.forEach((s, k) => {
    const sides = [...d.slice(Math.max(0, s.i - 4), s.i), ...d.slice(s.j + 1, s.j + 5)], p = stops[k - 1];
    s.bad = s.n <= run || (s.n <= freeze && sides.length === 8 && Math.min(...sides) > moving && within(sides, 3));
    if (!p || s.i !== p.j + 1 || s.n > gap || p.n > gap || Math.abs(s.n - p.n) > 1 || !within([d[p.j], d[s.j]], 1.5)) first = k;
    if (k - first >= 3) for (let m = first; m <= k; m++) stops[m].bad = true;
  });
  for (const s of stops) if (s.bad) for (let k = s.i; k < s.j; k++) out.push(k);
  return out;
}

/** How much of a film stutters() can judge, as shares of its frames: `moved` (> `moving`), `faint` (it moved, but too
 *  little: a small thing in a big frame, where a stutter does not show) and `held` (<= `still`). */
export function judged(d, { still = 0.05, moving = 0.25 } = {}) {
  const n = Math.max(1, d.length - 1), of = (f) => d.slice(1).filter(f).length / n;
  return { moved: of((v) => v > moving), faint: of((v) => v > still && v <= moving), held: of((v) => v <= still) };
}

/** Uneven motion, which stutters() cannot see, as [{ i, kind }] in frame order. `jump`: inside a move (the median change of
 *  d[i-3..i+3] past `moving`), a frame whose change is over `ratio` times that median and `floor` grey levels past it:
 *  a skipped frame, a 5 Hz hitch, a 24-to-30 pulldown's double step. `fast`: `run` frames running or more that each
 *  change over `fast` grey levels, a move or a push-in too quick to read. `pop`: two hard cuts (a frame over `hard` and
 *  four times both its neighbours) within `pop` frames of each other, an old view leaking into a new shot. A lone hard
 *  cut is none of these, and nothing inside an `allow` window [a, b] (frame indices: a crossfade, say) is flagged. */
export function jerks(d, { moving = 0.25, ratio = 2, floor = 0.5, fast = 10, run = 2, hard = 6, pop = 3, allow = [] } = {}) {
  const out = [], free = (i) => !allow.some(([a, b]) => i >= a && i <= b);
  const cut = (i) => d[i] >= hard && d[i] > 4 * Math.max(d[i - 1] ?? 0, d[i + 1] ?? 0);
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  let lastCut = -Infinity;
  for (let i = 1; i < d.length; i++) {
    if (!free(i)) continue;
    if (cut(i)) {
      if (i - lastCut <= pop) out.push({ i, kind: 'pop' });
      lastCut = i;
      continue;
    }
    const w = [];
    for (let k = Math.max(1, i - 3); k <= Math.min(d.length - 1, i + 3); k++) if (k !== i) w.push(d[k]);
    const m = med(w);
    if (m > moving && d[i] > ratio * m && d[i] - m > floor) out.push({ i, kind: 'jump' });
    else if (d[i] > fast) {
      let a = i, b = i;
      while (a > 1 && d[a - 1] > fast && !cut(a - 1)) a--;
      while (b < d.length - 1 && d[b + 1] > fast && !cut(b + 1)) b++;
      if (b - a + 1 >= run) out.push({ i, kind: 'fast' });
    }
  }
  return out;
}

/** jerks() as runs a person can find: "3.50-4.20 s fast", one per kind and stretch, at `fps`. */
export function jerkSpans(js, fps = 30) {
  const spans = [];
  for (const j of js) {
    const s = spans[spans.length - 1];
    if (s && s.kind === j.kind && j.i - s.b <= 3) s.b = j.i;
    else spans.push({ kind: j.kind, a: j.i, b: j.i });
  }
  return spans.map((s) => `${(s.a / fps).toFixed(2)}${s.b > s.a ? '-' + (s.b / fps).toFixed(2) : ''} s ${s.kind}`);
}
