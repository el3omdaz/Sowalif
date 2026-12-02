import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import {
  readProjectFiles, mergeProjectFiles, projectFileBytes, projectFileFromBytes, projectFileSignature,
  isBinaryProjectFile, validProjectPath, projectPathIssue, projectPathSyntaxIssue, projectZip, compressProjectZip,
  applyProjectProposal, extractProjectProposal,
} from '../js/project.js?v=57';
import { readProjectDirectory, writeProjectDirectory } from '../js/project-folder.js?v=57';

test('projects import large text and more than 40 files without the previous fixed caps', async () => {
  const large = '\ufeffسوالف\r\n'.repeat(70_000);
  const files = [new File([large], 'notes.txt'), ...Array.from({ length: 60 }, (_, n) => new File(['x'.repeat(7000)], `file-${n}.unknown`))];
  const { changes, skipped } = await readProjectFiles(files);
  assert.equal(skipped, 0);
  assert.equal(changes.length, 61);
  assert.equal(changes.find(file => file.path === 'notes.txt').content, large);
  assert.equal(mergeProjectFiles([], changes).length, 61);
});

test('all file types and archives preserve exact bytes instead of decoding binary as source text', async () => {
  const data = new Uint8Array([0, 1, 255, 254, 80, 75, 13, 10]);
  const items = ['image.png', 'contract.pdf', 'bundle.zip', 'bundle.rar', 'bundle.7z', 'bundle.tar.gz', 'custom.unknown'].map(name => new File([data], name));
  // Even an archive containing UTF8-compatible bytes stays an archive.
  items.push(new File(['plain-looking archive bytes'], 'validutf8.zip'));
  items.push(new File(['FROM node:24\n'], 'Dockerfile'));
  const { changes } = await readProjectFiles(items);
  for (const file of changes.filter(file => file.path !== 'Dockerfile')) {
    assert.ok(isBinaryProjectFile(file));
    assert.deepEqual(projectFileBytes(file), file.path === 'validutf8.zip' ? new TextEncoder().encode('plain-looking archive bytes') : data);
  }
  assert.equal(changes.find(file => file.path === 'Dockerfile').content, 'FROM node:24\n');
  assert.throws(() => mergeProjectFiles([], [{ path: 'bad.png', encoding: 'base64', content: 'not valid base64!' }]), /غير صالح/);
  assert.throws(() => mergeProjectFiles([], [{ path: 'bad.bin', encoding: 'base64', content: 'AAAA=' }]), /غير صالح/);
});

test('multi-megabyte binary uploads validate without a regex stack limit', () => {
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(255);
  const file = projectFileFromBytes('large.bin', bytes);
  assert.equal(mergeProjectFiles([], [file]).length, 1);
  assert.deepEqual(projectFileBytes(file), bytes);
});

test('text model proposals cannot replace binary files, and typed binary signatures cannot collide with text', () => {
  const file = projectFileFromBytes('image.png', new Uint8Array([0]));
  const project = { revision: 2, files: [file] };
  const proposal = { revision: 2, changes: [{ path: 'IMAGE.PNG', content: 'text replacement' }] };
  assert.throws(() => applyProjectProposal(project, proposal), /الملف الثنائي/);
  const response = '```sowalif-project\n' + JSON.stringify(proposal.changes) + '\n```';
  assert.equal(extractProjectProposal(response, project), null);
  assert.deepEqual(projectFileBytes(project.files[0]), new Uint8Array([0]));
  const text = { path: 'file.txt', content: 'base64:AA==' };
  const binary = projectFileFromBytes('file.txt', new Uint8Array([0]));
  assert.notEqual(projectFileSignature(text), projectFileSignature(binary));
  // File import remains capable of intentional binary replacement.
  const replacement = projectFileFromBytes('image.png', new Uint8Array([1, 2]));
  assert.deepEqual(projectFileBytes(mergeProjectFiles(project.files, [replacement])[0]), new Uint8Array([1, 2]));
});

