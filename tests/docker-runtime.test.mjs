import test from 'node:test';
import assert from 'node:assert/strict';
import { dockerRunArgs } from '../server/local-agent/docker-runtime.mjs';

const fixture = { workspace: 'C:\\apps\\target', sessions: 'C:\\sessions', reference: 'C:\\apps\\reference', image: 'fixture:5', name: 'fixture-comparison' };
const mounts = args => args.flatMap((item, index) => item === '--mount' ? [args[index + 1]] : []);

test('analysis mounts both original folders read-only while session storage remains writable', () => {
  const args = dockerRunArgs({ ...fixture, readOnlyWorkspace: true });
  assert.deepEqual(mounts(args), [
    'type=bind,source=C:\\apps\\target,target=/workspace,readonly',
    'type=bind,source=C:\\sessions,target=/sessions',
    'type=bind,source=C:\\apps\\reference,target=/reference,readonly',
  ]);
});

test('selected apply can write only the target mount; ordinary runs have no reference mount', () => {
  assert.equal(mounts(dockerRunArgs(fixture))[0], 'type=bind,source=C:\\apps\\target,target=/workspace');
  assert.ok(mounts(dockerRunArgs(fixture)).at(-1).endsWith('target=/reference,readonly'));
  assert.equal(mounts(dockerRunArgs({ ...fixture, reference: undefined })).length, 2);
  for (const path of ['bad,readonly', 'bad\npath', 'bad\0path']) assert.throws(() => dockerRunArgs({ ...fixture, reference: path }), /غير صالح/);
});
