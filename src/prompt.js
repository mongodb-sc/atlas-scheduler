'use strict';

const readline = require('node:readline/promises');
const { Writable } = require('node:stream');

/**
 * Interactive prompter used by the installer, upgrader, and grant script.
 *
 * - ask(question): visible prompt for non-sensitive answers.
 * - askSecret(question): hidden prompt (nothing typed is echoed to the terminal),
 *   used for API keys, client secrets, and webhook URLs (which embed tokens).
 *
 * Echo is suppressed by muting the output stream that readline writes to while
 * the secret is being typed. The prompt label itself is still shown.
 */
function createPrompter({ input, output }) {
  let muted = false;

  const sink = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) output.write(chunk, encoding);
      callback();
    }
  });

  const rl = readline.createInterface({
    input,
    output: sink,
    terminal: Boolean(input.isTTY)
  });

  return {
    ask(question) {
      return rl.question(question);
    },
    async askSecret(question) {
      output.write(question);
      muted = true;
      try {
        return await rl.question('');
      } finally {
        muted = false;
        output.write('\n');
      }
    },
    close() {
      rl.close();
    }
  };
}

module.exports = { createPrompter };
