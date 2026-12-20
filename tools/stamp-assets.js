/* Cache-busting for the site: every page loads its own scripts and stylesheet as file.js?v=<hash of the file>, so
   when a file changes its URL changes too, and returning visitors can't be served an old copy from their cache.
   Usage: node tools/stamp-assets.js          rewrites the ?v= stamps in every page (run it after changing any script or style)
          node tools/stamp-assets.js --check  only reports stale stamps (exit 1 if any); tests/assets.test.js does the same.
   Only <script src="..."> and <link rel="stylesheet" href="..."> pointing at files in this folder are stamped. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PAGES = ['index.html', 'bot.html', 'lab.html', 'review.html', 'about.html'];
const ASSET = /(<script src="|<link rel="stylesheet" href=")([^"?:]+)(\?v=[^"]*)?"/g;

// Line endings are ignored, so a Windows checkout (CRLF) and a fresh clone elsewhere (LF) give the same stamps.
const hashOf = file => crypto.createHash('sha256')
  .update(fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 10);

// The page with every local asset stamped with its current hash, and the assets whose stamp was missing or old.
function stampPage(html) {
  const stale = [];
  const out = html.replace(ASSET, (all, open, file, stamp) => {
    const want = `?v=${hashOf(file)}`;
    if (stamp !== want) stale.push(file);
    return `${open}${file}${want}"`;
  });
  return { html: out, stale };
}

function main(check) {
  let bad = 0;
  for (const page of PAGES) {
    const p = path.join(ROOT, page);
    const { html, stale } = stampPage(fs.readFileSync(p, 'utf8'));
    if (!stale.length) continue;
    bad += stale.length;
    if (check) console.log(`${page}: stale ${stale.join(', ')}`);
    else { fs.writeFileSync(p, html); console.log(`${page}: stamped ${stale.join(', ')}`); }
  }
  if (check && bad) { console.log('Run: node tools/stamp-assets.js'); process.exit(1); }
  if (!bad) console.log('All stamps up to date.');
}

module.exports = { PAGES, stampPage };
if (require.main === module) main(process.argv.includes('--check'));
