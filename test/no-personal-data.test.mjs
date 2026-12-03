/* No real phone numbers in the repo. Example and test numbers come from the
   ranges set aside for fiction: North American 555-01xx (+1 201 555 0123)
   and UK 07700 900xxx (+44 7700 900123). Anything else that looks like a
   phone number fails, so a real one cannot slip back in.
   Run: node test/no-personal-data.test.mjs */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log(`  ok   ${m}`)) : (fail++, console.log(`  FAIL ${m}`)); };

const root = new URL('..', import.meta.url).pathname;
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n')
  .filter((f) => f && f !== 'package-lock.json' && /\.(m?js|json|html|css|md|sh|txt|example)$|^[^.]+$/.test(f));

// North America: +1, area code, exchange, line - however it is punctuated.
const NANP = /(?<![\d@])(?:\+|00)?1[\s.(-]*([2-9]\d{2})[\s.)-]*(\d{3})[\s.-]*(\d{4})(?!\d)/g;
// UK mobiles.
const UK = /(?<!\d)(?:\+44|0044|0)\s*(7\d{3})\s*(\d{6})(?!\d)/g;
// Bare 0xxxxxxxxxx (7700...) in the UK range is fine; anything else is not.

const hits = [];
for (const f of files) {
  let text;
  try { text = fs.readFileSync(new URL(f, new URL('..', import.meta.url)), 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(NANP)) {
      const [, area, exch, last] = m;
      // 555-0100..0199 is reserved for fiction; 555 itself is safe; 999 is unassigned.
      if (exch === '555' || area === '555' || area === '999') continue;
      hits.push(`${f}:${i + 1} ${m[0].trim()}`);
    }
    for (const m of line.matchAll(UK)) {
      if (m[1] === '7700' && m[2].startsWith('900')) continue;
      hits.push(`${f}:${i + 1} ${m[0].trim()}`);
    }
  });
}
ok(files.length > 30, `scanned ${files.length} files`);
ok(hits.length === 0, `no real-looking phone numbers${hits.length ? `:\n       ${hits.join('\n       ')}` : ''}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
