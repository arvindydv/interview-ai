import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMetaLine, metaFilter } from '../src/lib/answerFilter.js';

/** Streams `text` through the filter in small chunks and returns what reached the overlay. */
function run(text: string, size = 7) {
  let out = '';
  let firstAt = -1;
  const f = metaFilter<'fast'>((d) => {
    if (firstAt < 0) firstAt = sent;
    out += d;
  });
  let sent = 0;
  for (let i = 0; i < text.length; i += size) {
    sent = i + size;
    f.push(text.slice(i, i + size), 'fast');
  }
  f.end();
  return { out, firstAt };
}

test('a leading line about the question is dropped', () => {
  for (const meta of [
    'The question is in English, so I answer in English. It\'s a step-by-step order question, so I use the numbered format.',
    'This is a step-by-step question, so I\'ll walk through the order the way Node runs it.',
    'The question is about execution order, so I\'ll go through it in the order Node actually runs them.',
    'It\'s the step-by-step format. The question is in English, so I answer in English.',
    'The question gives me no code, so I\'ll take it as the usual order.',
    'Sure. The question is about the event loop order, so I\'ll go through it step by step.',
  ]) {
    const answer = 'It runs in this order:\n\n1. First the synchronous code.';
    assert.equal(run(`${meta}\n\n${answer}`).out, answer, meta);
  }
});

test('two remark lines in a row are both dropped', () => {
  const answer = '**Event loop order**\n\nFirst the sync code runs.';
  assert.equal(run(`The question is in English, so I answer in English.\nIt's a step-by-step question, so I use numbered steps.\n\n${answer}`).out, answer);
});

test('ordinary answers pass through untouched and start without waiting for the line to end', () => {
  for (const answer of [
    'Sure. So, I\'m Arjun Mehta. I\'m a backend developer with about two years of experience.\n\nRight now I\'m at Zesty Foods.',
    '**Caching**\n\nCaching basically means keeping a copy of data somewhere fast.',
    'It runs in this order:\n\n1. First the synchronous code.',
    'The first thing I\'d do is check the dashboard.',
  ]) {
    const { out, firstAt } = run(answer);
    assert.equal(out, answer);
    if (!/^(it'?s|this is)/i.test(answer)) assert.ok(firstAt <= 28, `${answer.slice(0, 20)}: shown after ${firstAt} chars`);
  }
});

test('a held opening that turns out to be the answer is kept in full', () => {
  for (const answer of [
    'This is a classic one, and the order goes like this:\n\n1. Sync code.',
    'It\'s a good example of the event loop. The sync code runs first.',
    'This is the part where caching helps the most.',
  ]) assert.equal(run(answer).out, answer);
});

test('isMetaLine needs both a mention of the question and a plan', () => {
  assert.ok(isMetaLine('The question is in English, so I answer in English.'));
  assert.ok(!isMetaLine('The question of scale came up later, when orders grew.'));
  assert.ok(!isMetaLine('It\'s a trade-off, so I kept the index small.'));
});
