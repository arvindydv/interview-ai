import { test } from 'node:test';
import assert from 'node:assert/strict';

// lib/listen.ts reads env (and so DATABASE_URL etc.) on import.
process.env.SUPABASE_URL ??= 'http://127.0.0.1:54321';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6380';
const { Listener, QuestionBuffer, isQuestion, looksUnfinished, needsMore, isAcknowledgement, sameQuestion, SETTLE_MS, HOLD_MS } = await import('../src/lib/listen.js');
const { InterviewMemory } = await import('../src/lib/memory.js');

test('questions and requests from the interviewer are answered automatically', () => {
  for (const t of [
    'Tell me about yourself',
    'So what made you apply for this role',
    'Walk me through your resume',
    'Could you explain how a hash map works',
    "I'd like to know about your experience with React",
    'I want to hear about a time you handled a difficult customer',
    'I’m curious how you would design a URL shortener',
    'I would love to hear how you prioritise your work',
    'Take me through your last project',
    'Help me understand why you left your previous job',
    'Please introduce yourself',
    'Kindly explain the difference between SQL and NoSQL',
    'In your opinion what makes a good teacher',
    'Okay so the next question is about conflict resolution',
    "Let's talk about your biggest project",
    'Any questions for us',
  ]) {
    assert.equal(isQuestion(t), true, t);
  }
});

test('small talk and acknowledgements are not answered', () => {
  for (const t of ['Thank you that is great', 'Okay sounds good', 'Great, nice to meet you', 'I see, that makes sense', "Alright let's move on", 'Hi']) {
    assert.equal(isQuestion(t), false, t);
  }
});

test('Hindi and Hinglish questions are answered automatically', () => {
  for (const t of [
    'event loop kya hota hai',
    'aap ye explain karo ki closures kaise kaam karte hain',
    'apne last project ke baare mein batao',
    'agar server down ho jaye toh aap kya karoge',
    'microservices aur monolith mein difference samjhaiye',
    'aapne Redis kyun use kiya',
    'kitne users the us application pe',
    'आप अपने बारे में बताइए',
    'इवेंट लूप क्या है',
    'kya aap React ke hooks samjha sakte hain',
  ]) {
    assert.equal(isQuestion(t), true, t);
  }
  for (const t of ['theek hai, accha laga', 'haan sahi hai', 'okay bahut badhiya']) {
    assert.equal(isQuestion(t), false, t);
  }
});

test('a scenario asked in parts is answered as one question', () => {
  const q = new QuestionBuffer();
  q.push('So you have an e-commerce app with one million users.', 0);
  q.push('During a sale the payment service starts timing out.', 5_000);
  assert.equal(
    q.compose('What would you do first?', 9_000),
    'So you have an e-commerce app with one million users. During a sale the payment service starts timing out. What would you do first?',
  );
});

test('a long pause or the candidate speaking starts a new question', () => {
  const q = new QuestionBuffer();
  q.push('What is a closure?', 0);
  assert.equal(q.compose('What is hoisting?', QuestionBuffer.GAP_MS + 1), 'What is hoisting?');
  q.push('Tell me about your project.', 0);
  q.reset();
  assert.equal(q.compose('Why did you pick Postgres?', 1_000), 'Why did you pick Postgres?');
});

test('a turn that ends mid-sentence sounds unfinished; a finished question does not', () => {
  for (const t of [
    'Can you walk me through the design of the',
    'So tell me about the project where you used Kafka and',
    'What was the biggest challenge with,',
    'How did you decide which database to use for...',
    'Achha, ye batao ki',
  ]) assert.equal(looksUnfinished(t), true, t);
  for (const t of [
    'Can you walk me through the design of the payment service?',
    'Tell me about yourself.',
    'Why did you choose Postgres over MongoDB',
    'What would you do if the API becomes slow during a sale?',
    'event loop kya hota hai',
    'Tell me about the most challenging project you have worked on.',
    'Who did you report to',
    'What are you looking for?',
  ]) assert.equal(looksUnfinished(t), false, t);
});

test('acknowledgements never continue a question', () => {
  for (const t of ['Okay.', 'Great, thanks.', 'Got it', 'Right, makes sense', 'Theek hai']) assert.equal(isAcknowledgement(t), true, t);
  for (const t of ['Okay so why did you pick Redis?', 'and for the payments service', 'Right, and how did you test it?']) {
    assert.equal(isAcknowledgement(t), false, t);
  }
});

// ---- the live listener, driven with speech-recogniser events ------------------------------------

