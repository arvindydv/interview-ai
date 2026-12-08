import { AUDIO_SOURCE_BYTE, type AudioSource, type ListenState, type ServerMessage } from '@parakeet/shared';
import { FluxStream, sttConfigured, type TurnInfo } from './stt.js';

// Live listening for one session: a Flux stream per audio source, the transcript sent to the
// client, and auto-answer. When the interviewer finishes a question, it is answered without a key
// press, speculatively from Flux's EagerEndOfTurn so the answer is already streaming by the time
// the turn is confirmed.
//
// Answering only once the question is complete: a turn that ends mid-sentence ("…the design of
// the") waits a moment for the interviewer to carry on; when they do, the two halves are answered
// as one question, and an answer already shown for the first half is replaced rather than kept.

const SOURCES: AudioSource[] = ['interviewer', 'you'];
const SOURCE_BY_BYTE = new Map(Object.entries(AUDIO_SOURCE_BYTE).map(([source, byte]) => [byte, source as AudioSource]));

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Words that open a question or a request ("tell me…", "walk me through…").
const CUES = new Set(
  (
    'what whats what\'s why how when where who whom whose which can could would will should shall do does did ' +
    'is are was were have has had tell describe explain walk give share talk discuss design write implement ' +
    'solve compare define imagine suppose say list name calculate estimate show convince sell pitch plan ' +
    'outline elaborate clarify expand ask any anything take help introduce please kindly'
  ).split(' '),
);
// Lead-ins skipped before looking for a cue ("okay so now tell me…", "let's talk about…"). "Let's"
// is a lead-in rather than a cue so that "let's move on" isn't taken for a question.
const LEAD_INS = new Set(
  "so okay ok and now alright all right well um uh great next then just maybe also but let me let's lets".split(' '),
);
// Requests that don't open with a cue word: "I'd like to know…", "I'm curious how…", "in your
// opinion, …", "the next question is…".
const REQUEST_PHRASES =
  /\b(?:i'?d|i would)\s+(?:like|love)\b|\bi (?:want|wanted) to (?:know|hear|understand|see|learn)\b|\b(?:i'm|i am) (?:curious|interested)\b|\bin your (?:opinion|view|experience)\b|\b(?:next|first|last|final|another|my) question\b/;

// Hinglish / Hindi questions, in Roman script ("event loop kya hai", "ye kaise kaam karta hai",
// "apne project ke baare mein batao") and in Devanagari (what speech-to-text writes for Hindi words).
// Hindi puts the question word anywhere in the sentence, so these are matched anywhere.
const HINDI_QUESTION =
  /\b(?:kya|kyaa|kyu|kyun|kyon|kyoon|kaise|kaisa|kaisi|kaun|kaunsa|kaunsi|kab|kahan|kahaan|kitna|kitne|kitni|kidhar|batao|bataiye|bataye|batayein|bataoge|bataenge|samjhao|samjhaiye|samjhaye|samjha|explain\s+karo|explain\s+kariye|explain\s+kijiye|bolo|boliye|suniye\s+ki)\b|\b(?:kar|ho|de|bata|samjha|dikha)\s+(?:sakte|sakti|sakoge|paoge|payenge)\b|क्या|क्यों|क्यूं|कैसे|कैसा|कौन|कब|कहाँ|कहां|कितना|कितने|बताओ|बताइए|बताइये|बताएं|बताएँ|समझाओ|समझाइए|सकते|सकती/i;

/**
 * Whether an interviewer turn is worth answering: a question or a request, not "thanks, that's great".
 * Missed ones are one key press away (Answer), so this errs towards fewer, better triggers.
 */
export function isQuestion(text: string) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  if (/[?？]/.test(text)) return true;
  if (HINDI_QUESTION.test(text)) return true;
  if (REQUEST_PHRASES.test(text.toLowerCase().replace(/[’‘]/g, "'"))) return true;
  return text.split(/[.!;:,]+/).some((clause) => {
    const w = clause.toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < w.length - 1 && LEAD_INS.has(w[i])) i++;
    return i < w.length && CUES.has(w[i]);
  });
}

// Words a sentence doesn't end on: when a turn ends on one of these, the interviewer has almost
// certainly paused mid-sentence ("Can you walk me through the design of the" … "payment service?").
// Only words that really never end a question: prepositions do ("what did you work on?", "who did
// you report to?"), so they aren't here.
const TRAILING = new Set(
  (
    'and or but because nor the a an of than your my our their its whose um uh er erm ' +
    // Hinglish connectives ("…aur", "…ki", "…lekin")
    'aur ya ki ke ka ko jo agar jab lekin magar'
  ).split(' '),
);

