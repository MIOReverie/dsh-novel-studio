/**
 * 墨枢 · 时间线（Host 半）。
 *
 * 以前 `bootstrap` 里的时间线是**编出来的**：一章一条，日期写「故事进程 · N」，
 * 类型按章号轮换 —— 它不是书里的时间线，只是章节列表换了个样子。
 *
 * 现在事件由 AI 从正文里提取，落在 `<作品>/timeline.json`；
 * 这里只负责读写与校验，不做任何"猜测式补全"。
 */
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { HttpError } from './errors.js';
import * as jsonstore from './jsonstore.js';

const FILE = 'timeline.json';
const MAX_EVENTS = 400;
const TYPES = ['conflict', 'revelation', 'journey', 'dialogue', 'decision', 'turning', 'other'];

function text(value, max) {
  return String(value === undefined || value === null ? '' : value).trim().slice(0, max);
}

/** 归一化一条事件（也兼容旧数据里缺字段的情况）。 */
/** 剧情网连线：{ target, kind }。target 指向另一条事件的 id。 */
function normalizeLinks(value) {
  const KINDS = ['cause', 'impact', 'foreshadow'];
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value.slice(0, 24)) {
    if (!raw || typeof raw !== 'object') continue;
    const target = text(raw.target, 60);
    if (!target) continue;
    const kind = KINDS.indexOf(text(raw.kind, 20)) >= 0 ? text(raw.kind, 20) : 'cause';
    out.push({ target, kind });
  }
  return out;
}

export function normalizeEvent(raw, index) {
  const item = raw && typeof raw === 'object' ? raw : {};
  return {
    id: text(item.id, 60) || `evt-${index + 1}`,
    title: text(item.title, 120),
    date: text(item.date, 60),
    era: text(item.era, 60),
    description: text(item.description, 600),
    characters: Array.isArray(item.characters) ? item.characters.map((name) => text(name, 40)).filter(Boolean).slice(0, 12) : [],
    chapterId: text(item.chapterId, 120),
    chapterTitle: text(item.chapterTitle, 120),
    location: text(item.location, 80),
    type: TYPES.indexOf(text(item.type, 20)) >= 0 ? text(item.type, 20) : 'other',
    /* 剧情线：lane 是泳道 id，laneName 是显示名，thread 区分明线/暗线 */
    lane: text(item.lane, 40) || 'main',
    laneName: text(item.laneName, 40),
    thread: text(item.thread, 10) === 'dark' ? 'dark' : 'bright',
    links: normalizeLinks(item.links),
    order: Number.isFinite(item.order) ? item.order : index,
  };
}

/** Normalize the entire graph before reading, checking revisions, or persisting. */
function normalizeGraph(events) {
  const list = events.map(normalizeEvent).filter((item) => item.title);
  const ids = new Set(list.map((item) => item.id));
  return list.map((item) => {
    const seen = new Set();
    const links = item.links.filter(({ target, kind }) => {
      const edge = JSON.stringify([target, kind]);
      if (target === item.id || !ids.has(target) || seen.has(edge)) return false;
      seen.add(edge);
      return true;
    });
    return { ...item, links };
  });
}

function revisionOf(events) {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex');
}

/** 读全部事件。文件不存在就是空数组（不是错误）。 */
export async function readTimeline(root) {
  return normalizeGraph(await jsonstore.readArray(root, FILE, []));
}

export async function readTimelineVersion(root) {
  const events = await readTimeline(root);
  return { events, revision: revisionOf(events) };
}

/** Legacy callers may force a full replacement through the same serialized write path. */
export async function writeTimeline(root, events, { expectedRevision } = {}) {
  return jsonstore.withDocLock(root, FILE, async () => {
    if (!Array.isArray(events)) throw new HttpError(400, 'events 必须是数组。');
    if (events.length > MAX_EVENTS) throw new HttpError(400, `时间线事件太多了（上限 ${MAX_EVENTS} 条）。`);
    if (expectedRevision !== undefined) {
      if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
        throw new HttpError(400, '时间线版本标记无效，请重新加载。');
      }
      const current = await readTimelineVersion(root);
      if (current.revision !== expectedRevision) {
        throw new HttpError(409, '时间线已在别处更新。你的草稿未覆盖磁盘版本。', {
          details: { conflict: 'timeline', revision: current.revision },
        });
      }
    }
    if (events.some((event) => !text(event?.title, 120))) {
      throw new HttpError(400, '每条时间线事件都需要标题。');
    }
    const list = normalizeGraph(events);
    const ids = new Set();
    for (const item of list) {
      if (ids.has(item.id)) throw new HttpError(400, `时间线里有重复的 id「${item.id}」。`);
      ids.add(item.id);
    }
    await jsonstore.writeArray(root, FILE, list);
    return list;
  });
}

export async function saveTimelineVersion(root, events, expectedRevision) {
  const saved = await writeTimeline(root, events, { expectedRevision });
  return { events: saved, revision: revisionOf(saved) };
}

/** 单条增删改（AI 与界面都走这里）。 */
export async function mutateTimeline(root, action, payload) {
  return jsonstore.withDocLock(root, FILE, async () => {
    const current = await readTimeline(root);
    const list = current.slice();

    if (action === 'add') {
      const event = normalizeEvent({ ...payload, id: text(payload?.id, 60) || `evt-${randomUUID()}` }, list.reduce((max, item) => Math.max(max, item.order), -1) + 1);
      if (!event.title) throw new HttpError(400, '事件要有 title。');
      list.push(event);
      const saved = await writeTimeline(root, list);
      return { event: saved.at(-1), total: saved.length, added: true };
    }
    if (action === 'update') {
      const id = text(payload?.id, 60);
      const at = list.findIndex((item) => item.id === id);
      if (at < 0) throw new HttpError(404, `时间线里没有 id 为「${id}」的事件。`);
      list[at] = normalizeEvent({ ...list[at], ...payload, id }, at);
      if (!list[at].title) throw new HttpError(400, '事件要有 title。');
      const saved = await writeTimeline(root, list);
      return { event: saved[at], total: saved.length, updated: true };
    }
    if (action === 'remove') {
      const id = text(payload?.id, 60);
      const next = list.filter((item) => item.id !== id);
      if (next.length === list.length) throw new HttpError(404, `时间线里没有 id 为「${id}」的事件。`);
      await writeTimeline(root, next);
      return { removed: id, total: next.length };
    }
    throw new HttpError(400, 'action 只能是 add / update / remove。');
  });
}

/** 整条时间线是否存在（给界面判断"要不要提示 AI 提取"）。 */
export async function timelineExists(root) {
  try {
    await fs.access(path.join(root, FILE));
    return true;
  } catch {
    return false;
  }
}
