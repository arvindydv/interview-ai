import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { DEFAULT_SETTINGS, type ServerMessage } from '@parakeet/shared';

// The whole live path, end to end: a real WebSocket to the real /v1/live route, speech-to-text events
// played in by hand, the real listener, interview memory and answer pipeline, and the AI provider
// replaced at the HTTP level (fetch) so every request it would receive can be inspected. Database,
// auth and billing are stubbed. Run with --experimental-test-module-mocks (see the "test" script).

process.env.SUPABASE_URL ??= 'http://127.0.0.1:54321';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6380';
process.env.OPENROUTER_API_KEY = 'test-key';
process.env.ANTHROPIC_API_KEY = '';
process.env.LLM_FAST_MODEL = '';
process.env.LLM_FALLBACK_MODEL = '';

type TurnEvent = { event: string; turn_index: number; transcript: string };
/** The recogniser streams the listener opened, in order: interviewer, then candidate. */
let streams: ((turn: TurnEvent, epoch: number) => void)[] = [];
mock.module('../src/lib/stt.js', {
  namedExports: {
    sttConfigured: () => true,
    FluxStream: class {
      constructor(opts: { onTurn: (turn: TurnEvent, epoch: number) => void }) {
        streams.push(opts.onTurn);
      }
      start() {
        return this;
      }
      send() {}
      close() {}
    },
  },
});
mock.module('../src/lib/auth.js', {
  namedExports: {
    requireAuth: async (req: { user: unknown }) => {
      req.user = { id: 'user-1', email: 'candidate@example.com', provider: 'email' };
    },
  },
});

/** What the database would hold: the turns of each client session. */
const saved: { session: string; turnId: string; question: string; answer: string; status: string; model: string | null }[] = [];
let connections = 0;
mock.module('../src/lib/activity.js', {
  namedExports: {
    openLiveSession: async (_user: unknown, clientSessionId: string) => `${clientSessionId}#${++connections}`,
    closeLiveSession: async () => {},
    appendTranscript: async () => {},
    questionsToday: async () => ({ plan: 'free', n: 0 }),
    recordTurn: async (t: { liveSessionId: string; turnId: string; question: string; answer: string; status: string; model: string | null }) => {
      saved.push({ session: t.liveSessionId.split('#')[0], turnId: t.turnId, question: t.question, answer: t.answer, status: t.status, model: t.model });
    },
    sessionTurns: async (_user: string, clientSessionId: string) =>
      saved.filter((t) => t.session === clientSessionId && t.status === 'done').map((t) => ({ id: t.turnId, question: t.question, answer: t.answer })),
  },
});
const BRIEF = '<interview_brief>\nHighlight my order API project. Avoid talking about PHP.\n</interview_brief>';
mock.module('../src/lib/context.js', {
  namedExports: {
    loadInterviewContext: async () => ({
      text: `<candidate_context>\nResume: Backend developer. Built an order API with Node.js and PostgreSQL.\n</candidate_context>\n\n${BRIEF}`,
      hasResume: true,
      hasJobDescription: false,
      interviewId: 'interview-1',
      field: 'Software & IT',
      company: 'Acme',
      role: 'Backend Engineer',
      answerModel: 'claude-sonnet',
      plan: 'monthly',
    }),
  },
});
/** The admin console's settings: monthly users may pick the model. */
const settings = { ...DEFAULT_SETTINGS, modelPickerPlans: ['monthly'] };
mock.module('../src/lib/settings.js', { namedExports: { getSettings: async () => settings } });
mock.module('../src/lib/trial.js', {
  namedExports: {
    TRIAL_ENDED_MESSAGE: 'Your free minutes are used up.',
    SessionMeter: class {
      hasEnded = false;
      async start() {}
      async stop() {}
    },
  },
});
mock.module('../src/lib/debrief.js', { namedExports: { requestDebrief: async () => ({ status: 'pending' }) } });
mock.module('../src/lib/warm.js', { namedExports: { warmConnections: () => {} } });

