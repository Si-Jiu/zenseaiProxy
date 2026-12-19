import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PromptError, buildPrompt } from '../src/prompt.ts';

test('single user string message passes through verbatim', () => {
  assert.equal(buildPrompt([{ role: 'user', content: '  hello  world  ' }]), '  hello  world  ');
});

test('serializes multi-turn conversation with role labels', () => {
  const out = buildPrompt([
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello!' },
    { role: 'user', content: 'How are you?' },
  ]);
  assert.equal(out, 'System: You are terse.\n\nUser: Hi\n\nAssistant: Hello!\n\nUser: How are you?');
});

test('developer role maps to System', () => {
  const out = buildPrompt([
    { role: 'developer', content: 'Be careful.' },
    { role: 'user', content: 'Q' },
  ]);
  assert.equal(out, 'System: Be careful.\n\nUser: Q');
});

test('array content parts are joined with newlines', () => {
  const out = buildPrompt([
    { role: 'user', content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] },
  ]);
  assert.equal(out, 'line1\nline2');
});

test('assistant message with null content is skipped in multi-turn serialization', () => {
  const out = buildPrompt([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: null },
    { role: 'user', content: 'b' },
  ]);
  assert.equal(out, 'User: a\n\nUser: b');
});

test('rejects non-array, empty array, and non-object messages', () => {
  assert.throws(() => buildPrompt('hi'), PromptError);
  assert.throws(() => buildPrompt([]), PromptError);
  assert.throws(() => buildPrompt(['hi']), PromptError);
  assert.throws(() => buildPrompt([{ role: 'user', content: 42 }]), PromptError);
});

test('rejects unsupported roles and non-text content parts', () => {
  assert.throws(() => buildPrompt([{ role: 'tool', content: 'x' }]), PromptError);
  assert.throws(() => buildPrompt([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }]), PromptError);
  assert.throws(() => buildPrompt([{ role: 'user', content: [null] }]), PromptError);
});
