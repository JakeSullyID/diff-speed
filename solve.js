// Gobble Diff v1 — a faster drop-in for makefun-diff 1.0.0.
//
// My own implementation of the rule in RULES.txt (the vendor header states it
// too): the same Myers greedy search with the same tie-break — a deletion wins
// when a deletion and an insertion reach the same point — the same
// prefix/suffix trimming, and the same patch format. Only the machinery is
// faster:
//   - every line is hashed to a small integer once, so each comparison in the
//     search is an int === int instead of a string compare;
//   - the search keeps its furthest-x values in flat Int32Array rows, one per
//     edit distance, instead of one heap object per cell plus a linked list
//     of path components; the path is rebuilt by walking those rows back
//     down with the same decision rule the forward pass used;
//   - the patch is built straight from the split parts, so no line string is
//     ever re-allocated; a line that lacks its newline is written with one
//     and followed by a '%' line, as the rule says.
// No dependency, no network, no file read outside the repo, no secret.

/** First word of every patch header this module writes. */
export const FORMAT = 'makefun-diff/1';

/** Context lines shown on either side of a change inside a hunk. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** How many lines a text has: cut after every '\n'; a last line with no '\n' is a line too. */
function lineCount(text) {
  const parts = text.split("\n");
  return parts.length - 1 + (parts[parts.length - 1] !== '' ? 1 : 0);
}

/**
 * A text's lines as small integers, shared across both texts of one case so
 * equal lines get equal ids. A line is its part plus whether it had a '\n':
 * the same part with and without one are different lines, so the map holds
 * both ids per part. Returns { parts, count, ids, noNl } where noNl says the
 * last line (if any) ends the text with no newline.
 */
function tokenize(text, st) {
  const parts = text.split("\n");
  const end = parts.length - 1;
  const count = end + (parts[end] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  const map = st.map;
  for (let i = 0; i < count; i++) {
    const part = parts[i];
    let e = map.get(part);
    if (e === undefined) {
      e = [-1, -1];
      map.set(part, e);
    }
    if (i < end) {
      if (e[0] < 0) e[0] = st.next++;
      ids[i] = e[0];
    } else {
      if (e[1] < 0) e[1] = st.next++;
      ids[i] = e[1];
    }
  }
  return { parts, count, ids, noNl: parts[end] !== '' };
}

/**
 * The edit runs of a[0..N) into b[0..M) (Int32Array views), as [kind, count]
 * with kind 0 keep / 1 delete / 2 insert, in forward order, adjacent runs of
 * one kind merged. The header's rule, exactly:
 * for d = 0, 1, 2, ... and each diagonal k = x - y from -d to d in steps of 2,
 * the furthest x a path of d edits reaches on k is one old line past the
 * (d-1)-point on k-1 (a deletion) or the (d-1)-point on k+1 (an insertion),
 * whichever lies further into the old text, and the deletion when both reach
 * the same point; a move past the end of either text is no candidate, and no
 * edge diagonal is pruned; from that point the path follows every run of
 * equal lines as far as it goes; the first path to reach both ends is the
 * script. The forward pass keeps every row of furthest-x values so the path
 * can be walked back down with the same rule.
 */
function middleRuns(a, b, N, M) {
  if (N === 0) return M === 0 ? [] : [[INSERT, M]];
  if (M === 0) return [[DELETE, N]];

  const rows = [];
  // d = 0: the snake from (0, 0) on diagonal 0.
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[x] === b[y]) {
    x++;
    y++;
  }
  const r0 = new Int32Array(1);
  r0[0] = x;
  rows.push(r0);
  if (x === N && y === M) return [];

  let D = -1;
  for (let d = 1; d <= N + M; d++) {
    const row = new Int32Array(2 * d + 1);
    row.fill(-1);
    const prev = rows[d - 1];
    const plen = prev.length;
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      // (d-1)-point on k-1 lives at index k+d-2, on k+1 at index k+d.
      const delX = idx - 2 >= 0 ? prev[idx - 2] : -1;
      const insX = idx < plen ? prev[idx] : -1;
      // A deletion is a candidate while it stays inside the old text; an
      // insertion while the new line it takes stays inside the new text.
      const canDel = delX >= 0 && delX < N;
      const canIns = insX >= 0 && insX - k - 1 < M;
      if (!canDel && !canIns) continue;
      // Furthest into the old text; the deletion wins a tie.
      let nx = canDel && (!canIns || delX >= insX - 1) ? delX + 1 : insX;
      let ny = nx - k;
      while (nx < N && ny < M && a[nx] === b[ny]) {
        nx++;
        ny++;
      }
      row[idx] = nx;
      if (nx === N && ny === M) {
        D = d;
        break;
      }
    }
    rows.push(row);
    if (D >= 0) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the rows back down: at each step the previous diagonal is the one
  // the forward pass chose, by the same comparison on the same values.
  const ops = [];
  let cx = N;
  let cy = M;
  for (let d = D; d >= 1; d--) {
    const k = cx - cy;
    const prev = rows[d - 1];
    const idx = k + d;
    const delX = idx - 2 >= 0 ? prev[idx - 2] : -1;
    const insX = idx < prev.length ? prev[idx] : -1;
    const canDel = delX >= 0 && delX < N;
    const canIns = insX >= 0 && insX - k - 1 < M;
    let prevK;
    let xEdit;
    if (canDel && (!canIns || delX >= insX - 1)) {
      prevK = k - 1;
      xEdit = delX + 1;
    } else {
      prevK = k + 1;
      xEdit = insX;
    }
    const snake = cx - xEdit;
    if (snake > 0) ops.push([KEEP, snake]);
    ops.push(prevK === k - 1 ? [DELETE, 1] : [INSERT, 1]);
    cx = prevK === k - 1 ? delX : insX;
    cy = cx - prevK;
  }
  if (cx > 0) ops.push([KEEP, cx]);

  // Reverse and merge adjacent runs of one kind.
  ops.reverse();
  const merged = [];
  for (const op of ops) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last[0] === op[0]) last[1] += op[1];
    else merged.push([op[0], op[1]]);
  }
  return merged;
}

