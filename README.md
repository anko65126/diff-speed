# Diff Speed — a faster makefun-diff

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/anko65126/diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/anko65126/diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A drop-in replacement for makefun-diff 1.0.0 that returns its patch — the
`makefun-diff/1` header, hunks with 3 lines of context, deletions before
insertions, `%` after a line that ends its text without a newline — byte for
byte, and computes it about three times faster on the competition's cases
(two ~1 MB texts of 20–40k lines with a few thousand scattered edits).

`solve.js` exports `run(input)`; `main.ts` is the harness driver: it reads
`/input/cases.json`, answers each case alone, and writes `/output/answers.json`.

## The algorithm

The edit script is the reference's own, found the same way and then rebuilt
from cheaper records:

1. **Lines as integers.** Each text is cut after every `\n` by scanning with
   `indexOf` and slicing (a slice is a view, not a rebuilt string). Lines are
   interned to integer ids in one per-case `Map`, so every later comparison is
   an integer comparison. Nothing is kept between cases.
2. **Trim.** The longest common prefix of lines is kept, then the longest
   common suffix of what remains — exactly the reference's trims, no more:
   with lines that repeat, any deeper trim could keep a different copy of a
   repeated line than the search would.
3. **Furthest-reaching Myers, stored flat.** The greedy search runs as
   specified: on each diagonal the path reaching furthest into the old text,
   the deletion winning a tie, no edge pruning, snakes followed to their end.
   Instead of a linked list of run components per candidate path (millions of
   small objects on these inputs), each layer `d` stores only the furthest
   old position per diagonal in an `Int32Array` — position + 1, so a
   zero-filled array's 0 already means "no path here" and no marking pass is
   needed. The two predecessors of a diagonal are adjacent entries of the
   previous layer, so the sweep reads each entry once.
4. **Backtrack, re-deciding each step.** The winning path is walked backwards
   from the far corner. The predecessor step at each layer is recomputed with
   the forward search's own comparison (furthest into the old text, deletion
   on a tie, the same end-of-text validity rules) from the stored previous
   layer, and the snake behind the point is the difference in old positions.
   The reconstruction is therefore the very path the forward search kept —
   not just any shortest script, which matters whenever repeated lines make
   several scripts equally short and the tie-break picks one.
5. **The patch.** Runs are merged into change stretches (deletions counted
   before insertions, as the format prints them), grouped into hunks (runs at
   most 6 kept lines apart share one, 3 kept lines of context on each side),
   and written from the original line slices.

## Run it

With Node 22, against a directory holding `cases.json`:

```sh
MAKEFUN_INPUT_DIR=<dir with cases.json> MAKEFUN_OUTPUT_DIR=<output dir> node main.ts
# writes <output dir>/answers.json
```

Or call the module directly:

```js
import { run } from './solve.js';
const patch = run({ old: oldText, new: newText });
```

---

Entered in [make.fun's diff speed bounty](https://make.fun/bounty/diff-speed-01-run-20261126) — more bounties like it at [make.fun](https://make.fun/?ref=m2a7shmr&campaign=diff-speed-01-run-20261126).
