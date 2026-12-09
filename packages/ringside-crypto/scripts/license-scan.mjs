// License scan of package-lock.json: every installed package (dev included) must carry an
// allow-listed permissive license, and nothing from @arcium-hq may appear.
import { readFileSync, existsSync } from 'node:fs';
const ALLOW = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD']);
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
let bad = 0;
const rows = [];
for (const [path, meta] of Object.entries(lock.packages)) {
  if (path === '') continue;
  const name = path.replace(/^.*node_modules\//, '');
  let license = meta.license;
  const pj = new URL(`../${path}/package.json`, import.meta.url);
  if (!license && existsSync(pj)) license = JSON.parse(readFileSync(pj, 'utf8')).license;
  const ok = typeof license === 'string' && ALLOW.has(license) && !name.startsWith('@arcium-hq/');
  if (!ok) bad++;
  rows.push(`${ok ? 'ok  ' : 'FAIL'} ${name}@${meta.version} ${license ?? '(none)'}${meta.dev ? ' [dev]' : ''}`);
}
console.log(rows.join('\n'));
const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).license;
console.log(`package license: ${own}`);
if (own !== 'Apache-2.0') bad++;
console.log(bad ? `license scan FAILED (${bad})` : `license scan passed: ${rows.length} packages, no GPL/LGPL/AGPL, no @arcium-hq`);
process.exit(bad ? 1 : 0);
