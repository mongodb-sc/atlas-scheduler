'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const { createPrompter } = require('../src/prompt');

function makeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  let captured = '';
  const output = new Writable({
    write(chunk, encoding, callback) {
      captured += chunk.toString();
      callback();
    }
  });
  output.isTTY = true;
  return { input, output, text: () => captured };
}

test('ask echoes what is typed (visible prompt)', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.ask('Visible: ');
  tty.input.write('hello-visible\n');
  assert.equal(await pending, 'hello-visible');
  assert.match(tty.text(), /hello-visible/);
  prompter.close();
});

test('askSecret returns the typed value but never echoes it to the terminal', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Private key: ');
  tty.input.write('super-secret-value-123\n');
  assert.equal(await pending, 'super-secret-value-123');
  assert.match(tty.text(), /Private key: /);
  assert.doesNotMatch(tty.text(), /super-secret-value-123/);
  prompter.close();
});

test('askSecret keeps the terminal usable for the next visible prompt', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const secret = prompter.askSecret('Secret: ');
  tty.input.write('hidden-token\n');
  assert.equal(await secret, 'hidden-token');
  const visible = prompter.ask('Visible again: ');
  tty.input.write('shown-after\n');
  assert.equal(await visible, 'shown-after');
  assert.match(tty.text(), /shown-after/);
  assert.doesNotMatch(tty.text(), /hidden-token/);
  prompter.close();
});

test('askSecret works with non-interactive (piped) input', async () => {
  const input = new PassThrough();
  let captured = '';
  const output = new Writable({
    write(chunk, encoding, callback) {
      captured += chunk.toString();
      callback();
    }
  });
  const prompter = createPrompter({ input, output });
  const pending = prompter.askSecret('Webhook URL: ');
  input.write('https://example.invalid/hook\n');
  assert.equal(await pending, 'https://example.invalid/hook');
  assert.doesNotMatch(captured, /example\.invalid/);
  prompter.close();
});
