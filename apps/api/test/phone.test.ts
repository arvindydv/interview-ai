import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findResumePhone, normalizePhone } from '@parakeet/shared';

test('phone numbers are stored in international form, however they were typed', () => {
  for (const p of ['+919876543210', '+91 98765 43210', ' +91-98765-43210 ', '0091 9876543210']) {
    assert.equal(normalizePhone(p), '+919876543210', p);
  }
  assert.equal(normalizePhone('+1 (415) 555-0132'), '+14155550132');
});

test('incomplete or ambiguous numbers are refused', () => {
  for (const p of ['', '+91 ', '9876543210', '+91 98765 4321', '+91 98765 432101', '+91 1234567890', '+1 415', '+91 98765abcde']) {
    assert.equal(normalizePhone(p), null, p);
  }
});

test('finds the phone number in a resume', () => {
  const cases: [string, string | null][] = [
    ['PRIYA SHARMA\nBengaluru | +91 98765 43210 | priya@example.com', '+919876543210'],
    ['Mobile: 9876543210', '+919876543210'],
    ['Ph:-98765-43210', '+919876543210'],
    ['Phone: 09876543210', '+919876543210'],
    ['(+91) 9876543210', '+919876543210'],
    ['+91\u00a098765\u201343210', '+919876543210'],
    ['9876543210 / 9123456780', '+919876543210'],
    ['+1 (415) 555-0132 2019 - 2023', '+14155550132'],
    ['+44 20 7123 4567', '+442071234567'],
    ['linkedin.com/in/priya-9123456780 | 98765 43210', '+919876543210'],
    ['9123456780@gmail.com, 9876543210', '+919876543210'],
    // A number from a US resume without its country code must not become an Indian one.
    ['(650) 555-0132', null],
    ['650-555-0132', null],
    ['Aadhaar 9876 5432 1012', null],
    ['Experience 2019-2023, revenue 9800000, GPA 8.91', null],
    ['Priya Sharma\nReferences\nMr Rao, 9876543210', null],
    ['', null],
  ];
  for (const [text, want] of cases) assert.equal(findResumePhone(text), want, text);
});
