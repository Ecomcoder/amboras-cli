#!/usr/bin/env node
// Prints the version the release workflow publishes for the current commit.
//
//   - the commit already carries a v*.*.* tag (a release being run again): that version;
//   - package.json's version is above every tag (a new minor or major line, set in the pull request):
//     package.json's version;
//   - otherwise: the highest tag with its patch number raised by one.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const RELEASE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const parse = (v) => RELEASE.exec(v.trim())?.slice(1).map(Number);
export const above = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

/** `tags`: every tag of the repository; `here`: the tags on this commit; `declared`: package.json's version. */
export function nextVersion(tags, here, declared) {
  const highest = (list) => list.map(parse).filter(Boolean).sort((a, b) => (above(a, b) ? 1 : above(b, a) ? -1 : 0)).pop();
  const again = highest(here);
  if (again) return again.join('.');
  const want = parse(declared);
  if (!want) throw new Error(`package.json version "${declared}" is not a release version (1.2.3)`);
  const last = highest(tags);
  if (!last || above(want, last)) return want.join('.');
  return [last[0], last[1], last[2] + 1].join('.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
  const declared = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  console.log(nextVersion(git('tag', '--list', 'v*'), git('tag', '--points-at', 'HEAD', '--list', 'v*'), declared));
}
