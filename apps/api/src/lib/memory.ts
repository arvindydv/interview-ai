import type { AudioSource } from '@parakeet/shared';

// Interview memory for one live session: every question answered so far and what was said around it,
// sent to the model as a real multi-turn conversation (the interviewer's turns as `user`, the
// candidate's answers as `assistant`), so a follow-up ten questions later ("you mentioned Redis
// earlier, why not Memcached?") still has the answer it refers to.
//
// Each past turn is stored exactly as it was sent, so the conversation only ever grows at the end and
// the provider's prompt cache covers everything up to the previous answer: each question pays only
// for the new lines, not for re-reading the whole interview. When the interview gets very long, the
// oldest turns are folded into a short "earlier in this interview" note, in one step so the cache
// breaks once rather than on every question.

export interface HistoryTurn {
  /** What the interviewer asked, with anything said since the previous answer. */
  user: string;
  /** The answer the candidate was given. */
  assistant: string;
}

interface Line {
  source: AudioSource;
  text: string;
}

interface Turn {
  id: string;
  question: string;
  prompt: string;
  answer: string;
}

/** A question about to be answered: the message to send, and the conversation before it. */
export interface PreparedQuestion {
  /** The user message for this question (stored as-is when it is answered). */
  prompt: string;
  history: HistoryTurn[];
  question: string;
  /** The transcript lines folded into `prompt`, removed from the pending ones once answered. */
  lines: Line[];
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Lines heard since the last answer, kept for the next question (a few minutes of talk). */
const MAX_PENDING_LINES = 24;
const MAX_PENDING_CHARS = 8_000;
/** One answer as remembered (code answers can be long; the gist is in the first part). */
const MAX_ANSWER_CHARS = 6_000;
/**
 * Whole turns kept (about 12k tokens). Above this, the oldest are folded into the "earlier" note
 * until the rest fits FOLD_TO: done in one go, so the prompt cache is rebuilt once, not every question.
 */
export const MAX_HISTORY_CHARS = 48_000;
const FOLD_TO_CHARS = 32_000;
/** The "earlier" note has its own budget (about 60 folded questions), so it never crowds out recent turns. */
export const MAX_EARLIER_CHARS = 30_000;
/** What survives of a question and its answer once folded. */
const FOLDED_QUESTION_CHARS = 200;
const FOLDED_ANSWER_CHARS = 300;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/** The user message for a question: the talk since the last answer, then the question itself. */
export function formatPrompt(lines: Line[], question: string) {
  const said = lines.map((l) => `${l.source === 'interviewer' ? 'Interviewer' : 'Me'}: ${l.text}`).join('\n');
  return [said && `<since_last_answer>\n${said}\n</since_last_answer>`, `<question>\n${question}\n</question>`]
    .filter(Boolean)
    .join('\n\n');
}

export class InterviewMemory {
  private turns: Turn[] = [];
  private earlier: string[] = [];
  private pending: Line[] = [];

  /** `onLine`: every finished line, for the session's saved transcript. */
  constructor(private readonly onLine?: (source: AudioSource, text: string) => void) {}

  /** A finished line of speech from either side. */
  add(source: AudioSource, text: string) {
    this.onLine?.(source, text);
    this.pending.push({ source, text });
    while (
      this.pending.length > MAX_PENDING_LINES ||
      (this.pending.length > 1 && this.pending.reduce((n, l) => n + l.text.length, 0) > MAX_PENDING_CHARS)
    ) {
      this.pending.shift();
    }
  }

  /** Builds the request for a question, from the memory as it is now. */
  prepare(question: string): PreparedQuestion {
    const q = normalize(question);
    // The interviewer lines that make up the question are sent once, as the question.
    const lines = this.pending.filter((l) => !(l.source === 'interviewer' && q && q.includes(normalize(l.text))));
    return { prompt: formatPrompt(lines, question), history: this.history(), question, lines: [...this.pending] };
  }

  /** Remembers an answered question. */
  record(id: string, prepared: PreparedQuestion, answer: string) {
    const a = answer.trim();
    if (!a) return;
    const q = normalize(prepared.question);
    const used = new Set(prepared.lines);
    // Also the question's own last line, which may have been heard after the answer started.
    this.pending = this.pending.filter((l) => !used.has(l) && !(l.source === 'interviewer' && q && q.includes(normalize(l.text))));
    this.turns.push({ id, question: prepared.question, prompt: prepared.prompt, answer: clip(a, MAX_ANSWER_CHARS) });
    this.fold();
  }

  /** Forgets an answer (e.g. it answered half a question and was replaced). */
  forget(id: string) {
    this.turns = this.turns.filter((t) => t.id !== id);
  }

  /** Restores the answered questions of a session after a reconnect. Ignored once anything is remembered. */
  restore(turns: { id: string; question: string; answer: string }[]) {
    if (this.turns.length || this.earlier.length) return;
    for (const t of turns) {
      const answer = t.answer.trim();
      if (!t.question.trim() || !answer) continue;
      this.turns.push({ id: t.id, question: t.question, prompt: formatPrompt([], t.question), answer: clip(answer, MAX_ANSWER_CHARS) });
    }
    this.fold();
  }

  get size() {
    return this.turns.length + this.earlier.length;
  }

  /** The conversation so far, oldest first. */
  history(): HistoryTurn[] {
    const turns = this.turns.map((t) => ({ user: t.prompt, assistant: t.answer }));
    if (this.earlier.length) {
      const note =
        '<earlier_in_this_interview>\nQuestions from earlier in this interview, with the gist of what I answered:\n' +
        `${this.earlier.join('\n')}\n</earlier_in_this_interview>`;
      if (turns.length) turns[0] = { ...turns[0], user: `${note}\n\n${turns[0].user}` };
      else return [{ user: note, assistant: 'Noted.' }];
    }
    return turns;
  }

  private chars() {
    return this.turns.reduce((n, t) => n + t.prompt.length + t.answer.length, 0);
  }

  private fold() {
    if (this.chars() <= MAX_HISTORY_CHARS) return;
    // Always keep the last few turns whole: follow-ups usually refer to them.
    while (this.turns.length > 4 && this.chars() > FOLD_TO_CHARS) {
      const t = this.turns.shift()!;
      this.earlier.push(`- Asked: ${clip(t.question.replace(/\s+/g, ' '), FOLDED_QUESTION_CHARS)}\n  I said: ${clip(t.answer.replace(/\s+/g, ' '), FOLDED_ANSWER_CHARS)}`);
    }
    while (this.earlier.length > 1 && this.earlier.reduce((n, l) => n + l.length, 0) > MAX_EARLIER_CHARS) this.earlier.shift();
  }
}
