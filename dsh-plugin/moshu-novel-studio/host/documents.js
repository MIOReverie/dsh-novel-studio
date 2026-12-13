/**
 * 墨枢 Host 半：文档管理（重命名 / 删除 / 上下移动）。
 *
 * 三条硬规则：
 * - 所有路径都先过 `store.resolveMarkdown`（拒绝 `../`、绝对路径、非 .md、符号链接）；
 * - 删除一律移进 `<作品>/.trash/<时间戳>/<原相对路径>`，**永不物理删除**；
 * - 章节上下移动交换的是**序号前缀**（`chapter-NNN[-标题].md` 里的 NNN），
 *   正文一个字节都不动；每一跳都是 rename，中途失败逆序回滚。
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';
import * as store from './store.js';
import { readArray, readObject, withDocLock, writeArray, writeObject } from './jsonstore.js';

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function fileAt(root, relative) {
  return path.join(root, ...relative.split('/'));
}

/** 时间戳：`2026-10-30T09-12-33-123Z`。 */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 重命名 / 移动文档（`to` 是完整的项目内相对路径）。
 * 旧文件先备份再 rename，rename 本身是原子的。
 */
export async function renameDocument(body) {
  const { novelDir } = store.projectContext();
  return renameIn(novelDir, body.from, body.to);
}

/**
 * 按**作品根**重命名（AI 工具也走这里，避免第二套实现）。
 * @param {string} novelDir 作品目录
 * @param {string} rawFrom 原相对路径
 * @param {string} rawTo 新相对路径
 */
export async function renameIn(novelDir, rawFrom, rawTo) {
  return store.withDocumentWriteLock(novelDir, () => {
    const from = store.resolveMarkdown(novelDir, rawFrom).relative;
    const to = store.resolveMarkdown(novelDir, rawTo).relative;
    if (from === to) return { ok: true, path: to };
    return renameDocumentUnlocked(novelDir, from, to);
  });
}

async function renameDocumentUnlocked(novelDir, from, to) {
  const fromFile = fileAt(novelDir, from);
  const targetFile = fileAt(novelDir, to);
  if (!(await exists(fromFile))) throw new HttpError(404, '要重命名的文档不存在。');
  if (await exists(targetFile)) throw new HttpError(409, `目标路径「${to}」已经有一个文档了。`);

  await store.snapshotBackup(novelDir, from);
  await fs.mkdir(path.dirname(targetFile), { recursive: true });
  const annotations = await renameWithAnnotations(novelDir, [[fromFile, targetFile]], [[from, to]], (item) =>
    item.documentPath === from && !item.moshuTrashId ? { ...item, documentPath: to } : item);
  return { ok: true, path: to, annotations };
}

/** 删除文档：移进 `<作品>/.trash/<时间戳>/<原相对路径>`。 */
export async function deleteDocument(body) {
  const { novelDir } = store.projectContext();
  return deleteIn(novelDir, body.path);
}

/** 按**作品根**删除（移进 `.trash/<时间戳>/<原相对路径>`）。 */
export async function deleteIn(novelDir, rawPath) {
  return store.withDocumentWriteLock(novelDir, () => {
    const { relative } = store.resolveMarkdown(novelDir, rawPath);
    return deleteDocumentUnlocked(novelDir, relative);
  });
}