/** A listener wired to a fake answerer: records what is answered, shown, replaced and cancelled. */
function harness() {
  const memory = new InterviewMemory();
  const events: string[] = [];
  let n = 0;
  const listener = new Listener({
    send: () => {},
    memory,
    keyterms: async () => [],
    log: { debug: () => {}, info: () => {}, warn: () => {} },
    answer: (text) => {
      const turnId = `t${++n}`;
      events.push(`start ${turnId}: ${text}`);
      return {
        turnId,
        release: (o) => events.push(`show ${turnId}${o?.replaces ? ` (replaces ${o.replaces})` : ''}`),
        cancel: () => events.push(`cancel ${turnId}`),
      };
    },
  });
  let index = 0;
  const say = (event: string, transcript: string, source: 'interviewer' | 'you' = 'interviewer', sameTurn = false) => {
    if (!sameTurn && event === 'StartOfTurn') index += 1;
    listener.onTurn(source, { event, turn_index: index, transcript }, 0);
  };
  /** One complete interviewer (or candidate) turn: start, then end. */
  const turn = (text: string, source: 'interviewer' | 'you' = 'interviewer') => {
    say('StartOfTurn', '', source);
    say('EndOfTurn', text, source, true);
  };
  return { listener, memory, events, say, turn };
}

test('a complete question is answered and shown straight away', () => {
  const h = harness();
  h.turn('Tell me about the most challenging project you have worked on.');
  assert.deepEqual(h.events, ['start t1: Tell me about the most challenging project you have worked on.', 'show t1']);
});

test('a speculative answer is shown when the question is confirmed, and dropped when the interviewer carries on', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'What is a closure?', 'interviewer', true);
  h.say('EndOfTurn', 'What is a closure?', 'interviewer', true);
  assert.deepEqual(h.events, ['start t1: What is a closure?', 'show t1']);

  const g = harness();
  g.say('StartOfTurn', '');
  g.say('EagerEndOfTurn', 'How would you scale this?', 'interviewer', true);
  g.say('TurnResumed', 'How would you scale this', 'interviewer', true);
  g.say('Update', 'How would you scale this for', 'interviewer', true);
  assert.deepEqual(g.events, ['start t1: How would you scale this?', 'cancel t1']);
});

test('no early answer for a turn that ends mid-sentence', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'Can you walk me through the design of the', 'interviewer', true);
  assert.deepEqual(h.events, []);
});

test('a question cut off by a pause waits, and is answered whole when the interviewer carries on', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.turn('Can you walk me through how you designed the');
  // Started (buffered, so no time is lost) but not shown while they might carry on.
  assert.deepEqual(h.events, ['start t1: Can you walk me through how you designed the']);
  t.mock.timers.tick(500);
  h.turn('payment service for the app?');
  assert.deepEqual(h.events, [
    'start t1: Can you walk me through how you designed the',
    'cancel t1',
    'start t2: Can you walk me through how you designed the payment service for the app?',
    'show t2',
  ]);
});

test('an unfinished-sounding question is still answered if the interviewer stays quiet', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.turn('What is the difference between a process and');
  t.mock.timers.tick(SETTLE_MS + 1);
  assert.deepEqual(h.events, ['start t1: What is the difference between a process and', 'show t1']);
});

test('when the interviewer adds to a question after a pause, the answer to the first half is replaced', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.turn('How did you handle authentication?');
  t.mock.timers.tick(1_500);
  // Not a question on its own, but it adds to the one before: given a moment, then shown in its place.
  h.turn('in the mobile app specifically.');
  t.mock.timers.tick(HOLD_MS + 1);
  assert.deepEqual(h.events, [
    'start t1: How did you handle authentication?',
    'show t1',
    'start t2: How did you handle authentication? in the mobile app specifically.',
    'cancel t1',
    'show t2 (replaces t1)',
  ]);
});

test('an acknowledgement, a long pause or the candidate answering never re-answers the last question', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.turn('How did you handle authentication?');
  t.mock.timers.tick(1_000);
  h.turn('Okay, great.');
  t.mock.timers.tick(10_000);
  h.turn('for the payments service.');
  h.turn('So we used JWTs with short expiry and refresh tokens', 'you');
  h.turn('and what about the admin panel?');
  assert.deepEqual(h.events, [
    'start t1: How did you handle authentication?',
    'show t1',
    'start t2: and what about the admin panel?',
    'show t2',
  ]);
});

// ---- interview memory ------------------------------------------------------------------------------