/**
 * One rendered patch line: the marker, the line's text, and its newline.
 * When the line is the last line of its text and that text ended without a
 * newline, the line is still written with one, and a '%' line follows it so
 * the patch records where the text stopped.
 */
function patchLine(marker, text, bare) {
  return bare ? marker + text + '\n%\n' : marker + text + '\n';
}

/** The patch of input.old into input.new, in makefun-diff/1 form. */
export function run(input) {
  if (typeof input !== 'object' || input === null || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('run needs an input shaped { old, new } with two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = lineCount(oldText);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const st = { map: new Map(), next: 0 };
  const a = tokenize(oldText, st);
  const b = tokenize(newText, st);
  const n = a.count;
  const m = b.count;
  const ai = a.ids;
  const bi = b.ids;

  // Trim the shared head, then the shared tail of what remains.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;
  const mid = middleRuns(ai.subarray(prefix, n - suffix), bi.subarray(prefix, m - suffix), n - suffix - prefix, m - suffix - prefix);
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // Collect the edit spans: each maximal stretch of deletions and
  // insertions, located by its span in both texts. Kept lines only advance
  // the two cursors; a span keeps growing while the next edit run starts
  // exactly where the span ends in both texts.
  const spans = [];
  let oldPos = 0;
  let newPos = 0;
  let removed = 0;
  let added = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      oldPos += count;
      newPos += count;
      continue;
    }
    let span = spans[spans.length - 1];
    if (span === undefined || span.oldEnd !== oldPos || span.newEnd !== newPos) {
      span = { oldStart: oldPos, oldEnd: oldPos, newStart: newPos, newEnd: newPos };
      spans.push(span);
    }
    if (kind === DELETE) {
      span.oldEnd += count;
      oldPos += count;
      removed += count;
    } else {
      span.newEnd += count;
      newPos += count;
      added += count;
    }
  }

  // Group spans into display blocks: spans separated by at most twice the
  // context (6) kept lines belong to one block; anything further apart gets
  // its own block with its own context around it.
  const blocks = [];
  for (const span of spans) {
    const block = blocks[blocks.length - 1];
    const prev = block !== undefined ? block[block.length - 1] : undefined;
    if (prev !== undefined && span.oldStart - prev.oldEnd <= 2 * CONTEXT) block.push(span);
    else blocks.push([span]);
  }

  const chunks = [`${FORMAT} old=${n} new=${m} hunks=${blocks.length} deleted=${removed} inserted=${added}\n`];
  for (const block of blocks) {
    const head = block[0];
    const tail = block[block.length - 1];
    const loOld = Math.max(0, head.oldStart - CONTEXT);
    const loNew = head.newStart - (head.oldStart - loOld);
    const trail = Math.min(CONTEXT, n - tail.oldEnd);
    const hiOld = tail.oldEnd + trail;
    const hiNew = tail.newEnd + trail;
    chunks.push(`@ ${loOld + 1} ${hiOld - loOld} ${loNew + 1} ${hiNew - loNew}\n`);
    let o = loOld;
    let p = loNew;
    for (const span of block) {
      while (o < span.oldStart) {
        chunks.push(patchLine('=', a.parts[o], o === n - 1 && a.noNl));
        o++;
        p++;
      }
      for (let i = span.oldStart; i < span.oldEnd; i++) {
        chunks.push(patchLine('-', a.parts[i], i === n - 1 && a.noNl));
      }
      for (let j = span.newStart; j < span.newEnd; j++) {
        chunks.push(patchLine('+', b.parts[j], j === m - 1 && b.noNl));
      }
      o = span.oldEnd;
      p = span.newEnd;
    }
    while (o < hiOld) {
      chunks.push(patchLine('=', a.parts[o], o === n - 1 && a.noNl));
      o++;
      p++;
    }
  }
  return chunks.join('');
}
