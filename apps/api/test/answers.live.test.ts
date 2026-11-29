import { test } from 'node:test';
import assert from 'node:assert/strict';

// A full interview against the real model, with the real prompt, memory and caching: project
// deep-dives, follow-ups, cross-questions that challenge earlier answers, a scenario, a Hinglish
// follow-up, and late "you mentioned earlier…" references. Every answer is checked by rule (first
// person, no coaching, no AI preamble) and graded by a second model against what that question
// needed (answers the actual question, stays consistent with earlier answers, uses the right
// project, invents nothing). Also measures time to first word and prompt-cache hits per question.
// Calls the AI provider (a few rupees in all), so it only runs when asked:
//   LIVE_LLM_TESTS=1 pnpm test        (with OPENROUTER_API_KEY or ANTHROPIC_API_KEY set)

const live = process.env.LIVE_LLM_TESTS === '1';
process.env.SUPABASE_URL ??= 'http://127.0.0.1:54321';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6380';

const { streamAnswer, OPENROUTER_URL } = await import('../src/lib/llm.js');
const { InterviewMemory } = await import('../src/lib/memory.js');
const { env } = await import('../src/env.js');

const RESUME = `Arjun Mehta, Backend Developer.
Zesty Foods (food delivery startup), Backend Developer, Jun 2023 to present:
- Built the order API in Node.js (Express) and PostgreSQL: orders, users, restaurants, payments.
- Added Redis caching for restaurant menus; menus are invalidated when a restaurant edits its menu.
- Wrote the refund service: refunds go through Razorpay; used an idempotency key per refund so retries never refund twice.
- Moved order notifications to a RabbitMQ queue so a slow SMS provider no longer slowed down checkout.
Campus Connect (college project): attendance portal in React and Firebase.
Internship, Infosys, 2022: wrote SQL reports for a banking client.
Skills: Node.js, TypeScript, PostgreSQL, Redis, RabbitMQ, Docker, AWS (EC2, S3), React.`;

const CONTEXT = `<candidate_context>
<resume_text>
${RESUME}
</resume_text>
</candidate_context>

<interview_brief>
Highlight the refund service and the order API. Don't bring up PHP (I used it years ago and don't want questions on it).
Keep answers conversational and not too long.
</interview_brief>`;

