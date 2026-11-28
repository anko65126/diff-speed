// A faster drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of
// input { old, new }, byte for byte the reference's answer, computed with cheaper machinery.
//
// The rule matched (the reference's header states it in words):
//   - A text is cut into lines after every "\n" (the only separator; a "\r" belongs to its
//     line), and a last line with no "\n" is a line too. Lines are equal only as whole code
//     units, terminator included.
//   - The longest common prefix of lines is kept, then the longest common suffix of the
//     lines left. Between them runs Myers's greedy search: for d = 0, 1, 2, ... and each
//     diagonal k = x - y, the path kept on k is the one reaching furthest into the old
//     text; when a deletion and an insertion reach the same point the deletion's path is
//     kept; no move past either text's end is a candidate and no edge diagonal is pruned;
//     from each candidate the path follows every run of equal lines as far as it goes.
//     The first path to reach both ends is the edit script.
//   - The patch: a header "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then
//     per hunk "@ os ol ns nl" and one line per covered line, prefixed "=", "-" or "+".
//     A change run lists its deletions before its insertions; a hunk shows up to 3 kept
//     lines around its runs and merges runs at most 6 kept lines apart; a line that ends
//     its text without a newline is written with one and followed by a "%" line. Identical
//     texts are the header alone.
//
// How this implementation gets the same script faster:
//   - Lines are interned to small integer ids (one Map per case, shared by both texts), so
//     the search compares integers instead of strings. Ids are per-call state: nothing is
//     cached from one case to the next.
//   - The search stores, per d, only the furthest old position reached on each diagonal,
//     in an Int32Array (the reference keeps a linked list of run components per candidate
//     path, an object churn of millions of allocations on these inputs). The winning path
//     is then reconstructed by walking the stored layers backwards: at each layer the
//     predecessor step is re-decided with the reference's own comparison (furthest into
//     the old text, the deletion on a tie, the same end-of-text validity rules), which is
//     a pure function of the previous layer's stored positions, so the reconstruction is
//     the very path the forward search kept, not merely some shortest script.
//   - Tokenising scans for "\n" with indexOf and slices each line out of the original
//     text (a view, not a rebuilt string), and the patch is assembled from those slices.

/** Run kinds in a reconstructed edit script. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Kept lines of context a hunk shows on each side of a change run. */
const CONTEXT = 3;

/**
 * A text's lines and their interned ids. `parts[i]` is the i-th line, terminator
 * included (the last line has none when the text does not end in "\n"); `ids[i]` is
 * its integer id in `intern`, shared across the case's two texts so ids compare
 * across them.
 */
function tokenize(text, intern) {
  const parts = [];
  const raw = [];
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? len : nl + 1;
    const line = text.slice(pos, end);
    parts.push(line);
    let id = intern.get(line);
    if (id === undefined) {
      id = intern.size;
      intern.set(line, id);
    }
    raw.push(id);
    if (nl === -1) break;
    pos = end;
  }
  return { parts, ids: Int32Array.from(raw) };
}

/**
 * The edit runs of the middle slices a[aOff .. aOff+nA) and b[bOff .. bOff+nB) (line ids),
 * as [kind, count] pairs in order, by the header's search: the furthest-reaching greedy
 * Myers with the deletion tie-break, reconstructed from the stored furthest positions.
 */
