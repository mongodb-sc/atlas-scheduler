'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const { RUNTIME_FUNCTIONS } = require('../src/provisioning');
const FUNCTIONS = RUNTIME_FUNCTIONS;
const MAX_CHARS = 100000; // App Services limit on function source length

describe('built App Services function bundles', () => {
  it('stays under the 100,000-character App Services source limit', () => {
    for (const name of FUNCTIONS) {
      const src = fs.readFileSync(path.join(root, 'atlas-app', 'functions', `${name}.js`), 'utf8');
      assert.ok(src.length <= MAX_CHARS, `${name} is ${src.length} chars (limit ${MAX_CHARS}); run npm run build`);
    }
  });

  it('parses as valid JavaScript and is stamped with the package version', () => {
    for (const name of FUNCTIONS) {
      const src = fs.readFileSync(path.join(root, 'atlas-app', 'functions', `${name}.js`), 'utf8');
      assert.doesNotThrow(() => new vm.Script(src, { filename: `${name}.js` }), `${name} has a syntax error`);
      if (name === 'runScheduler') {
        assert.match(src, new RegExp(`SCHEDULER_BUNDLE_VERSION = "${pkg.version.replace(/\./g, '\\.')}"`));
      }
    }
  });

  it('does not contain multi-line template literals in src/ (compaction would alter them)', () => {
    const srcDir = path.join(root, 'src');
    for (const f of fs.readdirSync(srcDir).filter((x) => x.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(srcDir, f), 'utf8');
      let inside = false;
      for (const ch of text) {
        if (ch === '`') inside = !inside;
        if (ch === '\n' && inside) assert.fail(`${f} has a multi-line template literal`);
      }
    }
  });
});