async function deleteDocumentUnlocked(novelDir, relative) {
  const file = fileAt(novelDir, relative);
  if (!(await exists(file))) throw new HttpError(404, '要删除的文档不存在。');

  const folder = `${stamp()}-${randomUUID()}`;
  const trashId = path.posix.join(folder, relative);
  const trashedRelative = path.posix.join('.trash', trashId);
  const target = fileAt(novelDir, trashedRelative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const annotations = await renameWithAnnotations(novelDir, [[file, target]], [[relative, trashedRelative]], (item) =>
    item.documentPath === relative && !item.moshuTrashId
      ? { ...item, status: 'stale', moshuTrashId: trashId, moshuTrashStatus: item.status || 'open' }
      : item);
  return { ok: true, path: trashedRelative, annotations };
}

/**
 * 章节文件名：`chapter-<序号>` + 可选的 `-<标题 slug>` + `.md`。
 * 改名后的章节是 `chapter-003-初遇.md`，上下移动必须照样认。
 */
const CHAPTER_NAME = /^(chapter-(\d+))(-[^/\\]+)?\.md$/;

/** 由「序号前缀 + 标题后缀」拼回文件名。 */
function chapterName(prefix, suffix) {
  return suffix ? `chapter-${prefix}-${suffix}.md` : `chapter-${prefix}.md`;
}

/**
 * 章节目录下的章节文件清单（按序号升序，同号再按文件名）。
 * @returns {Promise<Array<{name:string,number:number,prefix:string,suffix:string}>>}
 */
async function chapterFiles(novelDir) {
  const directory = path.join(novelDir, 'chapters');
  let names = [];
  try {
    names = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const chapters = [];
  for (const entry of names) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const matched = CHAPTER_NAME.exec(name);
    if (!matched) continue;
    chapters.push({
      name,
      number: Number(matched[2]),
      prefix: matched[2],
      suffix: matched[3] ? matched[3].slice(1) : '',
    });
  }
  chapters.sort((left, right) => left.number - right.number || left.name.localeCompare(right.name));
  return chapters;
}

/**
 * 上移 / 下移一章：交换相邻两章的**序号前缀**（各自标题后缀原地保留），文件内容一个字节都不动。
 *
 * 为什么是改名而不是改内容：改名才是作者的心智模型（"这一章挪到前面去"），
 * 改内容会让备份、批注锚点、`annotations.json` 里的 documentPath 全部错位。
 *
 * 冲突：交换后要落到的文件名已经存在（既不是这两章之一）→ 409，两个文件保持原样。
 * 原子性：每一跳都是一次 rename；中途失败按已完成步骤逆序回滚。
 * 纯交换（两章标题后缀相同，目标名正好是对方的名字）时多用一个临时名中转，
 * 因为 Windows 不允许 rename 覆盖已存在的文件。
 */
export async function moveDocument(body) {
  const { novelDir } = store.projectContext();
  return moveIn(novelDir, body.path, body.direction);
}

/** 按**作品根**上移/下移一章（交换序号前缀，正文一个字节不动）。 */
export async function moveIn(novelDir, rawPath, rawDirection) {
  return store.withDocumentWriteLock(novelDir, () => moveDocumentUnlocked(novelDir, rawPath, rawDirection));
}

async function moveDocumentUnlocked(novelDir, rawPath, rawDirection) {
  const { relative } = store.resolveMarkdown(novelDir, rawPath);
  const parts = relative.split('/');
  const matched = parts.length === 2 && parts[0] === 'chapters' ? CHAPTER_NAME.exec(parts[1]) : null;
  if (!matched) throw new HttpError(400, '只有 chapters/chapter-NNN.md（或 chapter-NNN-标题.md）形式的章节可以上下移动。');
  const direction = rawDirection;
  if (direction !== 'up' && direction !== 'down') {
    throw new HttpError(400, 'direction 只能是 "up" 或 "down"。');
  }

  const chapters = await chapterFiles(novelDir);
  const index = chapters.findIndex((chapter) => chapter.name === parts[1]);
  if (index < 0) throw new HttpError(404, '这一章不在 chapters/ 里，无法移动。');
  const neighborIndex = direction === 'up' ? index - 1 : index + 1;
  if (neighborIndex < 0) throw new HttpError(400, '这已经是第一章，无法上移。');
  if (neighborIndex >= chapters.length) throw new HttpError(400, '这已经是最后一章，无法下移。');

  const current = chapters[index];
  const neighbor = chapters[neighborIndex];
  const targetCurrent = chapterName(neighbor.prefix, current.suffix);
  const targetNeighbor = chapterName(current.prefix, neighbor.suffix);

  const directory = path.join(novelDir, 'chapters');
  const currentFile = path.join(directory, current.name);
  const neighborFile = path.join(directory, neighbor.name);
  const targetCurrentFile = path.join(directory, targetCurrent);
  const targetNeighborFile = path.join(directory, targetNeighbor);

  // 目标名已被第三份文件占用 → 409，两个文件都不动。
  for (const [file, name] of [[targetCurrentFile, targetCurrent], [targetNeighborFile, targetNeighbor]]) {
    if (file === currentFile || file === neighborFile) continue;
    if (await exists(file)) throw new HttpError(409, `目标文件名「chapters/${name}」已经存在，无法交换序号。`);
  }

  /**
   * 纯交换：两个目标名正好是对方现在的名字（两章标题后缀相同，例如都是 chapter-002.md /
   * chapter-003.md）。这时必须先改名到临时文件，否则第一次 rename 就撞上已存在的对方。
   */
  const pureSwap = targetCurrentFile === neighborFile && targetNeighborFile === currentFile;
  const tempFile = path.join(directory, `.swap-${randomUUID()}.tmp`);
  const steps = pureSwap
    ? [[currentFile, tempFile], [neighborFile, targetNeighborFile], [tempFile, targetCurrentFile]]
    : [[currentFile, targetCurrentFile], [neighborFile, targetNeighborFile]];

  const paths = new Map([
    [`chapters/${current.name}`, `chapters/${targetCurrent}`],
    [`chapters/${neighbor.name}`, `chapters/${targetNeighbor}`],
  ]);
  await renameWithAnnotations(novelDir, steps, [...paths], (item) => {
    const nextPath = paths.get(item.documentPath);
    return nextPath && !item.moshuTrashId ? { ...item, documentPath: nextPath } : item;
  });

  const after = await chapterFiles(novelDir);
  const wanted = new Set([targetCurrent, targetNeighbor]);
  return { ok: true, paths: after.filter((chapter) => wanted.has(chapter.name)).map((chapter) => `chapters/${chapter.name}`) };
}

/**
 * 列出作品内 `.trash/` 里被删掉的文档。
 *
 * 以前删除只进 `.trash`，没有任何接口能读回来——作者只能去资源管理器里翻。
 * 结构：`<作品>/.trash/<时间戳>/<原相对路径>`。
 */
export async function listDocumentTrash() {
  const { novelDir } = store.projectContext();
  const root = path.join(novelDir, '.trash');
  let stamps = [];
  try {
    stamps = (await fs.readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [] };
    throw error;
  }
  const entries = [];
  for (const stampEntry of stamps) {
    const stampDir = path.join(root, stampEntry.name);
    const collected = await walkTrash(stampDir, stampEntry.name);
    entries.push(...collected);
  }
  entries.sort((left, right) => String(right.trashedAt).localeCompare(String(left.trashedAt)));
  return { entries };
}

/** 递归收集 `<stamp>/<相对路径>` 下的所有 .md。 */
async function walkTrash(directory, stamp, prefix = '') {
  const found = [];
  let list = [];
  try {
    list = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of list) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...await walkTrash(full, stamp, relative));
      continue;
    }
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const stat = await fs.lstat(full).catch(() => null);
    if (!stat?.isFile()) continue;
    found.push({
      id: `${stamp}/${relative}`,
      path: relative,
      trashedAt: stamp.replace(/Z-[0-9a-f-]{36}$/i, 'Z'),
      bytes: stat ? stat.size : 0,
    });
  }
  return found;
}