function middleRuns(a, aOff, nA, b, bOff, nB) {
  if (nA === 0) return nB === 0 ? [] : [[INSERT, nB]];
  if (nB === 0) return [[DELETE, nA]];

  // layers[d][j] holds one more than the furthest old position (a count of consumed old
  // lines) a path of d edits reaches on diagonal k = 2j - d, after its run of equal
  // lines; 0 means no path reaches that diagonal, so a fresh zero-filled array needs no
  // absent-marking pass of its own.
  const layers = [];
  let first = 0;
  while (first < nA && first < nB && a[aOff + first] === b[bOff + first]) first++;
  layers.push(Int32Array.of(first + 1));
  if (first === nA && first === nB) return first > 0 ? [[KEEP, first]] : [];

  let depth = -1;
  let finalK = 0;
  for (let d = 1; d <= nA + nB; d++) {
    const prev = layers[d - 1];
    const cur = new Int32Array(d + 1);
    layers.push(cur);
    let done = false;
    // The two predecessors of diagonal k = 2j - d are prev[j - 1] (a deletion steps from
    // it) and prev[j] (an insertion steps from it); swept in j order, each prev entry is
    // read once, the insertion's predecessor carried into the next candidate as the
    // deletion's. Raw entries are one more than the position they hold.
    let leftRaw = 0;
    for (let j = 0; j <= d; j++) {
      const rightRaw = j < d ? prev[j] : 0;
      const k = 2 * j - d;
      const canDelete = leftRaw !== 0 && leftRaw <= nA;
      const canInsert = rightRaw !== 0 && rightRaw - k - 2 < nB;
      if (canDelete || canInsert) {
        // The candidate further into the old text wins; on a tie, the deletion's.
        let x = canDelete && (!canInsert || leftRaw + 1 >= rightRaw) ? leftRaw : rightRaw - 1;
        // The run of equal lines: y = x - k throughout, so x is bounded by both texts.
        const xMax = Math.min(nA, nB + k);
        const bShift = bOff - k;
        while (x < xMax && a[aOff + x] === b[bShift + x]) x++;
        cur[j] = x + 1;
        if (x >= nA && x - k >= nB) {
          depth = d;
          finalK = k;
          done = true;
          break;
        }
      }
      leftRaw = rightRaw;
    }
    if (done) break;
  }
  if (depth < 0) throw new Error('diff: the search ended without reaching both ends');

  // Walk the winning path backwards. At each layer the step into the current point is
  // re-decided from the previous layer exactly as the forward search decided it, and
  // the run of equal lines behind the point is the difference in old positions.
  const reversed = [];
  let x = nA;
  let k = finalK;
  for (let d = depth; d >= 1; d--) {
    const prev = layers[d - 1];
    const j = (k + d) >> 1;
    const leftRaw = j > 0 ? prev[j - 1] : 0;
    const rightRaw = j < d ? prev[j] : 0;
    const canDelete = leftRaw !== 0 && leftRaw <= nA;
    const canInsert = rightRaw !== 0 && rightRaw - k - 2 < nB;
    let from;
    let kind;
    if (canDelete && (!canInsert || leftRaw + 1 >= rightRaw)) {
      from = leftRaw;
      kind = DELETE;
    } else {
      from = rightRaw - 1;
      kind = INSERT;
    }
    if (x > from) reversed.push([KEEP, x - from]);
    reversed.push([kind, 1]);
    if (kind === DELETE) {
      x = leftRaw - 1;
      k -= 1;
    } else {
      x = rightRaw - 1;
      k += 1;
    }
  }
  if (x > 0) reversed.push([KEEP, x]); // the run of equal lines the search opened with
  reversed.reverse();
  const runs = [];
  for (let i = 0; i < reversed.length; i++) {
    const kind = reversed[i][0];
    const count = reversed[i][1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** One line as the patch writes it: its mark and the line, "%" after a line with no newline. */
function written(out, mark, line) {
  out.push(line.endsWith('\n') ? mark + line : `${mark}${line}\n%\n`);
}

/** make.fun's patch of input.old into input.new, the reference's answer. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const oldText = tokenize(input.old, intern);
  const newText = tokenize(input.new, intern);
  const a = oldText.parts;
  const b = newText.parts;
  const aIds = oldText.ids;
  const bIds = newText.ids;
  const n = a.length;
  const m = b.length;

  // The common prefix of lines, then the common suffix of the lines left.
  let prefix = 0;
  const prefixMax = Math.min(n, m);
  while (prefix < prefixMax && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  const suffixMax = Math.min(n - prefix, m - prefix);
  while (suffix < suffixMax && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const middle = middleRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix);
  for (let i = 0; i < middle.length; i++) runs.push(middle[i]);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines,
  // at old line o and new line p; adjacent stretches of the script merge into one.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const firstChange = h[0];
    const lastChange = h[h.length - 1];
    const oldStart = Math.max(0, firstChange.o - CONTEXT);
    const newStart = firstChange.p - (firstChange.o - oldStart);
    const after = Math.min(CONTEXT, n - (lastChange.o + lastChange.dels));
    const oldEnd = lastChange.o + lastChange.dels + after;
    const newEnd = lastChange.p + lastChange.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) written(out, '=', a[at]);
      for (let i = 0; i < c.dels; i++) written(out, '-', a[c.o + i]);
      for (let i = 0; i < c.ins; i++) written(out, '+', b[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', a[at]);
  }
  return out.join('');
}
