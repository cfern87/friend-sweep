// The shared version policy (scripts/version-policy.mjs, design system REL-1).
// The same tests run in every app that carries that file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bumpAllowed, nextVersion, releaseBlockers } from '../scripts/version-policy.mjs';

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, stdio: 'ignore' });
}

/** A throwaway repo on main with one commit; removed after `fn`. */
function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), 'version-policy-'));
  try {
    git(root, 'init', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{ "version": "1.0.0" }\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'first');
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('version policy: patch counts builds, minor keeps counting, major starts over', () => {
  assert.equal(nextVersion('1.2.3'), '1.2.4');
  assert.equal(nextVersion('1.2.3', 'minor'), '1.3.4');
  assert.equal(nextVersion('1.2.3', 'major'), '2.0.0');
  assert.throws(() => nextVersion('1.2.3', 'huge'), /BUMP/);
});

test('version policy: a build bumps only on main', () => {
  withRepo((root) => {
    assert.equal(bumpAllowed(root, {}).ok, true);
    assert.equal(bumpAllowed(root, { SKIP_VERSION_BUMP: '1' }).ok, false);
    git(root, 'switch', '-c', 'feature');
    const off = bumpAllowed(root, {});
    assert.equal(off.ok, false);
    assert.match(off.why, /branch feature/);
    git(root, 'switch', '--detach');
    assert.match(bumpAllowed(root, {}).why, /detached HEAD/);
  });
});

test('version policy: a release needs main, committed files, and a version not released elsewhere', () => {
  withRepo((root) => {
    assert.deepEqual(releaseBlockers(root, '1.0.0'), []);
    git(root, 'tag', '-a', 'v1.0.0', '-m', 'r');
    assert.deepEqual(releaseBlockers(root, '1.0.0'), [], 'the commit it was released from may ship it again');
    writeFileSync(join(root, 'code.js'), '1');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'change without a bump');
    assert.match(releaseBlockers(root, '1.0.0').join('\n'), /already released/);
    assert.deepEqual(releaseBlockers(root, '1.0.1'), []);
    writeFileSync(join(root, 'code.js'), '2');
    writeFileSync(join(root, 'notes.md'), 'x');
    assert.match(releaseBlockers(root, '1.0.1').join('\n'), /Uncommitted[\s\S]*code\.js/);
    assert.deepEqual(releaseBlockers(root, '1.0.1', { paths: ['docs'] }), [], 'only the paths that ship count');
    git(root, 'stash', '-u');
    git(root, 'switch', '-c', 'feature');
    assert.match(releaseBlockers(root, '1.0.1').join('\n'), /branch feature, not main/);
  });
});