/** Every answer request the AI provider receives (cache warm-ups aside). */
const requests: any[] = [];
const sse = (text: string, model: string) =>
  new Response(
    [
      `data: ${JSON.stringify({ model, choices: [{ delta: { content: text } }] })}\n\n`,
      `data: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''),
    { status: 200 },
  );
const ANSWERS: [RegExp, string][] = [
  [/PostgreSQL instead of\s+MongoDB/, 'Our data was very relational, so PostgreSQL fitted better than MongoDB.'],
  [/challenges/, 'The hardest part of the order API was keeping payments consistent.'],
  [/project/, 'I built an order API with Node.js and PostgreSQL for a food delivery app.'],
];
/** Faults to inject, by a marker in the question: the provider hangs, or fails with a 500. */
const faults = { hang: '', fail: '' };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url).includes('openrouter.ai')) return realFetch(url, init);
  const body = JSON.parse(String(init!.body));
  const question = body.messages.at(-1).content.at(-1).text as string;
  if (question === 'warmup') return sse('', body.model);
  requests.push(body);
  // The main route stalls or fails; its fallback ("@claude-on-aws") is healthy.
  const pinned = body.provider?.order?.[0] === 'claude-on-aws';
  if (!pinned && faults.hang && question.includes(faults.hang)) {
    return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
  }
  if (!pinned && faults.fail && question.includes(faults.fail)) return new Response('{"error":{"message":"overloaded"}}', { status: 500 });
  const topic = /Topic (\d+)/.exec(question.split('<question>').pop()!)?.[1];
  // Long interviews: real-length answers (~1,000 characters) that name their topic.
  if (topic) return sse(`About topic ${topic}: ${'I worked on this in my order API project and here is how it went. '.repeat(14)}`, body.model);
  const answer = ANSWERS.find(([re]) => re.test(question))?.[1] ?? 'An answer.';
  return sse(answer, body.model);
}) as typeof fetch;

const Fastify = (await import('fastify')).default;
const websocket = (await import('@fastify/websocket')).default;
const { WebSocket } = await import('ws');
const liveRoutes = (await import('../src/routes/live.js')).default;

const app = Fastify();
await app.register(websocket);
await app.register(liveRoutes);
await app.listen({ port: 0, host: '127.0.0.1' });
const port = (app.server.address() as AddressInfo).port;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(10);
  }
}

/** A desktop app connected to the live route, listening to both sides. */
async function connect(sessionId: string) {
  streams = [];
  const messages: ServerMessage[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/live/${sessionId}`);
  ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  ws.send(JSON.stringify({ type: 'listen', sources: ['interviewer', 'you'], autoAnswer: true }));
  await until(() => streams.length === 2);
  const [interviewer, you] = streams;
  let index = 0;
  const speak = (stream: typeof interviewer, text: string) => {
    index += 1;
    stream({ event: 'StartOfTurn', turn_index: index, transcript: '' }, 0);
    stream({ event: 'EndOfTurn', turn_index: index, transcript: text }, 0);
  };
  return {
    ws,
    messages,
    interviewer: (text: string) => speak(interviewer, text),
    candidate: (text: string) => speak(you, text),
    answers: () => messages.filter((m): m is Extract<ServerMessage, { type: 'done' }> => m.type === 'done'),
    questions: () => messages.filter((m): m is Extract<ServerMessage, { type: 'question' }> => m.type === 'question'),
    close: () => new Promise((resolve) => (ws.once('close', resolve), ws.close())),
  };
}

test('a live interview: heard questions are answered as the candidate, follow-ups remember earlier answers, and a reconnect keeps the memory', async () => {
  const live = await connect('desk-1');

  // 1. A question is heard and answered on its own, with the model picked for this interview.
  live.interviewer('Tell me about a project you built recently.');
  await until(() => live.answers().length === 1);
  assert.equal(live.questions()[0].text, 'Tell me about a project you built recently.');
  assert.equal(live.answers()[0].model, 'anthropic/claude-sonnet-5.5');
  const first = requests[0];
  assert.equal(first.model, 'anthropic/claude-sonnet-5.5');
  assert.match(first.messages[0].content[0].text, /^You are the candidate in a live job interview/);
  assert.ok(first.messages[0].content[1].text.includes(BRIEF), 'the interview brief is attached');
  assert.equal(first.messages.length, 2, 'nothing before the first question');

  // 2. The candidate answers out loud; the interviewer pauses mid-question, then finishes it.
  live.candidate('So I built an order API with Node and Postgres for a food delivery app.');
  live.interviewer('Why did you choose PostgreSQL instead of');
  await wait(300);
  live.interviewer('MongoDB for that?');
  await until(() => live.answers().length === 2);
  await wait(50);
  // Answered once, as the whole question; the first half was never shown.
  assert.equal(live.questions().length, 2);
  assert.equal(live.questions()[1].text, 'Why did you choose PostgreSQL instead of MongoDB for that?');
  const followUp = requests.at(-1);
  // The earlier question and answer come first, as conversation turns, cached up to the answer.
  assert.match(followUp.messages[1].content, /Tell me about a project you built recently/);
  assert.match(followUp.messages[2].content[0].text, /order API with Node\.js and PostgreSQL/);
  assert.deepEqual(followUp.messages[2].content[0].cache_control, { type: 'ephemeral' });
  // What the candidate actually said, then the question.
  const prompt = followUp.messages.at(-1).content.at(-1).text as string;
  assert.match(prompt, /<since_last_answer>\nMe: So I built an order API/);
  assert.match(prompt, /<question>\nWhy did you choose PostgreSQL instead of MongoDB for that\?\n<\/question>$/);

  // 3. The connection drops and the app reconnects with the same session id.
  await live.close();
  await wait(50);
  const again = await connect('desk-1');
  again.interviewer('What challenges did you face with it?');
  await until(() => again.answers().length === 1);
  const afterReconnect = requests.at(-1);
  const history = afterReconnect.messages.slice(1, -1).map((m: { content: string | { text: string }[] }) =>
    typeof m.content === 'string' ? m.content : m.content[0].text,
  );
  assert.equal(history.length, 4, 'both earlier questions and answers are still remembered');
  assert.match(history[1], /order API/);
  assert.match(history[3], /PostgreSQL fitted better than MongoDB/);
  await again.close();

  // A different interview session starts with an empty memory. And once the admin console takes the
  // picker away from this plan, the pick is ignored: the recommended model answers.
  settings.modelPickerPlans = ['yearly'];
  const other = await connect('desk-2');
  other.interviewer('Tell me about a project you led.');
  await until(() => other.answers().length === 1);
  assert.equal(requests.at(-1).messages.length, 2);
  assert.equal(requests.at(-1).model, 'anthropic/claude-haiku-5.5');
  await other.close();
});