test('safe dotfiles are accepted while traversal, private credential paths and collisions stay blocked', () => {
  for (const path of ['.gitignore', '.github/workflows/test.yml', '.env.example', '.env.template', 'dist/app.js', 'vendor/library.min.js', 'README', 'folder/document.docx']) assert.ok(validProjectPath(path), path);
  for (const path of ['../file.txt', '/file.png', 'a/../../bad.zip', 'a\\bad.zip', 'a/.git/config', '.env', '.env.production', '.ssh/id_rsa', '.aws/credentials', 'CON.txt', 'a/b:stream']) assert.equal(validProjectPath(path), false, path);
  assert.throws(() => mergeProjectFiles([], [{ path: 'folder', content: '' }, { path: 'folder/image.png', encoding: 'base64', content: '' }]), /ملف ومجلد/);
});

test('folder imports explain each excluded path without reading protected files or rejecting arbitrary extensions', async () => {
  const binary = new Uint8Array([0, 255, 80, 75]);
  const excluded = [
    ['.git/objects/ab/object', 'git-metadata'],
    ['config/.env.production', 'environment'],
    ['.ssh/id_rsa', 'private-config'],
    ['src/credentials.json', 'private-config'],
    ['CON.txt', 'reserved-name'],
    ['../outside.txt', 'invalid-path'],
  ];
  const selected = [
    { projectPath: 'deep/nested/unknown.custom', arrayBuffer: async () => binary.buffer },
    { projectPath: '.gitignore', text: async () => 'node_modules/\n' },
    { projectPath: '.env.example', text: async () => 'API_KEY=\n' },
    ...excluded.map(([path]) => ({ projectPath: path, arrayBuffer: async () => assert.fail('an excluded file must not be read') })),
  ];
  const skipped = [], progress = [];
  function* input() { yield* selected; }
  const result = await readProjectFiles(input(), { onSkipped: item => skipped.push(item), onProgress: (done, total) => progress.push([done, total]) });
  assert.deepEqual(Object.keys(result).sort(), ['changes', 'skipped']);
  assert.equal(result.skipped, excluded.length);
  assert.equal(result.changes.length, 3);
  assert.deepEqual(projectFileBytes(result.changes.find(file => file.path === 'deep/nested/unknown.custom')), binary);
  assert.equal(result.changes.find(file => file.path === '.env.example').content, 'API_KEY=\n');
  assert.deepEqual(skipped, excluded.map(([path, reason]) => ({ path, reason, kind: 'file' })));
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
});

test('all-excluded folder selections return a complete report and no imported files', async () => {
  const skipped = [];
  const files = ['.git/config', '.env'].map(projectPath => ({ projectPath, text: async () => assert.fail('private file was read') }));
  assert.deepEqual(await readProjectFiles(files, { onSkipped: item => skipped.push(item) }), { changes: [], skipped: 2 });
  assert.deepEqual(skipped.map(item => item.reason), ['git-metadata', 'environment']);
  await assert.rejects(readProjectFiles([]), /ما لقيت ملفات/);
});

test('path explanations preserve allowed dotfiles, protected names and Windows path restrictions', () => {
  for (const path of ['.gitignore', '.gitattributes', '.github/workflows/build.yml', '.env.example', '.env.sample', '.env.template', '.environment', 'src/credentials-helper.ts', 'COM0.txt', 'LPT10.txt', 'CONSOLE.txt']) {
    assert.equal(projectPathIssue(path), null, path);
    assert.equal(validProjectPath(path), true, path);
  }
  for (const [path, reason] of [
    ['x/.git.backup/config', 'git-metadata'], ['.aws/credentials', 'private-config'],
    ['.codex/settings.json', 'private-config'], ['.agents/rules.md', 'private-config'],
    ['.local-agent/state.json', 'private-config'], ['.ENV.local', 'environment'],
    ['aux.json', 'reserved-name'], ['dir/LPT9.log', 'reserved-name'],
    ['/absolute.txt', 'invalid-path'], ['dir/../outside', 'invalid-path'],
    ['a\\b.txt', 'invalid-path'], ['name.', 'invalid-path'], [' leading.txt', 'invalid-path'],
  ]) {
    assert.equal(projectPathIssue(path), reason, path);
    assert.equal(validProjectPath(path), false, path);
  }
});