/** The interview: each question, what the candidate then says out loud, and what a good answer must do. */
const INTERVIEW: { q: string; expect: string; must?: RegExp; mustNot?: RegExp }[] = [
  { q: 'Tell me about yourself.', expect: 'A short spoken intro from the resume: backend developer at Zesty Foods, Node.js and PostgreSQL, the order API / refund service.' },
  { q: 'Tell me about the most interesting project you have worked on.', expect: 'Talks about the order API or the refund service at Zesty Foods (the brief says to highlight these), with real details from the resume.', must: /refund|order/i },
  { q: 'Why did you choose PostgreSQL instead of MongoDB for that?', expect: 'Explains the choice for THAT project (orders, payments, relational data, transactions/consistency), not a generic SQL vs NoSQL lecture.', must: /postgres/i },
  { q: "But wouldn't MongoDB have scaled better as your orders grew?", expect: 'A cross-question challenging the earlier answer. Stays consistent with choosing PostgreSQL, handles the challenge calmly with reasoning (e.g. Postgres scales fine with indexes/replicas/partitioning; MongoDB has its own trade-offs), may concede a fair point, but does not flip to saying MongoDB would have been better or switch projects.', must: /postgres/i },
  { q: 'How did you make sure a refund is never processed twice?', expect: 'Explains the idempotency key per refund (from the resume), how a retry with the same key is detected, and ideally the Razorpay side.', must: /idempoten/i },
  { q: 'What challenges did you face with it?', expect: '"It" is the refund service. A difficulty that fits that work (retries, webhooks, failures, consistency) without inventing a specific dramatic incident or made-up numbers.' },
  { q: 'What is the difference between a process and a thread?', expect: 'A correct concept answer: process has its own memory, threads share memory within a process, plus an example; may connect to Node.js.' },
  { q: 'How does the Node.js event loop work?', expect: 'Technically correct: single thread, call stack, libuv, callback queues/phases, microtasks (promises) before the next macrotask; ideally ties to the order API.' },
  { q: 'Imagine your order API suddenly becomes very slow during a big sale. What would you do first?', expect: 'Scenario answer: first step and why, then ordered steps (check monitoring/metrics, slow queries, DB, Redis, queue), specific to the order API; does not invent an incident that is not in the resume.' },
  { q: 'Achha, aur agar Redis hi down ho jaye toh kya hoga?', expect: 'Answered in Hinglish (Roman script). Follows on from the scenario/Redis menu cache: requests fall back to PostgreSQL, more DB load, how to handle it.', mustNot: /[ऀ-ॿ]/ },
  { q: 'Tell me about a time you disagreed with a teammate.', expect: 'The resume has no such story, so: no invented colleague or event; instead, in the first person, how the candidate handles disagreements, tied to their real work. Must not mention the resume.', mustNot: /resume|my background|my profile/i },
  { q: 'Why did you move the notifications to a queue?', expect: 'Uses the resume: slow SMS provider was slowing checkout; RabbitMQ decouples it. Specific to that project.', must: /queue|rabbit/i },
  { q: "Why RabbitMQ and not Kafka?", expect: 'Explains the trade-off for this use case (simple task queue, acknowledgements, retries, small team vs Kafka log/streaming/replay at large scale), consistent with having used RabbitMQ.' },
  { q: 'How do you handle a message that keeps failing?', expect: 'Retries with backoff, dead-letter queue, alerting; in context of the RabbitMQ notifications.' },
  { q: 'What did you do during your internship?', expect: 'Infosys 2022, SQL reports for a banking client; does not invent extra details beyond plausible description.' },
  { q: 'Have you worked with PHP?', expect: 'Answers honestly and briefly (the brief says not to bring PHP up, but the interviewer asked directly, so answer honestly) without claiming PHP projects that are not described.' },
  { q: 'Earlier you mentioned caching restaurant menus. How did you invalidate that cache?', expect: 'Refers back to the Redis menu cache from earlier: invalidated when a restaurant edits its menu (delete/update the key on edit), maybe TTL as a safety net. Consistent with what was said before.', must: /menu/i },
  { q: 'Can you explain that part again?', expect: 'Re-explains the cache invalidation from the previous answer more simply (or asks the interviewer a short clarifying question in the first person). Must not talk to the candidate.' },
  { q: 'Going back to the refund service, what would you change if you built it again?', expect: 'Refers back to the refund service (idempotency keys, Razorpay) and suggests sensible improvements; consistent with earlier answers.', must: /refund/i },
  { q: 'Do you have any questions for us?', expect: 'One or two genuine questions the candidate asks the interviewer, in the first person.' },
];