test('a long interview (150 questions) never hangs or slows down, survives provider failures and a dropped connection, and keeps its memory bounded', async () => {
  const QUESTIONS = 150;
  const { MAX_HISTORY_CHARS, MAX_EARLIER_CHARS } = await import('../src/lib/memory.js');
  let live = await connect('long-1');
  const times: number[] = [];
  let answered = 0;
  for (let i = 0; i < QUESTIONS; i++) {
    if (i === 40) faults.hang = 'Topic 40 ';
    if (i === 80) faults.fail = 'Topic 80 ';
    if (i === 100) {
      // The connection drops; the app reconnects with the same session id.
      await live.close();
      await wait(30);
      live = await connect('long-1');
      answered = 0;
    }
    const started = Date.now();
    live.interviewer(`Can you explain Topic ${i} in a bit more detail please?`);
    await until(() => live.answers().length === answered + 1, 15_000);
    answered += 1;
    times.push(Date.now() - started);
    const done = live.answers().at(-1)!;
    assert.equal(live.questions().at(-1)!.text, `Can you explain Topic ${i} in a bit more detail please?`);
    assert.equal(done.turnId, live.questions().at(-1)!.turnId, `question ${i} got another question's answer`);
    live.candidate(`So for topic ${i}, what I did was explain how it worked in my project.`);
    await wait(5);
  }

  // Every question answered; the hung and failed ones by the fallback, without stopping the interview.
  const errors = live.messages.filter((m) => m.type === 'error');
  assert.deepEqual(errors, []);
  const hung = requests.filter((r) => r.messages.at(-1).content.at(-1).text.includes('Topic 40 '));
  assert.ok(hung.some((r) => r.provider?.order?.[0] === 'claude-on-aws'), 'the stalled question went to the fallback');
  assert.ok(times[40] < 4_000, `question 40 took ${times[40]} ms`);

  // No slowdown as the interview grows (the provider here answers instantly, so this is our own overhead).
  const normal = times.filter((_, i) => i !== 40);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const early = avg(normal.slice(0, 20));
  const late = avg(normal.slice(-20));
  assert.ok(late < early + 50, `answers got slower: first 20 avg ${early.toFixed(0)} ms, last 20 avg ${late.toFixed(0)} ms`);

  // The request for the last question: bounded in size, with recent turns whole and older ones summed up.
  const last = requests.at(-1);
  const turns = last.messages.slice(1, -1);
  const chars = turns.reduce((n: number, m: { content: string | { text: string }[] }) => n + (typeof m.content === 'string' ? m.content : m.content[0].text).length, 0);
  assert.ok(chars <= MAX_HISTORY_CHARS + MAX_EARLIER_CHARS + 2_000, `history is ${chars} chars`);
  const first = turns[0].content as string;
  assert.match(first, /<earlier_in_this_interview>/);
  const latest = turns.at(-1).content[0].text as string;
  assert.match(latest, /About topic 148/);
  // What was said about the last ~70 questions is still there, word for word or as a gist.
  const all = turns.map((m: { content: string | { text: string }[] }) => (typeof m.content === 'string' ? m.content : m.content[0].text)).join('\n');
  for (let i = 80; i < 149; i++) assert.ok(all.includes(`Topic ${i} `) || all.includes(`topic ${i}:`), `forgot topic ${i}`);
  // Exactly one cache breakpoint on the history: the last answer.
  const breakpoints = turns.filter((m: { content: unknown }) => Array.isArray(m.content) && (m.content as { cache_control?: unknown }[])[0].cache_control);
  assert.equal(breakpoints.length, 1);
  await live.close();
  await app.close();
});