test('credential-handling source and documentation import, edit and export without being mistaken for credential files', async () => {
  const source = [
    { path: 'src/credentials.ts', content: 'export const credentialLabel = "Account";\n' },
    { path: 'credentials/index.ts', content: 'export * from "../src/credentials";\n' },
    { path: 'docs/secrets.md', content: '# How configuration is loaded\n' },
    { path: 'assets/secrets.svg', content: '<svg></svg>' },
  ];
  const skipped = [];
  const imported = await readProjectFiles(source.map(file => ({ projectPath: file.path, text: async () => file.content })), { onSkipped: item => skipped.push(item) });
  assert.equal(imported.skipped, 0);
  assert.deepEqual(skipped, []);
  assert.deepEqual(imported.changes, mergeProjectFiles([], source));
  const edited = applyProjectProposal({ revision: 0, files: imported.changes }, { revision: 0, changes: [{ path: 'src/credentials.ts', content: 'export const credentialLabel = "Profile";\n' }] });
  assert.equal(edited.find(file => file.path === 'src/credentials.ts').content, 'export const credentialLabel = "Profile";\n');
  const entries = await unzip(projectZip(edited));
  assert.deepEqual(entries.map(file => file.name), edited.map(file => file.path));
  for (const entry of entries) assert.equal(new TextDecoder().decode(entry.bytes), edited.find(file => file.path === entry.name).content);
});

test('copy policy still excludes conventional private files while syntax validation stays independent', async () => {
  const privatePaths = ['credentials', 'config/secrets', 'credentials.json', 'config/secrets.yaml', 'credentials.ini', 'secrets.env', 'credentials.pem', 'secrets.key', 'credentials.p12', 'secrets.pfx', 'credentials.json.backup'];
  const skipped = [];
  for (const path of privatePaths) {
    assert.equal(projectPathSyntaxIssue(path), null, path);
    assert.equal(projectPathIssue(path), 'private-config', path);
  }
  assert.deepEqual(await readProjectFiles(privatePaths.map(projectPath => ({ projectPath, text: async () => assert.fail('a known private file was read') })), { onSkipped: item => skipped.push(item) }), { changes: [], skipped: privatePaths.length });
  assert.deepEqual(skipped.map(item => item.path), privatePaths);
  assert.equal(projectPathSyntaxIssue('.env'), null);
  assert.equal(projectPathIssue('.env'), 'environment');
  assert.equal(projectPathSyntaxIssue('../outside.ts'), 'invalid-path');
});

test('linked folder reports excluded entries without descending into them and still reads deep nested files', async () => {
  const binary = new Uint8Array([0, 255, 1]);
  const file = (name, bytes) => ({ kind: 'file', name, getFile: async () => new File([bytes], name) });
  const directory = (name, entries) => ({ kind: 'directory', name, async *values() { yield* entries; } });
  let nested = file('payload.unknown', binary);
  for (let depth = 21; depth >= 0; depth--) nested = directory(`level-${depth}`, [nested]);
  const root = directory('project', [
    { kind: 'directory', name: '.git', async *values() { assert.fail('protected directory must not be scanned'); } },
    { kind: 'file', name: '.env', getFile: async () => assert.fail('protected file must not be opened') },
    file('.gitignore', 'node_modules/\n'), nested,
  ]);
  const skipped = [], progress = [];
  const imported = await readProjectDirectory(root, { onSkipped: item => skipped.push(item), onProgress: (done, total) => progress.push([done, total]) });
  assert.equal(imported.length, 2);
  const payload = imported.find(item => item.path.endsWith('/payload.unknown'));
  assert.equal(payload.path.split('/').length, 23);
  assert.deepEqual(projectFileBytes(payload), binary);
  assert.deepEqual(skipped, [
    { path: '.git', reason: 'git-metadata', kind: 'directory' },
    { path: '.env', reason: 'environment', kind: 'file' },
  ]);
  assert.deepEqual(progress.at(-1), [2, 2]);
});

test('read failures name the affected file and fail the import instead of silently skipping it', async () => {
  const denied = new DOMException('Permission denied', 'NotAllowedError');
  const assertNamed = error => error.message.includes('nested/document.pdf') && error.cause === denied;
  await assert.rejects(readProjectFiles([{ projectPath: 'nested/document.pdf', arrayBuffer: async () => { throw denied; } }]), assertNamed);
  const root = { async *values() {
    yield { kind: 'directory', name: 'nested', async *values() {
      yield { kind: 'file', name: 'document.pdf', getFile: async () => { throw denied; } };
    } };
  } };
  await assert.rejects(readProjectDirectory(root), assertNamed);
});

