// The release scripts: they parse, and `npm run deploy` runs the full test
// suite before it builds, packages or uploads anything (the same rule as the
// CRM's deploy). A syntax error in a release script once stopped the CRM's
// nightly deploys for five days without anyone noticing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = join(root, 'scripts');

test('every release script parses', () => {
  for (const name of readdirSync(scripts).filter((n) => n.endsWith('.mjs'))) {
    execFileSync(process.execPath, ['--check', join(scripts, name)], { stdio: 'pipe' });
  }
});

test('deploy runs the whole test suite before it builds anything', () => {
  const src = readFileSync(join(scripts, 'package-extension.mjs'), 'utf8');
  const runsTests = src.indexOf("'--test'");
  const builds = src.indexOf('build({');
  assert.ok(runsTests > 0, 'package-extension.mjs no longer runs the tests');
  assert.ok(builds > 0, 'package-extension.mjs no longer builds');
  assert.ok(runsTests < builds, 'the tests must run before the build, so a failure leaves no version bump');
  assert.match(src, /'test\/\*\*\/\*\.test\.mjs'/, 'the suite must be named by path, not picked up from .claude/worktrees');
});