test('the whole interview is remembered as turns, with what was said in between', () => {
  const m = new InterviewMemory();
  m.add('interviewer', 'Tell me about a project you built.');
  let p = m.prepare('Tell me about a project you built.');
  // The question isn't repeated as transcript.
  assert.equal(p.prompt, '<question>\nTell me about a project you built.\n</question>');
  assert.deepEqual(p.history, []);
  m.record('t1', p, 'I built an order API with Node.js and PostgreSQL.');

  m.add('you', 'So I built an order API with Node and Postgres, mainly for a food delivery app.');
  m.add('interviewer', 'Interesting.');
  m.add('interviewer', 'Why did you choose PostgreSQL instead of MongoDB?');
  p = m.prepare('Why did you choose PostgreSQL instead of MongoDB?');
  assert.deepEqual(p.history, [
    { user: '<question>\nTell me about a project you built.\n</question>', assistant: 'I built an order API with Node.js and PostgreSQL.' },
  ]);
  assert.equal(
    p.prompt,
    '<since_last_answer>\nMe: So I built an order API with Node and Postgres, mainly for a food delivery app.\nInterviewer: Interesting.\n</since_last_answer>\n\n' +
      '<question>\nWhy did you choose PostgreSQL instead of MongoDB?\n</question>',
  );
  m.record('t2', p, 'The data was very relational: orders, users and payments.');

  // Ten questions later, the first answer is still there, exactly as it was sent (so it stays cached).
  for (let i = 3; i < 13; i++) {
    const q = m.prepare(`Question ${i}?`);
    m.record(`t${i}`, q, `Answer ${i}.`);
  }
  const later = m.prepare('You mentioned PostgreSQL earlier. How did you index the orders table?');
  assert.equal(later.history.length, 12);
  assert.match(later.history[0].assistant, /Node\.js and PostgreSQL/);
  assert.equal(later.history[1].user, p.prompt);
});

test('the conversation sent for each question only grows at the end, so the cache keeps hitting', () => {
  const m = new InterviewMemory();
  const sent: string[] = [];
  for (let i = 0; i < 8; i++) {
    m.add('interviewer', `Question number ${i}?`);
    const p = m.prepare(`Question number ${i}?`);
    const flat = p.history.map((t) => `${t.user}|${t.assistant}`).join('||');
    for (const earlier of sent) assert.ok(flat.startsWith(earlier), `turn ${i} rewrote earlier history`);
    sent.push(flat);
    m.record(`t${i}`, p, `Answer ${i}. `.repeat(20));
  }
});

test('a very long interview folds the oldest turns into a note but keeps the recent ones whole', () => {
  const m = new InterviewMemory();
  for (let i = 0; i < 40; i++) {
    const p = m.prepare(`Tell me about topic ${i}?`);
    m.record(`t${i}`, p, `About topic ${i}: ${'detail '.repeat(300)}`);
  }
  const h = m.prepare('And the last one?').history;
  const chars = h.reduce((n, t) => n + t.user.length + t.assistant.length, 0);
  assert.ok(chars < 60_000, `history is ${chars} chars`);
  assert.match(h[0].user, /<earlier_in_this_interview>[\s\S]*Asked: Tell me about topic \d+\?/);
  assert.match(h.at(-1)!.assistant, /About topic 39/);
});

test('an answer that was replaced is forgotten, and a reconnect restores the interview', () => {
  const m = new InterviewMemory();
  const p = m.prepare('How did you handle authentication?');
  m.record('t1', p, 'With JWTs.');
  m.forget('t1');
  assert.deepEqual(m.prepare('Next?').history, []);

  const r = new InterviewMemory();
  r.restore([
    { id: 'a', question: 'Tell me about yourself', answer: "I'm a backend developer." },
    { id: 'b', question: 'Why Postgres?', answer: 'Relational data.' },
  ]);
  assert.equal(r.prepare('Go deeper on that').history.length, 2);
  // Only before anything new is remembered.
  r.restore([{ id: 'c', question: 'x', answer: 'y' }]);
  assert.equal(r.size, 2);
});

// ---- turn-taking: every way an interviewer asks, pauses and carries on -----------------------------

test('lead-ins that still need their object count as unfinished; complete questions ending in a preposition do not', () => {
  for (const t of [
    'Tell me about',
    'Can you talk about',
    "What's the difference between",
    'Do you have any experience with',
    'Walk me through',
    'What do you think about',
    "Let's say",
    'Suppose',
  ]) assert.equal(looksUnfinished(t), true, t);
  for (const t of ['What are you passionate about?', 'What did you work on', 'What does the architecture look like', 'Which projects have you worked on', 'Who did you report to', 'What is your project about']) {
    assert.equal(looksUnfinished(t), false, t);
  }
});

