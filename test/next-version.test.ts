import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script, no types
import { nextVersion } from '../scripts/next-version.mjs';

describe('the version a merge to main is released as', () => {
  it('is the highest tag with its patch raised by one', () => {
    expect(nextVersion(['v0.1.0', 'v0.1.1'], [], '0.1.1')).toBe('0.1.2');
    expect(nextVersion(['v0.1.9', 'v0.1.10', 'v0.1.2'], [], '0.1.0')).toBe('0.1.11'); // numeric, not text, order
    expect(nextVersion(['v0.1.1', 'not-a-version', 'v1.0', 'v0.1.2-beta.1'], [], '0.1.0')).toBe('0.1.2');
  });
  it('is package.json\'s version when that is above every tag (a new minor or major line)', () => {
    expect(nextVersion(['v0.1.7'], [], '0.2.0')).toBe('0.2.0');
    expect(nextVersion(['v0.1.7'], [], '1.0.0')).toBe('1.0.0');
    expect(nextVersion([], [], '0.1.0')).toBe('0.1.0');
  });
  it('is the same version again when this commit is already tagged (a release run again)', () => {
    expect(nextVersion(['v0.1.1', 'v0.1.2', 'v0.1.3'], ['v0.1.2'], '0.1.0')).toBe('0.1.2');
  });
  it('refuses a package.json version that is not a release version', () => {
    expect(() => nextVersion(['v0.1.1'], [], '0.2.0-dev')).toThrow(/not a release version/);
  });
});
