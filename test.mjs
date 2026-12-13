import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readTitles, setTitle } from './dsh-plugin/moshu-novel-studio/host/chapter-titles.js';
import { API_VERSION, createHandler } from './dsh-plugin/moshu-novel-studio/host/api.js';
import { deleteIn, moveIn, renameIn, restoreTrashIn } from './dsh-plugin/moshu-novel-studio/host/documents.js';
import { readArray, writeArray } from './dsh-plugin/moshu-novel-studio/host/jsonstore.js';
import { saveDocument } from './dsh-plugin/moshu-novel-studio/host/store.js';
import { mutateTimeline, readTimelineVersion, saveTimelineVersion, writeTimeline } from './dsh-plugin/moshu-novel-studio/host/timeline.js';

const A = 'chapters/chapter-001.md';
const B = 'chapters/chapter-002.md';
const C = 'chapters/chapter-003-尾声.md';
const event = (id, extra = {}) => ({ id, title: '事件 ' + id, ...extra });
const annotation = (id, documentPath, status = 'open') => ({ id, documentPath, status, quote: '文字' });

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'moshu-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'chapters'));
  return root;
}

function content(root, relative) {
  return readFile(path.join(root, relative), 'utf8');
}

function put(root, relative, value) {
  return writeFile(path.join(root, relative), value);
}

test('rename keeps exact text and annotations; never overwrites an existing target', async (t) => {
  const root = await workspace(t);
  await put(root, A, '# 开篇\r\n正文');
  await put(root, B, 'unchanged');
  await writeArray(root, 'annotations.json', [annotation('a', A, 'resolved')]);
  await assert.rejects(renameIn(root, A, B), { status: 409 });
  assert.equal(await content(root, B), 'unchanged');
  await renameIn(root, A, C);
  assert.equal(await content(root, C), '# 开篇\r\n正文');
  assert.deepEqual(await readArray(root, 'annotations.json'), [annotation('a', C, 'resolved')]);
  await assert.rejects(content(root, A), { code: 'ENOENT' });
});

test('swapping two numbered chapters maps both texts and their annotations once', async (t) => {
  const root = await workspace(t);
  await put(root, A, 'first');
  await put(root, B, 'second');
  await Promise.all([setTitle(root, A, '开篇'), setTitle(root, B, '暗流')]);
  await writeArray(root, 'annotations.json', [annotation('a', A), annotation('b', B, 'resolved')]);
  assert.deepEqual((await moveIn(root, A, 'down')).paths, [A, B]);
  assert.equal(await content(root, A), 'second');
  assert.equal(await content(root, B), 'first');
  assert.deepEqual(await readTitles(root), { [A]:'暗流', [B]:'开篇' });
  assert.deepEqual(await readArray(root, 'annotations.json'), [annotation('a', B), annotation('b', A, 'resolved')]);
});

test('trash restores only the selected version and preserves prior note statuses', async (t) => {
  const root = await workspace(t);
  await put(root, A, 'first');
  await setTitle(root, A, '旧标题');
  await writeArray(root, 'annotations.json', [annotation('a', A, 'resolved'), annotation('b', A)]);
  const first = (await deleteIn(root, A)).path.split('/')[1];
  await put(root, A, 'second');
  await setTitle(root, A, '新标题');
  await writeArray(root, 'annotations.json', [...await readArray(root, 'annotations.json'), annotation('c', A)]);
  await assert.rejects(restoreTrashIn(root, first, A), { status: 409 });
  const second = (await deleteIn(root, A)).path.split('/')[1];
  assert.notEqual(first, second);
  await restoreTrashIn(root, first, A);
  assert.equal(await content(root, A), 'first');
  let entries = await readArray(root, 'annotations.json');
  assert.deepEqual(entries.slice(0, 2), [annotation('a', A, 'resolved'), annotation('b', A)]);
  assert.equal(entries[2].status, 'stale');
  await renameIn(root, A, B);
  await restoreTrashIn(root, second, A);
  assert.equal(await content(root, A), 'second');
  assert.deepEqual(await readTitles(root), { [A]:'新标题', [B]:'旧标题' });
  entries = await readArray(root, 'annotations.json');
  assert.deepEqual(entries, [annotation('a', B, 'resolved'), annotation('b', B), annotation('c', A)]);
});

