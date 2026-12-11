'use strict';

const readline = require('node:readline/promises');

const MASK_CHAR = '•';

/**
 * Reads one line from a real terminal in raw mode.
 *
 * - mask=false: characters are echoed as typed (normal prompts).
 * - mask=true: each typed or pasted character is shown as "•", so the user can see that
 *   input registered without the secret itself being displayed.
 * - Backspace removes the last character, Enter submits, Ctrl+C cancels.
 * - Arrow keys and other escape sequences are ignored.
 */
function readTtyLine(input, output, { prompt, mask }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let done = false;
    const wasRaw = Boolean(input.isRaw);
    const setRaw = (on) => {
      if (typeof input.setRawMode === 'function') input.setRawMode(on);
    };

    const cleanup = () => {
      input.removeListener('data', onData);
      setRaw(wasRaw);
      input.pause();
    };

    const finish = (err, value) => {
      if (done) return;
      done = true;
      cleanup();
      output.write('\n');
      if (err) reject(err);
      else resolve(value);
    };

    const onData = (chunk) => {
      const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (let i = 0; i < str.length && !done; i++) {
        const ch = str[i];

        if (ch === '\u001b') {
          // Skip escape sequences such as arrow keys: ESC [ ... <final byte>
          const next = str[i + 1];
          if (next === '[' || next === 'O') {
            i += 2;
            while (i < str.length && !(str.charCodeAt(i) >= 0x40 && str.charCodeAt(i) <= 0x7e)) i++;
          } else {
            i += 1;
          }
          continue;
        }

        if (ch === '\r' || ch === '\n') {
          finish(null, buffer);
          return;
        }

        if (ch === '\u0003') {
          finish(new Error('Input cancelled (Ctrl+C).'));
          return;
        }

        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }

        if (ch < ' ') continue; // other control characters

        buffer += ch;
        output.write(mask ? MASK_CHAR : ch);
      }
    };

    output.write(prompt);
    setRaw(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
  });
}

/**
 * Interactive prompter used by the installer, upgrader, and grant script.
 *
 * - ask(question): visible prompt for non-sensitive answers.
 * - askSecret(question): hidden-value prompt for API keys, client secrets, and webhook
 *   URLs (which embed tokens). Every character is shown as "•" so input is visibly registered.
 *
 * In a real terminal the line is read in raw mode. For piped or non-interactive input the
 * readline interface is used instead (nothing is echoed there anyway).
 */
function createPrompter({ input, output }) {
  if (input.isTTY) {
    return {
      ask(question) {
        return readTtyLine(input, output, { prompt: question, mask: false });
      },
      askSecret(question) {
        return readTtyLine(input, output, { prompt: question, mask: true });
      },
      close() {
        input.pause();
      }
    };
  }

  const rl = readline.createInterface({ input, output, terminal: false });
  return {
    ask(question) {
      return rl.question(question);
    },
    askSecret(question) {
      return rl.question(question);
    },
    close() {
      rl.close();
    }
  };
}

module.exports = { createPrompter, MASK_CHAR };
