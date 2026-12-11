'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const { createPrompter, MASK_CHAR } = require('../src/prompt');

function makeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (on) => {
    input.isRaw = on;
  };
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

function countMasks(text) {
  return text.split(MASK_CHAR).length - 1;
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

test('askSecret shows one mask per typed character and never the value', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Private key: ');
  tty.input.write('abcdef\n');
  assert.equal(await pending, 'abcdef');
  assert.match(tty.text(), /Private key: /);
  assert.equal(countMasks(tty.text()), 6, 'one mask per typed character');
  assert.doesNotMatch(tty.text(), /abcdef/);
  prompter.close();
});

test('askSecret shows masks for pasted text so the user sees it registered', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Webhook URL: ');
  const url = 'https://chat.example.invalid/v1/spaces/X?key=abc&token=def';
  tty.input.write(`${url}\r`);
  assert.equal(await pending, url);
  assert.equal(countMasks(tty.text()), url.length);
  assert.doesNotMatch(tty.text(), /token=def/);
  prompter.close();
});

test('askSecret backspace removes the last character and the mask', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Secret: ');
  tty.input.write('abc');
  tty.input.write('\u007f'); // backspace
  tty.input.write('d\r');
  assert.equal(await pending, 'abd');
  assert.match(tty.text(), /\u0008 \u0008/, 'backspace erases the previous mask on screen');
  assert.doesNotMatch(tty.text(), /abc|abd/);
  prompter.close();
});

test('askSecret ignores arrow-key escape sequences', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Secret: ');
  tty.input.write('ab\u001b[Dc\r');
  assert.equal(await pending, 'abc');
  assert.equal(countMasks(tty.text()), 3);
  prompter.close();
});

test('askSecret rejects on Ctrl+C and restores the terminal mode', async () => {
  const tty = makeTty();
  const prompter = createPrompter({ input: tty.input, output: tty.output });
  const pending = prompter.askSecret('Secret: ');
  assert.equal(tty.input.isRaw, true, 'raw mode is enabled while reading');
  tty.input.write('ab\u0003');
  await assert.rejects(pending, /cancelled/);
  assert.equal(tty.input.isRaw, false, 'raw mode restored after cancel');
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
