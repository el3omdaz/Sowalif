// Run only with dedicated fixture folders mounted at /reference and /workspace.
// No provider, network request or model turn is involved.
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const mode = process.argv[2];
assert.ok(['analyze', 'apply'].includes(mode), 'Pass analyze or apply');
const marker = '.sowalif-comparison-smoke';
assert.equal(await readFile(join('/reference', marker), 'utf8'), 'sowalif-reference-fixture');
assert.equal(await readFile(join('/workspace', marker), 'utf8'), 'sowalif-target-fixture');
const readonly = error => ['EROFS', 'EACCES', 'EPERM'].includes(error.code);
const referenceProbe = '/reference/.sowalif-comparison-probe';
const targetProbe = '/workspace/.sowalif-comparison-probe';
let referenceCreated = false, targetCreated = false;
try {
  await assert.rejects(async () => { await writeFile(referenceProbe, 'must not write', { flag: 'wx' }); referenceCreated = true; }, readonly);
  if (mode === 'analyze') await assert.rejects(async () => { await writeFile(targetProbe, 'must not write', { flag: 'wx' }); targetCreated = true; }, readonly);
  else {
    await writeFile(targetProbe, 'selected target changes are writable', { flag: 'wx' });
    targetCreated = true;
    assert.equal(await readFile(targetProbe, 'utf8'), 'selected target changes are writable');
  }
  assert.equal(await readFile(join('/reference', marker), 'utf8'), 'sowalif-reference-fixture');
  assert.equal(await readFile(join('/workspace', marker), 'utf8'), 'sowalif-target-fixture');
  console.log(`COMPARISON_MOUNTS_SMOKE_OK: ${mode}; reference read-only, target ${mode === 'analyze' ? 'read-only' : 'writable'}; no model turn.`);
} finally {
  if (referenceCreated) await rm(referenceProbe, { force: true });
  if (targetCreated) await rm(targetProbe, { force: true });
}
