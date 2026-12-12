import assert from 'node:assert/strict';
import { test } from 'node:test';
import manifest from '../../package.json' with { type: 'json' };
import { version } from '../../src/version.ts';

test('reports the version declared in package.json', () => {
  assert.equal(version, manifest.version);
});
