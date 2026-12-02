import { readProjectFiles, validProjectPath, projectPathIssue, projectFileBytes, projectFileFromBytes, projectFileSignature, isBinaryProjectFile } from './project.js?v=57';

export async function readProjectDirectory(root, { onSkipped = () => {}, onProgress = () => {} } = {}) {
  const items = [];
  async function scan(directory, prefix) {
    for await (const entry of directory.values()) {
      const path = prefix + entry.name;
      if (!['directory', 'file'].includes(entry.kind)) continue;
      const reason = projectPathIssue(entry.kind === 'directory' ? path + '/file.txt' : path);
      if (reason) {
        onSkipped({ path, reason, kind: entry.kind });
        continue;
      }
      if (entry.kind === 'directory') await scan(entry, path + '/');
      else {
        let file;
        try { file = await entry.getFile(); }
        catch (error) { throw new Error(`تعذّرت قراءة الملف «${path}»: ${error?.message || 'خطأ غير معروف'}`, { cause: error }); }
        items.push({ projectPath: path, size: file.size, text: () => file.text(), ...(file.arrayBuffer ? { arrayBuffer: () => file.arrayBuffer() } : {}) });
      }
    }
  }
  await scan(root, '');
  return items.length ? (await readProjectFiles(items, { onSkipped, onProgress })).changes : [];
}

async function location(root, path, create = false) {
  const parts = path.split('/');
  const name = parts.pop();
  let directory = root;
  for (const part of parts) directory = await directory.getDirectoryHandle(part, { create });
  return { directory, name };
}

async function readCurrent(root, path) {
  try {
    const { directory, name } = await location(root, path);
    const handle = await directory.getFileHandle(name);
    const file = await handle.getFile();
    const bytes = file.arrayBuffer ? new Uint8Array(await file.arrayBuffer()) : new TextEncoder().encode(await file.text());
    return projectFileSignature(projectFileFromBytes(path, bytes));
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return undefined;
  }
}

export async function writeProjectDirectory(root, baseline, files, removed, beforeWrite = async () => {}) {
  if (root.requestPermission && await root.requestPermission({ mode: 'readwrite' }) !== 'granted') {
    throw new Error('اسمح لنواة AI بالكتابة على المجلد، ثم حاول مرة ثانية.');
  }
  const edits = files.filter(file => baseline.get(file.path) !== projectFileSignature(file));
  const deletions = removed.filter(path => baseline.has(path)).map(path => ({ path }));
  const changes = [...edits, ...deletions];
  const expected = file => file.content === undefined ? undefined : projectFileSignature(file);
  async function check(file) {
    const { path } = file;
    if (!validProjectPath(path)) throw new Error('مسار الملف غير مدعوم.');
    const actual = await readCurrent(root, path);
    if (actual !== baseline.get(path) && actual !== expected(file)) {
      throw new Error(`تغيّر الملف خارج نواة AI: ${path}. أعد ربط المجلد لمراجعته قبل الحفظ.`);
    }
    return actual;
  }
  for (const change of changes) await check(change);
  await beforeWrite();
  for (const change of changes) {
    const { path, content } = change;
    const actual = await check(change);
    try {
      const signature = expected(change);
      if (actual === signature) {
        if (content === undefined) baseline.delete(path);
        else baseline.set(path, signature);
        continue;
      }
      const { directory, name } = await location(root, path, content !== undefined);
      if (content === undefined) {
        await directory.removeEntry(name);
        baseline.delete(path);
      } else {
        const file = await directory.getFileHandle(name, { create: true });
        const writer = await file.createWritable();
        try {
          await writer.write(isBinaryProjectFile(change) ? projectFileBytes(change) : content);
          await writer.close();
        } catch (error) {
          await writer.abort().catch(() => {});
          throw error;
        }
        baseline.set(path, signature);
      }
    } catch {
      throw new Error(`تعذّر حفظ «${path}». الملفات التي حُفظت قبله تبقى محفوظة.`);
    }
  }
  return changes.length;
}
