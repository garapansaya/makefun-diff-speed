// solve.js — a fast drop-in for makefun-diff 1.0.0.
//
// Written from scratch for the make.fun diff-speed bounty. It returns exactly
// makefun-diff's patch for every { old, new } input: the same line splitting
// (cut after every "\n", a "\r" part of its line, a last line with no "\n" a
// line too), the same edit script (common prefix, then common suffix, then
// Myers's greedy search that keeps, on each diagonal, the path reaching
// furthest into the old text and takes the deletion when a deletion and an
// insertion reach the same point, never moves past either text's end, and
// follows every run of equal lines as far as it goes), and the same patch
// layout (header line, hunks with 3 lines of context, deletions before
// insertions in each change run, "%" after a line with no newline).
//
// The speed comes from interning lines to small integers and running Myers
// over typed arrays: the forward pass keeps one snapshot per edit depth of
// the furthest point reached on each diagonal, and the script is recovered
// by walking those snapshots backwards with the same rule the forward pass
// used. No per-step objects, no string comparisons in the search.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Split a text into lines, each keeping its "\n" except a last line without one. */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = [];
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The edit script's runs for A into B, as [{ kind, count }] in order, where
 * kind is KEEP, DEL or INS. A and B are the middle slices: their first lines
 * already differ (or one side is empty), so the search starts cold.
 *
 * Forward pass: for d = 0, 1, 2, ... and each diagonal k = x - y from -d to
 * d in steps of 2, the furthest point a path of d edits reaches on k is one
 * old line past the furthest (d-1)-point on k - 1 (a deletion) or one new
 * line past the furthest (d-1)-point on k + 1 (an insertion), whichever lies
 * further into the old text, the deletion when both reach one point; a move
 * past the end of either text is no candidate. From that point the path
 * follows every run of lines equal in both as far as it goes. The first
 * (d, k) in that order to reach both ends is the script, and every depth's
 * furthest points are kept so the path can be walked back.
 */
function myersRuns(A, B) {
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];

  // snaps[d] is the furthest old-line count reached on each diagonal k at
  // depth d, at index k + d; -1 where no path of d edits reaches that diagonal.
  const snaps = [];

  // Depth 0: the opening snake on diagonal 0.
  let x = 0;
  while (x < N && x < M && A[x] === B[x]) x++;
  const v0 = new Int32Array(1);
  v0[0] = x;
  snaps.push(v0);
  if (x === N && x === M) return [];

  let D = -1;
  let Kend = 0;
  let Vprev = v0;
  outer: for (let d = 1; d <= N + M; d++) {
    const V = new Int32Array(2 * d + 1);
    // Diagonal k runs from -d to d in steps of 2. Its deletion source is
    // Vprev at index k + d - 2 and its insertion source at k + d; both rise
    // by 2 per step, so three running indices replace the per-step arithmetic.
    const vlen = 2 * d - 1; // Vprev's length
    let ti = 0; // target index, k + d
    let di = -2; // deletion source index; below 0 while k is -d
    let ii = 0; // insertion source index; past the end once k is d
    for (let k = -d; k <= d; k += 2, ti += 2, di += 2, ii += 2) {
      // The deletion candidate's old count, or -1 when it is no candidate;
      // likewise the insertion candidate's.
      let delX = -1;
      let insX = -1;
      if (di >= 0) {
        const prev = Vprev[di];
        if (prev >= 0 && prev < N) delX = prev + 1;
      }
      if (ii < vlen) {
        const prev = Vprev[ii];
        if (prev >= 0 && prev - (k + 1) < M) insX = prev;
      }
      if (delX < 0 && insX < 0) {
        V[ti] = -1;
        continue;
      }
      let xx = delX >= 0 && (insX < 0 || delX >= insX) ? delX : insX;
      let y = xx - k;
      while (xx < N && y < M && A[xx] === B[y]) {
        xx++;
        y++;
      }
      V[ti] = xx;
      if (xx === N && y === M) {
        D = d;
        Kend = k;
        snaps.push(V);
        break outer;
      }
    }
    snaps.push(V);
    Vprev = V;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the search backwards from (N, M). At depth d on diagonal k the
  // point the d-th edit reached is found again from the (d-1) snapshots with
  // the forward pass's own rule, and the snake between that point and the
  // furthest point on the diagonal is the run of kept lines the edit was
  // followed by.
  const rev = [];
  x = N;
  let y = M;
  let d = D;
  let k = Kend;
  while (d > 0) {
    const Vp = snaps[d - 1];
    let delX = -1;
    let insX = -1;
    if (k > -d) {
      const prev = Vp[k - 1 + (d - 1)];
      if (prev >= 0 && prev < N) delX = prev + 1;
    }
    if (k < d) {
      const prev = Vp[k + 1 + (d - 1)];
      if (prev >= 0 && prev - (k + 1) < M) insX = prev;
    }
    let afterEdit;
    let isDel;
    if (delX >= 0 && (insX < 0 || delX >= insX)) {
      afterEdit = delX;
      isDel = true;
    } else if (insX >= 0) {
      afterEdit = insX;
      isDel = false;
    } else {
      throw new Error('makefun-diff: the search ended without reaching both ends');
    }
    for (let t = afterEdit; t < x; t++) rev.push(KEEP);
    rev.push(isDel ? DEL : INS);
    const yAfter = afterEdit - k;
    if (isDel) {
      x = afterEdit - 1;
      y = yAfter;
    } else {
      x = afterEdit;
      y = yAfter - 1;
    }
    d--;
    k = x - y;
  }
  // Depth 0: the opening snake from (0, 0).
  for (let t = 0; t < x; t++) rev.push(KEEP);

  // rev holds the steps last-to-first; turn them into runs in order.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const kind = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count++;
    else runs.push({ kind, count: 1 });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function writeLine(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch of the two texts' lines under the given edit-script runs. */
function formatPatch(oldLines, newLines, runs) {
  const n = oldLines.length;
  const m = newLines.length;

  // The change runs: each a stretch of deletions and insertions between two
  // kept stretches, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(writeLine('=', oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(writeLine('-', oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(writeLine('+', newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(writeLine('=', oldLines[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldLines = splitLines(input.old);
  const newLines = splitLines(input.new);
  const n = oldLines.length;
  const m = newLines.length;

  // Intern every distinct line to a small integer, one table for both texts,
  // so equal lines compare as equal integers in the search.
  const table = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const s = oldLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = table.size;
      table.set(s, id);
    }
    a[i] = id;
  }
  for (let j = 0; j < m; j++) {
    const s = newLines[j];
    let id = table.get(s);
    if (id === undefined) {
      id = table.size;
      table.set(s, id);
    }
    b[j] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const r of myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix))) {
    pushRun(r.kind, r.count);
  }
  pushRun(KEEP, suffix);

  return formatPatch(oldLines, newLines, runs);
}