/** Plays a script of interviewer/candidate turns with pauses, and returns what was answered and shown. */
function play(t: { mock: { timers: { enable: (o: object) => void; tick: (ms: number) => void } } }, script: (string | number | { you: string })[]) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  for (const step of script) {
    if (typeof step === 'number') t.mock.timers.tick(step);
    else if (typeof step === 'string') h.turn(step);
    else h.turn(step.you, 'you');
  }
  t.mock.timers.tick(HOLD_MS + 1);
  const started = new Map<string, string>();
  for (const e of h.events) {
    const m = /^start (t\d+): (.*)$/.exec(e);
    if (m) started.set(m[1], m[2]);
  }
  const replaced = new Set(h.events.flatMap((e) => /replaces (t\d+)/.exec(e)?.[1] ?? []));
  const shown = h.events.flatMap((e) => /^show (t\d+)/.exec(e)?.[1] ?? []);
  // What the candidate ends up with on screen: shown answers not replaced later.
  return { final: shown.filter((id) => !replaced.has(id)).map((id) => started.get(id)), shownCount: shown.length, events: h.events };
}

test('scenario setups and bare lead-ins need more; questions do not', () => {
  for (const t of ['Imagine you run an e-commerce app with a million users.', "So let's say your API gets ten times the traffic.", 'Suppose the payment service starts timing out.', 'Tell me about']) {
    assert.equal(needsMore(t), true, t);
  }
  for (const t of ['Imagine your API is slow. What would you do?', 'Suppose the database goes down, how would you recover?', 'Design a URL shortener.', 'What is a closure?']) {
    assert.equal(needsMore(t), false, t);
  }
});

const CASES: { name: string; script: (string | number | { you: string })[]; final: string[]; maxShown?: number }[] = [
  {
    name: 'one complete question',
    script: ['What is the difference between a process and a thread?'],
    final: ['What is the difference between a process and a thread?'],
  },
  {
    name: 'a pause after "the"',
    script: ['Can you explain how you scaled the', 1_000, 'notification service?'],
    final: ['Can you explain how you scaled the notification service?'],
    maxShown: 1,
  },
  {
    name: 'a long thinking pause after "Tell me about", with the rest taking long to say',
    script: ['Tell me about', 2_500, 'a time you disagreed with your manager, and how you handled it.'],
    final: ['Tell me about a time you disagreed with your manager, and how you handled it.'],
    maxShown: 1,
  },
  {
    name: 'a thinking pause after "Tell me about"',
    script: ['Tell me about', 900, 'a time you disagreed with your manager.'],
    final: ['Tell me about a time you disagreed with your manager.'],
    maxShown: 1,
  },
  {
    name: 'two pauses in one question',
    script: ['So what is the difference between', 800, 'optimistic and', 800, 'pessimistic locking?'],
    final: ['So what is the difference between optimistic and pessimistic locking?'],
    maxShown: 1,
  },
  {
    name: 'a scenario told in three sentences, never answered before the actual question',
    maxShown: 1,
    script: [
      'Imagine you run an e-commerce app with a million users.',
      2_000,
      'During a big sale the payment service starts timing out.',
      2_000,
      'What would you do first?',
    ],
    final: [
      'Imagine you run an e-commerce app with a million users. During a big sale the payment service starts timing out. What would you do first?',
    ],
  },
  {
    name: 'a question finished after a pause by words that are not a question on their own',
    script: ['Why did you pick Kafka?', 1_500, 'for the order events specifically.'],
    final: ['Why did you pick Kafka? for the order events specifically.'],
  },
  {
    name: 'an acknowledgement after the question',
    script: ['How do you handle database migrations?', 1_000, 'Okay.'],
    final: ['How do you handle database migrations?'],
    maxShown: 1,
  },
  {
    name: 'small talk',
    script: ['Hi, nice to meet you.', 3_000, 'Great, thanks for joining.'],
    final: [],
  },
  {
    name: 'a follow-up after the candidate answered',
    script: ['What is Redis?', { you: 'Redis is an in-memory key value store that I used for caching menus.' }, 2_000, 'Why not Memcached?'],
    final: ['What is Redis?', 'Why not Memcached?'],
  },
  {
    name: 'a new question long after the last one',
    script: ['What is a closure?', 30_000, 'How does garbage collection work in Node?'],
    final: ['What is a closure?', 'How does garbage collection work in Node?'],
  },
  {
    name: 'a Hinglish conditional finished after a pause',
    script: ['Agar production server down ho jaye', 1_200, 'toh aap kya karoge?'],
    final: ['Agar production server down ho jaye toh aap kya karoge?'],
    maxShown: 1,
  },
  {
    name: 'a Hinglish question cut after "aur"',
    script: ['Microservices aur', 700, 'monolith mein difference kya hai?'],
    final: ['Microservices aur monolith mein difference kya hai?'],
    maxShown: 1,
  },
];

