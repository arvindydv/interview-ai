import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUDIO_FORMAT, AUDIO_SOURCE_BYTE } from '@parakeet/shared';

// Turn-taking against the real speech recogniser: interviewer questions are spoken by Deepgram's
// text-to-speech, with real pauses spliced in (mid-sentence, thinking pauses, a scenario told in
// parts), and streamed in real time through the real listener and Deepgram Flux, exactly as the
// desktop app streams system audio. Checks that Friday never answers before the interviewer has
// finished, answers the whole question once, and answers quickly once they have.
// Uses Deepgram (a few paise), so it only runs when asked:
//   LIVE_STT_TESTS=1 pnpm test        (with DEEPGRAM_API_KEY set)

const live = process.env.LIVE_STT_TESTS === '1';
process.env.SUPABASE_URL ??= 'http://127.0.0.1:54321';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6380';

const { env } = await import('../src/env.js');
const { Listener } = await import('../src/lib/listen.js');
const { InterviewMemory } = await import('../src/lib/memory.js');

const RATE = AUDIO_FORMAT.sampleRate;
const FRAME_MS = 80;
const FRAME_BYTES = (RATE * 2 * FRAME_MS) / 1000;

async function speak(text: string): Promise<Buffer> {
  const params = new URLSearchParams({ model: 'aura-2-thalia-en', encoding: 'linear16', sample_rate: String(RATE), container: 'none' });
  const res = await fetch(`https://api.deepgram.com/v1/speak?${params}`, {
    method: 'POST',
    headers: { authorization: `Token ${env.DEEPGRAM_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`text-to-speech failed: ${res.status} ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}
const silence = (ms: number) => Buffer.alloc(Math.round((RATE * 2 * ms) / 1000));

type Part = string | number;

/** Speaks a script (text, and pauses in ms) to the listener in real time; returns what it did and when. */
async function run(script: Part[]) {
  const audio: Buffer[] = [];
  /** Audio-clock times (ms) where each spoken part starts and ends. */
  const spoken: { start: number; end: number }[] = [];
  let at = 600;
  audio.push(silence(600));
  for (const part of script) {
    const buf = typeof part === 'number' ? silence(part) : await speak(part);
    const ms = (buf.length / 2 / RATE) * 1000;
    if (typeof part === 'string') spoken.push({ start: at, end: at + ms });
    audio.push(buf);
    at += ms;
  }
  audio.push(silence(6_000));
  const pcm = Buffer.concat(audio);

  const events: { at: number; what: string; text?: string; turnId?: string; replaces?: string }[] = [];
  let clock0 = 0;
  const now = () => performance.now() - clock0;
  let n = 0;
  let up!: () => void;
  const ready = new Promise<void>((r) => (up = r));
  const listener = new Listener({
    send: (m) => {
      if (m.type === 'listening' && m.sources.interviewer === 'up') up();
      if (m.type === 'transcript' && m.final) events.push({ at: now(), what: 'heard', text: m.text });
    },
    memory: new InterviewMemory(),
    keyterms: async () => [],
    log: { debug: () => {}, info: () => {}, warn: (o, m) => console.warn(m, o) },
    answer: (text) => {
      const turnId = `t${++n}`;
      events.push({ at: now(), what: 'start', text, turnId });
      return {
        turnId,
        release: (o) => events.push({ at: now(), what: 'show', turnId, replaces: o?.replaces }),
        cancel: () => events.push({ at: now(), what: 'cancel', turnId }),
      };
    },
  });
  listener.configure(['interviewer'], true);
  await ready;
  // Stream in real time, frame by frame, the way the desktop app does.
  clock0 = performance.now();
  for (let off = 0, i = 0; off < pcm.length; off += FRAME_BYTES, i++) {
    listener.audio(Buffer.concat([Buffer.from([AUDIO_SOURCE_BYTE.interviewer]), pcm.subarray(off, off + FRAME_BYTES)]));
    const due = (i + 1) * FRAME_MS - now();
    if (due > 0) await new Promise((r) => setTimeout(r, due));
  }
  listener.close();

  const started = new Map(events.filter((e) => e.what === 'start').map((e) => [e.turnId!, e.text!]));
  const shown = events.filter((e) => e.what === 'show');
  const replaced = new Set(shown.map((e) => e.replaces).filter(Boolean));
  const final = shown.filter((e) => !replaced.has(e.turnId)).map((e) => ({ at: e.at, text: started.get(e.turnId!)! }));
  const log = events.map((e) => `${(e.at / 1000).toFixed(2)}s ${e.what}${e.turnId ? ` ${e.turnId}` : ''}${e.replaces ? ` (replaces ${e.replaces})` : ''}${e.text ? `: ${e.text}` : ''}`).join('\n');
  const starts = new Map(events.filter((e) => e.what === 'start').map((e) => [e.turnId!, e.at]));
  return { spoken, shown, final, log, starts };
}

const CASES: { name: string; script: Part[]; mustInclude: RegExp[] }[] = [
  { name: 'a plain question', script: ['What is the difference between a process and a thread?'], mustInclude: [/process/i, /thread/i] },
  {
    name: 'a 1.5 s pause mid-sentence',
    script: ['Can you walk me through how you designed the', 1_500, 'payment service for your app?'],
    mustInclude: [/walk me through/i, /payment service/i],
  },
  {
    name: 'a 2.5 s thinking pause after "Tell me about"',
    script: ['Tell me about', 2_500, 'a time you disagreed with your manager, and how you handled it.'],
    mustInclude: [/tell me about/i, /disagreed/i],
  },
  {
    name: 'a scenario told in three sentences',
    script: [
      'Imagine you run an e-commerce app with a million users.',
      1_200,
      'During a big sale, the payment service starts timing out.',
      1_200,
      'What would you do first?',
    ],
    mustInclude: [/e-?commerce|million/i, /timing out/i, /do first/i],
  },
  {
    name: 'a filler and a pause before the end of the question',
    script: ['So, um, what would you say is the', 1_800, 'biggest weakness of microservices?'],
    mustInclude: [/weakness/i, /microservices/i],
  },
];

for (const c of CASES) {
  test(`real speech: ${c.name}`, { skip: !live && 'set LIVE_STT_TESTS=1', timeout: 90_000 }, async () => {
    const r = await run(c.script);
    console.log(`\n--- ${c.name}\n${r.log}`);
    const lastSpeech = r.spoken.at(-1)!;
    // Exactly one answer is left on screen, and it is for the whole question.
    assert.equal(r.final.length, 1, r.log);
    for (const re of c.mustInclude) assert.match(r.final[0].text, re, r.log);
    // Never shown while the interviewer was still asking: nothing before their last words.
    for (const s of r.shown) assert.ok(s.at >= lastSpeech.start, `an answer was shown at ${(s.at / 1000).toFixed(2)}s, before the interviewer finished:\n${r.log}`);
    // And shown promptly once they finished.
    const wait = r.final[0].at - lastSpeech.end;
    // The answer was already being written for this long when it was shown (the model needs ~0.9–1.2 s
    // to its first word, so a head start that long means the first words appear the moment it is shown).
    const finalId = r.shown.find((e) => e.at === r.final[0].at)!.turnId;
    const lead = r.final[0].at - r.starts.get(finalId!)!;
    console.log(`answer shown ${(wait / 1000).toFixed(2)} s after the interviewer stopped, ${(lead / 1000).toFixed(2)} s after it was started`);
    assert.ok(wait < 4_000, `took ${wait} ms after the question ended:\n${r.log}`);
  });
}