/** 从回收站恢复一篇文档；目标已存在则 409，绝不覆盖。 */
export async function restoreDocumentFromTrash(body) {
  const { novelDir } = store.projectContext();
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!id || id.includes('..') || id.includes('\\') || id.startsWith('.') || id.includes(':')) {
    throw new HttpError(400, '回收站条目无效。');
  }
  const [stamp, ...rest] = id.split('/');
  if (!stamp || !rest.length) throw new HttpError(400, '回收站条目无效。');
  return restoreTrashIn(novelDir, stamp, rest.join('/'));
}

/** Restore a specific entry (not whichever note happens to share its original file name). */
export async function restoreTrashIn(novelDir, stamp, rawRelative) {
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f-]{36})?$/i.test(stamp)) {
    throw new HttpError(400, '回收站条目无效。');
  }
  return store.withDocumentWriteLock(novelDir, async () => {
    const { resolved, relative } = store.resolveMarkdown(novelDir, rawRelative);
    const trashRoot = path.join(novelDir, '.trash', stamp);
    const source = store.resolveMarkdown(trashRoot, relative).resolved;
    const sourceStat = await fs.lstat(source).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!sourceStat?.isFile()) throw new HttpError(404, '回收站里没有这一条。');
    if (await exists(resolved)) {
      throw new HttpError(409, `「${relative}」已经有同名文档了，请先改名或删除它再恢复。`);
    }
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const trashId = path.posix.join(stamp, relative);
    const annotations = await renameWithAnnotations(novelDir, [[source, resolved]], [[path.posix.join('.trash', trashId), relative]], (item) => {
      if (item.moshuTrashId !== trashId) return item;
      const { moshuTrashId, moshuTrashStatus, ...rest } = item;
      return { ...rest, status: moshuTrashStatus || 'stale' };
    });
    return { ok: true, path: relative, annotations };
  });
}

/**
 * Hold the annotation lock over a document operation and its batch rewrite.
 * Roll back completed file renames on an error, in reverse order. This protects
 * normal in-process failures; no cross-process or crash transaction is claimed.
 */
async function renameWithAnnotations(novelDir, steps, paths, apply) {
  return withDocLock(novelDir, 'annotations.json', () => withDocLock(novelDir, 'chapters.json', async () => {
    const titlesDoc = await readObject(novelDir, 'chapters.json', {});
    const titles = { ...titlesDoc.titles };
    const newTitles = { ...titles };
    for (const [from] of paths) delete newTitles[from];
    for (const [from, to] of paths) {
      if (typeof titles[from] === 'string') newTitles[to] = titles[from];
      else delete newTitles[to];
    }
    const titlesChanged = paths.some(([from, to]) => titles[from] !== newTitles[from] || titles[to] !== newTitles[to]);
    const list = await readArray(novelDir, 'annotations.json', []);
    let changed = 0;
    const next = list.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const newItem = apply(item);
      if (newItem !== item) changed++;
      return newItem;
    });
    const done = [];
    let titlesWritten = false;
    try {
      for (const [from, to] of steps) {
        if (from === to) continue;
        await store.renameWithRetry(from, to);
        done.push([from, to]);
      }
      if (titlesChanged) {
        await writeObject(novelDir, 'chapters.json', { ...titlesDoc, titles: newTitles });
        titlesWritten = true;
      }
      if (changed) await writeArray(novelDir, 'annotations.json', next);
      return changed;
    } catch (error) {
      const failures = [];
      if (titlesWritten) {
        try { await writeObject(novelDir, 'chapters.json', titlesDoc); }
        catch (rollbackError) { failures.push(rollbackError); }
      }
      for (const [from, to] of done.reverse()) {
        try { await store.renameWithRetry(to, from); }
        catch (rollbackError) { failures.push(rollbackError); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], '文档操作失败且未能完全回滚，请检查作品目录与备份。');
      throw error;
    }
  }));
}