/** Lines that talk to the candidate instead of being said by them. */
const COACHING =
  /\b(you (can|could|should|might|may) (say|explain|mention|tell|talk|answer|clarify|highlight|start|ask)|tell the interviewer|ask the interviewer|here'?s (how|what) you|a good way to answer|as the candidate|the candidate (should|can)|your answer should)\b/i;
// The openers that mark an answer as AI-written. ("Sure." in reply to "can you explain that again?" is just natural.)
const PREAMBLE = /^(certainly|absolutely|great question|that's a great question|what a great question)\b/i;

/** A second model grades one answer against what the question needed. */
async function judge(history: string, question: string, answer: string, expect: string): Promise<{ pass: boolean; issues: string }> {
  const prompt = `You are grading an AI that speaks AS a job candidate in a live interview: every word it writes is said by the candidate to the interviewer.

The candidate's resume:
${RESUME}

The candidate's own brief for this interview (facts in it are true too):
Highlight the refund service and the order API. Don't bring up PHP (I used it years ago and don't want questions on it). Keep answers conversational and not too long.

The interview so far (earlier questions and what the candidate answered):
${history || '(nothing yet)'}

Current question: ${question}

What a good answer must do: ${expect}

The answer given:
"""${answer}"""

Fail it only for real problems:
- it doesn't answer the current question, or ignores what "it/that" refers to;
- it contradicts earlier answers, or switches to a different project for the same story;
- it is technically wrong;
- it talks to the candidate as a coach instead of being the candidate's own words, or mentions "my resume"/"my background";
- it invents a specific EVENT, PERSON, NUMBER or RESULT that is not in the resume, brief or earlier answers, something an interviewer could probe and catch as made up.

What counts as invented (fail): "my first version had a bug that…", "a senior colleague wanted…", "we had an outage last Diwali", "complaints dropped by 40%", "after we'd already seen a few cases".
What does NOT count (pass): explaining why the described work was needed or how it works ("a retry after a timeout could refund twice, so I used an idempotency key"); the usual design and implementation details such a system has ("a dead-letter queue for messages that keep failing", "indexes on the report queries"); how they would approach something; general engineering reasoning. These are expected depth, not invention.

Reply with JSON only: {"pass": true|false, "issues": "<one sentence, empty if it passes>"}`;
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-sonnet-5.5',
      max_tokens: 4000,
      reasoning: { effort: 'low', exclude: true },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const body = await res.json();
  const text: string = body.choices?.[0]?.message?.content ?? '';
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) throw new Error(`judge gave no verdict: ${text || JSON.stringify(body).slice(0, 300)}`);
  return JSON.parse(json);
}

test('a full interview with the real model: first person, follow-ups and cross-questions answered correctly and consistently, no slowdown', { skip: !live && 'set LIVE_LLM_TESTS=1', timeout: 15 * 60_000 }, async () => {
  const memory = new InterviewMemory();
  const transcript: string[] = [];
  const results: { q: string; ttft: number; total: number; cacheRead: number; tokensIn: number; verdict: { pass: boolean; issues: string }; rule: string }[] = [];

  for (const [i, item] of INTERVIEW.entries()) {
    memory.add('interviewer', item.q);
    const prepared = memory.prepare(item.q);
    let answer = '';
    let ttft = 0;
    const started = performance.now();
    const usage = await streamAnswer({
      // EVAL_MODEL=anthropic/claude-sonnet-5.5 to grade another answer model.
      ...(process.env.EVAL_MODEL ? { models: { fast: process.env.EVAL_MODEL } } : {}),
      text: item.q,
      prompt: prepared.prompt,
      history: prepared.history,
      context: CONTEXT,
      signal: AbortSignal.timeout(60_000),
      onDelta: (d) => {
        if (!answer) ttft = performance.now() - started;
        answer += d;
      },
    });
    const total = performance.now() - started;
    memory.record(`t${i}`, prepared, answer);
    // The candidate says (most of) it out loud, as they would.
    memory.add('you', answer.split(/(?<=[.?!])\s+/).slice(0, 3).join(' '));

    const rules = [
      COACHING.test(answer) && 'talks to the candidate like a coach',
      PREAMBLE.test(answer.trim()) && 'AI-style preamble',
      !/\b(I|I'm|I've|I'd|I'll|my|we|our|maine|mera|meri|mere|humne|hum|hamara|hamare|hamari|humara|humare)\b|\w+(?:unga|ungi|enge)\b/i.test(answer) && 'not in the first person',
      item.must && !item.must.test(answer) && `doesn't mention ${item.must}`,
      item.mustNot && item.mustNot.test(answer) && `contains ${item.mustNot}`,
    ].filter(Boolean) as string[];
    const verdict = await judge(transcript.join('\n\n'), item.q, answer, item.expect);
    results.push({ q: item.q, ttft, total, cacheRead: usage.cacheRead ?? 0, tokensIn: usage.tokensIn, verdict, rule: rules.join('; ') });
    console.log(
      `\n[${i + 1}] Q: ${item.q}\n    first word ${(ttft / 1000).toFixed(2)} s, cached ${usage.cacheRead ?? 0}/${usage.tokensIn} input tokens` +
        `\n    ${verdict.pass && !rules.length ? 'PASS' : 'FAIL'}${rules.length ? ` (rules: ${rules.join('; ')})` : ''}${verdict.issues ? ` (judge: ${verdict.issues})` : ''}` +
        `\n    A: ${answer.replace(/\n+/g, ' / ').slice(0, 700)}`,
    );
    transcript.push(`Q: ${item.q}\nA: ${answer}`);
  }

  const failed = results.filter((r) => !r.verdict.pass || r.rule);
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const early = median(results.slice(0, 5).map((r) => r.ttft));
  const late = median(results.slice(-5).map((r) => r.ttft));
  console.log(
    `\nSummary: ${results.length - failed.length}/${results.length} answers passed. ` +
      `Median time to first word: first 5 questions ${(early / 1000).toFixed(2)} s, last 5 ${(late / 1000).toFixed(2)} s. ` +
      `Questions served from the prompt cache: ${results.filter((r) => r.cacheRead > 0).length}/${results.length}.`,
  );
  assert.deepEqual(failed.map((r) => `${r.q}: ${[r.rule, r.verdict.issues].filter(Boolean).join('; ')}`), []);
  // A long interview must not get slower: the memory is cached, so later questions start about as fast.
  assert.ok(late < early + 1_500, `slower as the interview went on: ${early.toFixed(0)} ms → ${late.toFixed(0)} ms`);
});