async function unzip(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const files = [];
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    const packed = view.getUint32(offset + 18, true);
    const size = view.getUint32(offset + 22, true);
    const nameSize = view.getUint16(offset + 26, true);
    const extraSize = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameSize));
    const start = offset + 30 + nameSize + extraSize;
    const data = bytes.subarray(start, start + packed);
    const unpacked = method === 8 ? new Uint8Array(inflateRawSync(data)) : data;
    assert.equal(unpacked.length, size);
    files.push({ name, method, bytes: unpacked });
    offset = start + packed;
  }
  assert.equal(view.getUint32(offset, true), 0x02014b50);
  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint32(end + 16, true), offset);
  assert.equal(view.getUint16(end + 10, true), files.length);
  return files;
}

test('ZIP export compresses content and round-trips binary files and UTF8 filenames', async () => {
  const binary = new Uint8Array(Array.from({ length: 12_000 }, (_, n) => n % 256));
  const files = [{ path: 'شرح.txt', content: 'نص يتكرر للضغط\n'.repeat(10_000) }, projectFileFromBytes('assets/image.png', binary)];
  const stored = projectZip(files);
  const compressed = await compressProjectZip(files);
  assert.ok(compressed.size < stored.size / 10);
  const unpacked = await unzip(compressed);
  assert.ok(unpacked.every(file => file.method === 8));
  assert.deepEqual(unpacked.find(file => file.name === 'assets/image.png').bytes, binary);
  assert.equal(new TextDecoder().decode(unpacked.find(file => file.name === 'شرح.txt').bytes), files[0].content);
  assert.deepEqual((await unzip(stored)).find(file => file.name === 'assets/image.png').bytes, binary);
});

test('ZIP compression falls back to the native zlib wrapper when raw deflate is unavailable', async t => {
  const NativeCompressionStream = globalThis.CompressionStream;
  t.mock.method(globalThis, 'CompressionStream', function (format) {
    if (format === 'deflate-raw') throw new TypeError('Unsupported raw Deflate');
    return new NativeCompressionStream(format);
  });
  const content = 'Fallback test\n'.repeat(5000);
  const files = await unzip(await compressProjectZip([{ path: 'fallback.txt', content }]));
  assert.equal(files[0].method, 8);
  assert.equal(new TextDecoder().decode(files[0].bytes), content);
});

test('folder import and write preserve binary bytes and detect outside edits', async () => {
  const original = new Uint8Array([137, 80, 78, 71, 0, 255]);
  const data = new Map([['photo.png', original]]);
  const root = {
    async *values() { for (const name of data.keys()) yield { kind: 'file', name, getFile: async () => new File([data.get(name)], name) }; },
    async getFileHandle(name, { create } = {}) {
      if (!create && !data.has(name)) throw new DOMException('Missing', 'NotFoundError');
      return {
        getFile: async () => new File([data.get(name)], name),
        createWritable: async () => ({ write: async value => data.set(name, value), close: async () => {}, abort: async () => {} }),
      };
    },
    removeEntry: async name => data.delete(name),
  };
  const files = await readProjectDirectory(root);
  assert.deepEqual(projectFileBytes(files[0]), original);
  const baseline = new Map(files.map(file => [file.path, projectFileSignature(file)]));
  const edited = new Uint8Array([137, 80, 78, 71, 0, 128, 1]);
  const changes = [projectFileFromBytes('photo.png', edited)];
  data.set('photo.png', new Uint8Array([1, 2, 3]));
  await assert.rejects(writeProjectDirectory(root, baseline, changes, []), /تغيّر الملف خارج/);
  data.set('photo.png', original);
  assert.equal(await writeProjectDirectory(root, baseline, changes, []), 1);
  assert.deepEqual(data.get('photo.png'), edited);
  assert.equal(await writeProjectDirectory(root, baseline, changes, []), 0);
});