// Lead-ins that still need their object: "Tell me about…", "What's the difference between…",
// "Do you have any experience with…". Unlike a lone preposition ("what did you work on?"), these
// can't end a question.
const OPEN_LEAD_IN =
  /\b(?:(?:tell|talk|ask|walk|take)(?: me| us)? (?:about|through)|(?:talk|speak|think|know|heard|learn|say|thoughts|opinion|views?) (?:about|on)|difference between|compare|experience (?:with|in|of)|familiar with|such as|for example|for instance|let'?s say|suppose|imagine|what if|in terms of|regarding|related to)$/;

/**
 * Whether a finished turn sounds cut off mid-sentence: it ends on a connective or an article, or
 * trails off with a comma or dots. A question mark always counts as finished.
 */
export function looksUnfinished(text: string) {
  const t = text.trim();
  if (!t || /[?？]$/.test(t)) return false;
  if (/(,|-|–|—|\.\.\.|…)$/.test(t)) return true;
  const last = t.toLowerCase().replace(/[’‘]/g, "'").replace(/[.!;:]+$/, '').split(/\s+/).pop() ?? '';
  if (TRAILING.has(last.replace(/[^\p{L}']/gu, ''))) return true;
  const tail = t.toLowerCase().replace(/[’‘]/g, "'").replace(/[.!;:]+$/, '').replace(/\s+/g, ' ');
  return OPEN_LEAD_IN.test(tail);
}

// The start of a scenario, said before the actual question ("Imagine you run an online store with a
// million users."). A question in the same line ("…, what would you do?") makes it a full question.
const SETUP = /^(?:(?:so|okay|ok|now|alright|right|and|well|um|uh)[,\s]+)*(?:imagine|suppose|assume|consider|picture this|hypothetically|let'?s say|let'?s assume|let'?s imagine|let us say|say you|say your)\b/i;
const ASKS = /[?？]|\b(?:what|how|why|which|when|where|who|would you|will you|can you|could you|should you|do you|tell me|explain|walk me|design|describe)\b/i;

/**
 * Whether a line is clearly only the first part of a question: a lead-in still missing its object
 * ("Tell me about…") or a scenario's setup with nothing asked yet. These wait longer than a plain
 * mid-sentence pause (HOLD_MS), because the interviewer is almost certainly going on.
 */
export function needsMore(text: string) {
  const t = text.trim();
  if (!t || /[?？]$/.test(t)) return false;
  const tail = t.toLowerCase().replace(/[’‘]/g, "'").replace(/[.!;:]+$/, '').replace(/\s+/g, ' ');
  if (OPEN_LEAD_IN.test(tail)) return true;
  return SETUP.test(t.replace(/[’‘]/g, "'")) && !ASKS.test(t.replace(SETUP, ''));
}

// Short replies that close a topic rather than continue a question ("Okay.", "Great, thanks.").
const ACKNOWLEDGEMENT = /^(?:ok(?:ay)?|alright|all right|right|great|good|nice|cool|perfect|sure|fine|thanks|thank you|got it|i see|makes sense|hmm+|mm+|achha|accha|theek hai|thik hai|sahi hai)\b[\s\p{P}]*(?:\w+[\s\p{P}]*){0,2}$/iu;

/** Whether a line is just an acknowledgement, which never continues the previous question. */
export function isAcknowledgement(text: string) {
  return ACKNOWLEDGEMENT.test(text.trim());
}

/**
 * Interviewer lines heard since the candidate last spoke, so a question asked in parts ("So you have
 * an e-commerce app with a million users." … "Now the payment service goes down." … "What would you
 * do?") is answered as one scenario, and a follow-up added straight after a question ("…and how
 * would you test it?") is answered together with it.
 */
export class QuestionBuffer {
  private lines: { text: string; at: number }[] = [];

  /** A pause longer than this between interviewer lines starts a new question. */
  static readonly GAP_MS = 20_000;
  static readonly MAX_LINES = 5;
  static readonly MAX_CHARS = 2000;

  /** The question to answer: the recent setup lines plus this one (without recording it). */
  compose(text: string, now = Date.now()) {
    const recent = this.recent(now);
    let parts = [...recent.map((l) => l.text), text];
    while (parts.length > 1 && parts.join(' ').length > QuestionBuffer.MAX_CHARS) parts = parts.slice(1);
    return parts.join(' ');
  }

  /** Records a finished interviewer line. */
  push(text: string, now = Date.now()) {
    this.lines = [...this.recent(now), { text, at: now }].slice(-QuestionBuffer.MAX_LINES);
  }

  /** When the last interviewer line (still part of the current question) finished, if any. */
  lastAt(now = Date.now()) {
    return this.recent(now).at(-1)?.at ?? null;
  }

  /** The candidate spoke: whatever the interviewer says next is a new question. */
  reset() {
    this.lines = [];
  }

  private recent(now: number) {
    const last = this.lines[this.lines.length - 1];
    return last && now - last.at <= QuestionBuffer.GAP_MS ? this.lines : [];
  }
}

export interface AnswerHandle {
  /** The turn this answer is shown as. */
  readonly turnId: string;
  /** Shows a held (speculative) answer, including everything streamed so far. */
  release(opts?: { replaces?: string }): void;
  cancel(): void;
}

interface ListenerDeps {
  send: (m: ServerMessage) => void;
  /** Where finished lines of speech go (the interview memory). */
  memory: { add(source: AudioSource, text: string): void };
  /** Starts answering a heard question. With `hold`, output is buffered until release(). */
  answer: (text: string, opts: { hold: boolean }) => AnswerHandle;
  /** Terms to boost in recognition (company, role). */
  keyterms: () => Promise<string[]>;
  /** The interviewer started speaking: a question may be coming, so get the answer path ready. */
  onInterviewerSpeech?: () => void;
  log: { debug: (o: object, m: string) => void; info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

/**
 * A turn that ends mid-sentence waits this long for the interviewer to carry on before it is answered
 * (the speech recogniser has already waited for its own end-of-turn silence by then).
 */
export const SETTLE_MS = 1_200;
/**
 * A line that is clearly only the start of a question (see needsMore), or a statement added to a
 * question already answered, waits this long for the interviewer to go on before it is shown.
 */
export const HOLD_MS = 3_000;
/**
 * The interviewer starting to speak again within this long of finishing a line is still the same
 * question (measured to when they start again: the rest of a long question can take a while to say).
 */
export const CONTINUATION_MS = 4_000;
/** An answer this recent is replaced, not kept, when the interviewer turns out to be still asking. */
export const SUPERSEDE_MS = 20_000;

/**
 * Whether the final transcript asks the same thing as the one an answer was started for, so that
 * answer can be shown instead of restarted. Only punctuation and case may differ: one word heard
 * differently can change the question ("a process and a threat" vs "…a thread").
 */
export function sameQuestion(a: string, b: string) {
  return normalize(a) === normalize(b);
}

export class Listener {
  private streams = new Map<AudioSource, FluxStream>();
  private states: Record<AudioSource, ListenState> = { interviewer: 'off', you: 'off' };
  private error: string | undefined;
  private autoAnswer = true;
  private speculative: { id: string; text: string; handle: AnswerHandle; at: number } | null = null;
  /** A turn that sounded unfinished, waiting SETTLE_MS for more before it is answered. */
  private settling: { timer: NodeJS.Timeout; handle: AnswerHandle | null } | null = null;
  /** The last answer started on its own, which a continuation of the same question replaces. */
  private lastAuto: { turnId: string; at: number; handle: AnswerHandle } | null = null;
  /** When the interviewer's current turn started (null between turns). */
  private turnStartedAt: number | null = null;
  /** Whether the interviewer's last finished line was cut off mid-sentence (the next line completes it). */
  private lastLineUnfinished = false;
  private question = new QuestionBuffer();
  private queue = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: ListenerDeps) {}

  /** Applies a `listen` message. Serialised, so quick toggles can't open duplicate streams. */
  configure(sources: AudioSource[], autoAnswer: boolean) {
    this.queue = this.queue.then(() => this.apply(sources, autoAnswer)).catch((err) => {
      this.deps.log.warn({ err }, 'listen configure failed');
    });
  }

  private async apply(sources: AudioSource[], autoAnswer: boolean) {
    if (this.closed) return;
    this.autoAnswer = autoAnswer;
    if (!autoAnswer) {
      this.dropSpeculative();
      this.dropSettling();
    }
    const wanted = new Set(SOURCES.filter((s) => sources.includes(s)));
    for (const [source, stream] of this.streams) {
      if (wanted.has(source)) continue;
      stream.close();
      this.streams.delete(source);
      this.states[source] = 'off';
    }
    const missing = [...wanted].filter((s) => !this.streams.has(s));
    if (missing.length && !sttConfigured()) {
      this.error = 'Live transcription isn’t set up on the server (DEEPGRAM_API_KEY).';
      for (const s of missing) this.states[s] = 'down';
      return this.status();
    }
    const keyterms = missing.length ? await this.deps.keyterms().catch(() => []) : [];
    if (this.closed) return;
    for (const source of missing) {
      const stream: FluxStream = new FluxStream({
        keyterms,
        log: this.deps.log,
        onTurn: (turn, epoch) => this.onTurn(source, turn, epoch),
        onState: (state, error) => {
          if (this.streams.get(source) !== stream) return;
          this.states[source] = state;
          this.error = state === 'up' ? undefined : (error ?? this.error);
          this.status();
        },
      });
      this.streams.set(source, stream);
      stream.start();
    }
    this.status();
  }

  /** A binary frame from the client: source byte + PCM. */
  audio(frame: Buffer) {
    const source = SOURCE_BY_BYTE.get(frame[0]);
    if (source) this.streams.get(source)?.send(frame.subarray(1));
  }

  /** Visible for tests: one turn event from the speech recogniser. */
  onTurn(source: AudioSource, turn: TurnInfo, epoch: number) {
    const id = `${source}-${epoch}-${turn.turn_index}`;
    const text = turn.transcript.trim();
    const interviewer = source === 'interviewer';
    switch (turn.event) {
      case 'StartOfTurn':
        if (interviewer) {
          // They're still talking: an answer waiting on a pause is for half a question.
          if (this.settling) this.deps.log.debug({ id }, 'interviewer carried on: not answering the first half');
          this.dropSettling();
          this.turnStartedAt ??= Date.now();
          this.deps.onInterviewerSpeech?.();
        }
        break;
      case 'EndOfTurn':
        if (text) this.deps.send({ type: 'transcript', id, source, text, final: true });
        if (interviewer) {
          this.endOfQuestion(id, text);
          if (text) {
            this.question.push(text);
            this.lastLineUnfinished = looksUnfinished(text);
          }
          this.turnStartedAt = null;
        } else if (text.split(/\s+/).length >= 4) {
          // The candidate answered: the interviewer's next words start a new question.
          this.question.reset();
          this.lastAuto = null;
        }
        if (text) this.deps.memory.add(source, text);
        return;
      case 'EagerEndOfTurn':
        if (text) this.deps.send({ type: 'transcript', id, source, text, final: false });
        if (interviewer) this.speculate(id, text, 'eager end of turn');
        return;
      case 'Update':
        // Words added since an answer was started: it is for half a question, so drop it.
        // The transcript so far already ends in a complete question ("…a process and a thread?"):
        // start writing the answer now, hidden, so it is ready by the time the turn is confirmed over.
        // A transcript that grows past it means they're still talking: that answer is dropped.
        if (interviewer && this.speculative?.id === id && !sameQuestion(this.speculative.text, this.compose(text).question)) {
          this.dropSpeculative();
        }
        if (interviewer && /[?？]\s*$/.test(text)) this.speculate(id, text, 'question mark');
        break;
      case 'TurnResumed':
        // Possibly still talking. The speculative answer stays (hidden) until their words actually
        // change: the recogniser often resumes and then ends the turn on the very same words, and
        // restarting would cost a whole first-word wait. Changed words drop it (Update, EndOfTurn).
        break;
    }
    if (text) this.deps.send({ type: 'transcript', id, source, text, final: false });
  }

  /**
   * Starts answering a question that may be finished, held (never shown) until the end of the turn
   * confirms it. Nothing is started for a turn that ends mid-sentence or only sets up a scenario:
   * the interviewer is likely to carry on. An answer already started for the same words is kept.
   */
  private speculate(id: string, text: string, why: string) {
    if (!this.autoAnswer || !text || looksUnfinished(text) || needsMore(text)) return;
    const { question, asked } = this.compose(text);
    if (!asked) return;
    if (this.speculative?.id === id && sameQuestion(this.speculative.text, question)) return;
    this.deps.log.debug({ id, why }, 'question may be finished: answering speculatively');
    this.dropSpeculative();
    this.speculative = { id, text: question, handle: this.deps.answer(question, { hold: true }), at: Date.now() };
  }

  /**
   * The question to answer for an interviewer line: the line with the setup said just before it,
   * and whether it is worth answering. A line that continues the one before it (the interviewer
   * paused mid-question) counts when the two together make a question, even if the second half
   * alone ("…for the payments service.") doesn't look like one.
   */
  private compose(text: string, now = Date.now()) {
    const question = text ? this.question.compose(text, now) : '';
    if (!text) return { question, asked: false, continues: false };
    const last = this.question.lastAt(now);
    const spoke = this.turnStartedAt ?? now;
    const continues = last !== null && spoke - last <= CONTINUATION_MS && !isAcknowledgement(text);
    const asked = isQuestion(text) || (continues && isQuestion(question));
    return { question, asked, continues };
  }

  private endOfQuestion(id: string, text: string) {
    const spec = this.speculative;
    this.speculative = null;
    const { question, asked, continues } = this.compose(text);
    // The answer for the first half of this same question, if one was just started.
    const now = Date.now();
    const replaced = continues && this.lastAuto && now - this.lastAuto.at <= SUPERSEDE_MS ? this.lastAuto : null;
    // How long to give the interviewer to go on before showing the answer: clearly only the start
    // of a question, or a statement added to one already answered ("…in the mobile app, I mean"),
    // waits longest; a sentence cut off mid-way a little; a finished question not at all.
    const addedOn = continues && !isQuestion(text) && !this.lastLineUnfinished;
    const holdMs = needsMore(text) || needsMore(question) || addedOn ? HOLD_MS : looksUnfinished(text) ? SETTLE_MS : 0;

    let handle: AnswerHandle | null = null;
    // When the answer started being written: its head start on the first word when shown.
    let since = now;
    if (spec && spec.id === id && sameQuestion(spec.text, question)) {
      this.deps.log.debug({ id }, 'question confirmed: showing the speculative answer');
      handle = spec.handle;
      since = spec.at;
    } else {
      if (spec) this.deps.log.debug({ id, eager: spec.text, final: question }, 'question changed: restarting the answer');
      spec?.handle.cancel();
      if (!this.autoAnswer || !asked) return;
      // Held until it is shown, so the overlay never sees half a question's answer.
      handle = this.deps.answer(question, { hold: true });
    }

    const show = (h: AnswerHandle) => {
      this.settling = null;
      if (replaced) {
        this.deps.log.debug({ id, replaces: replaced.turnId }, 'the interviewer carried on: replacing the earlier answer');
        replaced.handle.cancel();
      }
      h.release(replaced ? { replaces: replaced.turnId } : undefined);
      this.lastAuto = { turnId: h.turnId, at: Date.now(), handle: h };
      // headStartMs: how long the answer had been written (hidden) when shown. The model needs about
      // 0.9–1.2 s to its first word, so the larger this is, the sooner words appear after the question.
      this.deps.log.info({ id, turnId: h.turnId, headStartMs: Date.now() - since, held: holdMs }, 'answer shown');
    };
    this.dropSettling();
    if (!holdMs) return show(handle);
    // Give the interviewer a moment to carry on. The answer keeps streaming into its buffer
    // meanwhile, so nothing is lost if they don't; if they do, it is dropped.
    this.deps.log.debug({ id, holdMs }, 'question may not be finished: waiting before answering');
    const pending = handle;
    this.settling = { handle: pending, timer: setTimeout(() => show(pending), holdMs) };
  }

  private dropSpeculative() {
    this.speculative?.handle.cancel();
    this.speculative = null;
  }

  private dropSettling() {
    if (!this.settling) return;
    clearTimeout(this.settling.timer);
    this.settling.handle?.cancel();
    this.settling = null;
  }

  private status() {
    if (this.closed) return;
    this.deps.send({ type: 'listening', sources: { ...this.states }, ...(this.error ? { error: this.error } : {}) });
  }

  /** Stops transcribing for good (e.g. the free trial ran out), telling the client why. */
  stop(error: string) {
    this.close();
    this.states = { interviewer: 'off', you: 'off' };
    this.deps.send({ type: 'listening', sources: { ...this.states }, error });
  }

  close() {
    this.closed = true;
    this.dropSpeculative();
    this.dropSettling();
    for (const stream of this.streams.values()) stream.close();
    this.streams.clear();
  }
}