for (const c of CASES) {
  test(`turn-taking: ${c.name}`, (t) => {
    const r = play(t, c.script);
    assert.deepEqual(r.final, c.final, r.events.join('\n'));
    if (c.maxShown !== undefined) assert.ok(r.shownCount <= c.maxShown, `shown ${r.shownCount} times (nothing for half a question):\n${r.events.join('\n')}`);
  });
}

test('turn-taking: nothing is answered on its own with auto-answer off', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.listener.configure([], false);
  return new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
    h.turn('Tell me about yourself.');
    assert.deepEqual(h.events, []);
  });
});

test('turn-taking: an early answer for a question the interviewer then extends is never shown', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'How would you design a rate limiter?', 'interviewer', true);
  h.say('TurnResumed', 'How would you design a rate limiter', 'interviewer', true);
  h.say('EagerEndOfTurn', 'How would you design a rate limiter for a public API?', 'interviewer', true);
  h.say('EndOfTurn', 'How would you design a rate limiter for a public API?', 'interviewer', true);
  assert.deepEqual(h.events, [
    'start t1: How would you design a rate limiter?',
    'cancel t1',
    'start t2: How would you design a rate limiter for a public API?',
    'show t2',
  ]);
});

// ---- answer latency without answering early ---------------------------------------------------------

test('latency: nothing is shown before the interviewer finishes, however long the end of turn takes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'What is a closure?', 'interviewer', true);
  t.mock.timers.tick(5_000);
  // Already being written (hidden), but not shown until the turn is confirmed over.
  assert.deepEqual(h.events, ['start t1: What is a closure?']);
  h.say('EndOfTurn', 'what is a closure', 'interviewer', true);
  assert.deepEqual(h.events, ['start t1: What is a closure?', 'show t1']);
});

test('latency: only punctuation and case may differ for a started answer to be kept', () => {
  assert.equal(sameQuestion('What would you do first', 'what would you do first?'), true);
  // One word heard differently can be a different question: restart.
  assert.equal(sameQuestion('What is the difference between a process and a threat?', 'What is the difference between a process and a thread?'), false);
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'What is the difference between a process and a threat?', 'interviewer', true);
  h.say('EndOfTurn', 'What is the difference between a process and a thread?', 'interviewer', true);
  assert.deepEqual(h.events, [
    'start t1: What is the difference between a process and a threat?',
    'cancel t1',
    'start t2: What is the difference between a process and a thread?',
    'show t2',
  ]);
});

test('latency: a resumed turn that ends on the same words keeps the answer already being written', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('EagerEndOfTurn', 'So what would you do first', 'interviewer', true);
  h.say('TurnResumed', 'So what would you do first', 'interviewer', true);
  h.say('Update', 'So what would you do first', 'interviewer', true);
  h.say('EndOfTurn', 'So what would you do first?', 'interviewer', true);
  assert.deepEqual(h.events, ['start t1: So what would you do first', 'show t1']);
});

test('latency: a transcript ending in a complete question starts the answer before the end of turn, shown only once it ends', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('Update', 'What is the difference between a process', 'interviewer', true);
  h.say('Update', 'What is the difference between a process and a thread?', 'interviewer', true);
  h.say('Update', 'What is the difference between a process and a thread?', 'interviewer', true);
  h.say('EagerEndOfTurn', 'What is the difference between a process and a thread?', 'interviewer', true);
  assert.deepEqual(h.events, ['start t1: What is the difference between a process and a thread?']);
  h.say('EndOfTurn', 'What is the difference between a process and a thread?', 'interviewer', true);
  assert.deepEqual(h.events, ['start t1: What is the difference between a process and a thread?', 'show t1']);
});

test('latency: an answer started on a question mark is dropped, never shown, when the interviewer goes on', () => {
  const h = harness();
  h.say('StartOfTurn', '');
  h.say('Update', 'Why did you pick Kafka?', 'interviewer', true);
  h.say('Update', 'Why did you pick Kafka? And not RabbitMQ for the order', 'interviewer', true);
  h.say('Update', 'Why did you pick Kafka? And not RabbitMQ for the order events?', 'interviewer', true);
  h.say('EndOfTurn', 'Why did you pick Kafka? And not RabbitMQ for the order events?', 'interviewer', true);
  assert.deepEqual(h.events, [
    'start t1: Why did you pick Kafka?',
    'cancel t1',
    'start t2: Why did you pick Kafka? And not RabbitMQ for the order events?',
    'show t2',
  ]);
});
