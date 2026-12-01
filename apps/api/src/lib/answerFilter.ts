/**
 * Drops a leading line where the model talks about the question instead of answering it ("The
 * question is in English, so I answer in English.", "This is a step-by-step question, so I'll…").
 * The candidate reads the answer aloud, so such a line must never reach the overlay. Claude Haiku
 * writes one on a good share of order/execution questions even when told not to.
 *
 * Text passes straight through unless the answer starts like such a line; only then is the first
 * line held back until it ends, so ordinary answers show their first word with no delay.
 */

/** Openings that might be talk about the question. Held back until the line ends. */
const SUSPECT_START = /^(?:(?:sure|okay|ok|right|alright)[.,!]?\s+)?(the question|this question|this is an? |this is the |it'?s (a|an|the) |it asks|the candidate|the user|i'?ll (answer|use|go|walk|explain)|i (answer|use)|english question|hinglish question)/i;
/** Enough characters to tell whether the answer starts like that. */
const DECIDE_AT = 24;
/** A held line longer than this is an answer, not a remark about the question. */
const MAX_HOLD = 250;

/** Whether a whole first line is talk about the question rather than part of the answer. */
export function isMetaLine(line: string) {
  const l = line.trim();
  // A long line is the answer itself, even if it opens by naming the question.
  if (l.length > 250 || !SUSPECT_START.test(l)) return false;
  const aboutQuestion = /\b(question|format|in english|in hinglish)\b/i.test(l);
  const plan = /\b(so|therefore),?\s+(i|i'?ll|i'?d|i'?m going to|the answer|it gets|it needs|numbered)\b|\bformat\b|\bin (english|hinglish)\b/i.test(l);
  return aboutQuestion && plan;
}

export function metaFilter<T>(emit: (text: string, tag: T) => void) {
  let mode: 'deciding' | 'holding' | 'pass' = 'deciding';
  let buf = '';
  let tag: T;

  const flush = () => {
    mode = 'pass';
    if (buf) emit(buf, tag);
    buf = '';
  };

  const step = () => {
    for (;;) {
      if (mode === 'pass') return flush();
      const start = buf.trimStart();
      if (mode === 'deciding') {
        if (start.length < DECIDE_AT && !start.includes('\n')) return;
        if (!SUSPECT_START.test(start)) return flush();
        mode = 'holding';
      }
      const nl = start.indexOf('\n');
      if (nl < 0) {
        if (start.length > MAX_HOLD) flush();
        return;
      }
      if (!isMetaLine(start.slice(0, nl))) return flush();
      // Drop it (and the blank lines after it), then look at what follows the same way.
      buf = start.slice(nl + 1).replace(/^\s*\n/, '');
      mode = 'deciding';
    }
  };

  return {
    push(text: string, t: T) {
      tag = t;
      if (mode === 'pass') return emit(text, t);
      buf += text;
      step();
    },
    /** The answer ended: a held line that never ended is kept unless it is plainly a remark. */
    end() {
      if (mode === 'pass' || !buf.trim()) return;
      if (isMetaLine(buf)) buf = '';
      flush();
    },
  };
}
