// Cache-busting: every page's own scripts and stylesheet carry ?v=<hash of the file> (tools/stamp-assets.js), so an
// update can't leave returning visitors on old copies. Fails when a file changed but its stamp wasn't updated.
// Run with: node tests/assets.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PAGES, stampPage } = require('../tools/stamp-assets.js');

const ROOT = path.join(__dirname, '..');
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`ok  ${name}`); };

for (const page of PAGES) {
  const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
  test(`${page}: every local script and stylesheet is stamped with its current hash`, () => {
    const { stale } = stampPage(html);
    assert.deepStrictEqual(stale, [], `stale: ${stale.join(', ')}; run: node tools/stamp-assets.js`);
  });
  test(`${page}: no local script or stylesheet is left unstamped`, () => {
    const loose = [...html.matchAll(/(?:<script src="|<link rel="stylesheet" href=")([^"]+)"/g)].map(m => m[1])
      .filter(src => !/^https?:/.test(src) && !/\?v=[0-9a-f]{10}$/.test(src));
    assert.deepStrictEqual(loose, []);
  });
}

console.log(`\n${passed} tests passed`);