test('saving and moving the same chapter serialize; a stale pathname is not recreated', async (t) => {
  const root = await workspace(t);
  await put(root, A, 'old');
  await Promise.all([saveDocument(root, A, 'latest'), renameIn(root, A, B)]);
  assert.equal(await content(root, B), 'latest');
  await assert.rejects(saveDocument(root, A, 'do not recreate'), { status: 404 });
  await assert.rejects(content(root, A), { code: 'ENOENT' });
});

test('two writers with the same timeline revision cannot silently overwrite one another', async (t) => {
  const root = await workspace(t);
  const { revision } = await readTimelineVersion(root);
  const results = await Promise.allSettled([
    saveTimelineVersion(root, [event('one')], revision),
    saveTimelineVersion(root, [event('two')], revision),
  ]);
  const ok = results.filter((item) => item.status === 'fulfilled');
  const failed = results.filter((item) => item.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.status, 409);
  assert.equal(failed[0].reason.details.conflict, 'timeline');
  assert.deepEqual(await readTimelineVersion(root), ok[0].value);
});

test('timeline preserves order and partial edits; deletion removes dangling links', async (t) => {
  const root = await workspace(t);
  const valid = { target: 'other', kind: 'impact' };
  await writeTimeline(root, [
    event('main', { order: 9, description: 'keep', type: 'turning', links: [valid, valid, { target: 'main' }, { target: 'missing' }] }),
    event('other', { order: 4 }),
  ]);
  const added = await mutateTimeline(root, 'add', event('third'));
  assert.equal(added.event.order, 10);
  const updated = await mutateTimeline(root, 'update', { id: 'main', date: '次年' });
  assert.equal(updated.event.order, 9);
  assert.equal(updated.event.description, 'keep');
  assert.equal(updated.event.type, 'turning');
  assert.deepEqual(updated.event.links, [valid]);
  await mutateTimeline(root, 'remove', { id: 'other' });
  const before = await readTimelineVersion(root);
  assert.deepEqual(before.events[0].links, []);
  await assert.rejects(writeTimeline(root, [event('dup'), event('dup')]), { status: 400 });
  await assert.rejects(writeTimeline(root, [{ id: 'empty', title: ' ' }]), { status: 400 });
  await assert.rejects(writeTimeline(root, Array.from({ length: 401 }, (_, i) => event(String(i)))), { status: 400 });
  assert.deepEqual(await readTimelineVersion(root), before);
});

test('Host HTTP timeline: version handshake, book identity, required revision, and stale 409', async (t) => {
  const root = await workspace(t);
  const previous = process.env.MOSHU_SETTINGS;
  process.env.MOSHU_SETTINGS = path.join(root, 'settings.json');
  await writeFile(process.env.MOSHU_SETTINGS, JSON.stringify({ projectDir: root }));
  t.after(() => {
    if (previous === undefined) delete process.env.MOSHU_SETTINGS;
    else process.env.MOSHU_SETTINGS = previous;
  });
  const server = createServer(createHandler({ get() {}, logger: { warn() {} } }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/moshu';
  const get = (at) => fetch(url + at);
  const post = (at, value, bookId) => fetch(url + at, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bookId ? { 'X-Moshu-Book': encodeURIComponent(bookId) } : {}) },
    body: JSON.stringify(value),
  });
  assert.equal((await (await get('/health')).json()).apiVersion, API_VERSION);
  const created = await post('/books', { name: '写作样本' });
  assert.equal(created.status, 201, await created.clone().text());
  const { book } = await created.json();
  const original = await (await get('/timeline')).json();
  assert.equal(original.bookId, book.id);
  assert.match(original.revision, /^[a-f0-9]{64}$/);
  assert.equal((await post('/timeline', { events: [] }, 'wrong-book')).status, 409);
  assert.equal((await post('/timeline', { events: [] }, book.id)).status, 428);
  const saved = await post('/timeline', { expectedRevision: original.revision, events: [event('http')] }, book.id);
  assert.equal(saved.status, 200, await saved.clone().text());
  const stale = await post('/timeline', { expectedRevision: original.revision, events: [] }, book.id);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).conflict, 'timeline');
  assert.equal((await (await get('/timeline')).json()).events[0].id, 'http');
});
