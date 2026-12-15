// Version policy — EE App Design System REL-1. The SAME file in every app
// (ee-chrome-crm, friend-sweep, Just-Another-Calendar-Tool, manage-household-
// money, ee-budgetblueprint-modelmaker); change it in all of them or none.
//
//   * A build bumps the version only on main (or master). On any other branch,
//     or a detached HEAD, it builds at the current version: work on branches
//     and worktrees never takes a number. After merging into main, run the
//     build there and commit the bump.
//   * The bump is committed in the same commit as the change it was built for.
//   * A deploy never bumps. It ships the committed version, and refuses a side
//     branch, uncommitted changes in what it ships, and a version that was
//     already released from a different commit.
//   * x.y.Z: patch counts builds; BUMP=minor gives x.(y+1).(z+1) and keeps
//     counting; BUMP=major gives (x+1).0.0.
//   * SKIP_VERSION_BUMP=1 (or the build's --no-bump) never bumps, anywhere.

import { execFileSync } from 'node:child_process';

const MAIN_BRANCHES = new Set(['main', 'master']);

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The checked-out branch: '' for a detached HEAD, null when `root` isn't a git checkout. */
export function currentBranch(root) {
  try {
    return git(root, 'branch', '--show-current');
  } catch {
    return null;
  }
}

/** The next version for a bump kind ('patch' | 'minor' | 'major'). */
export function nextVersion(version, bump = 'patch') {
  const [major, minor, patch] = String(version).split('.').map(Number);
  if (![major, minor, patch].every(Number.isInteger)) throw new Error(`Not an x.y.z version: "${version}"`);
  const kind = String(bump || 'patch').toLowerCase();
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.${patch + 1}`;
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`BUMP must be patch, minor or major (got "${bump}")`);
}

/**
 * May a build in `root` bump the version? `{ ok, why }`; `why` says why not.
 * Outside a git checkout (an unpacked release, say) the old rule stands: it may.
 */
export function bumpAllowed(root, env = process.env) {
  if (env.SKIP_VERSION_BUMP) return { ok: false, why: 'SKIP_VERSION_BUMP is set' };
  const branch = currentBranch(root);
  if (branch === null || MAIN_BRANCHES.has(branch)) return { ok: true, why: '' };
  return {
    ok: false,
    why: `on ${branch ? `branch ${branch}` : 'a detached HEAD'}; versions are bumped only on main. ` +
      'Merge into main, then run the build there and commit the bump',
  };
}

/**
 * Why `version` must not be released from `root` (empty list = go ahead).
 *
 * @param {string} root
 * @param {string} version          the committed version about to ship
 * @param {object} [o]
 * @param {string[]} [o.paths]      only these paths must be committed (default: the whole tree)
 */
export function releaseBlockers(root, version, { paths = [] } = {}) {
  let branch, dirty, head, tagged;
  try {
    branch = git(root, 'branch', '--show-current');
    dirty = git(root, 'status', '--porcelain', '--untracked-files=all', '--', ...paths);
    head = git(root, 'rev-parse', 'HEAD');
    tagged = git(root, 'tag', '--list', `v${version}`) ? git(root, 'rev-parse', `v${version}^{commit}`) : null;
  } catch (e) {
    return [`Could not read the git state: ${String(e.stderr || e.message).trim().split('\n')[0]}`];
  }
  const reasons = [];
  if (!MAIN_BRANCHES.has(branch)) reasons.push(`On ${branch ? `branch ${branch}` : 'a detached HEAD'}, not main.`);
  if (dirty) {
    reasons.push(`Uncommitted changes in what ships:\n${dirty.split('\n').map((l) => `        ${l.trim()}`).join('\n')}`);
  }
  if (tagged && tagged !== head) {
    reasons.push(`v${version} was already released from ${tagged.slice(0, 7)}. ` +
      'Run the build on main (it bumps the version) and commit the new version with the change.');
  }
  return reasons;
}
