'use strict';

/**
 * 总览：这本书现在什么状态。
 *
 * 原来的「创作模式」页只是一段说明 + 一个按钮（还依赖宿主不一定有的 startSession），
 * 打开它得不到任何信息。这里换成真正由数据驱动的总览：进度、章节表、最近改动。
 */

const React = require('react');
const icons = require('../icons');
const css = require('./Overview.css');

const h = React.createElement;

function metadata(content, key) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content || ''));
  if (!match) return '';
  const line = new RegExp('^' + key + ':\\s*(.+)$', 'm').exec(match[1]);
  return line ? line[1].trim() : '';
}

/** 正文字数估算：不把文件头和标题当作正文。 */
function charsOf(content) {
  const body = String(content || '').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trimStart().replace(/^#\s+[^\r\n]*(?:\r?\n|$)/, '');
  return Array.from(body.replace(/\s/g, '')).length;
}

function Overview(props) {
  const documents = Array.isArray(props.documents) ? props.documents : [];
  const project = props.project || {};
  const onNavigate = props.onNavigate || function () {};
  const onOpenDocument = props.onOpenDocument || function () {};
  const onOpenChapter = typeof props.onOpenChapter === 'function' ? props.onOpenChapter : function () {};

  const chapters = documents
    .filter(function (doc) { return doc && (doc.type === 'chapter' || /^chapters\/.*\.md$/i.test(String(doc.path || ''))); })
    .slice()
    .sort(function (a, b) { return String(a.path).localeCompare(String(b.path)); });

  const referenceDocs = documents.filter(function (doc) { return chapters.indexOf(doc) === -1; });

  const total = chapters.reduce(function (sum, doc) { return sum + charsOf(doc.content); }, 0);
  const done = chapters.filter(function (doc) { return metadata(doc.content, 'status') === '已完成'; }).length;
  const statusOf = (doc) => metadata(doc.content, 'status') === '已完成' ? '已完成' : charsOf(doc.content) ? '草稿' : '未开始';
  const writing = chapters.filter((doc) => statusOf(doc) === '草稿').length;
  const empty = chapters.length - done - writing;
  const chapterPaths = new Set(chapters.map((doc) => doc.path));
  const open = (project.annotations || []).filter((note) => note && note.status === 'open' && chapterPaths.has(note.documentPath));
  const reviewChapter = chapters.find((doc) => open.some((note) => note.documentPath === doc.path));
  const latestChapter = [...chapters].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
  const progress = chapters.length ? Math.round((done / chapters.length) * 100) : 0;

  const recent = documents
    .filter(function (doc) { return doc && doc.updatedAt; })
    .slice()
    .sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); })
    .slice(0, 6);

  function titleOf(doc) {
    const heading = /^#\s+(.+)$/m.exec(String(doc.content || ''));
    return heading ? heading[1].trim() : String(doc.title || doc.path || '');
  }

  function openChapter(doc) {
    /* 优先让外壳的 Editor 打开它（会带着草稿/冲突状态），否则退回文档 id。 */
    onOpenChapter(doc.id);
  }

  return h(
    'div',
    { className: 'moshu-root overview-page' },
    h('style', { dangerouslySetInnerHTML: { __html: css } }),

    h('section', { className: 'ov-hero' },
      h('span', { className: 'ov-eyebrow' }, '作者工作台'),
      h('h2', null, project.name || '当前作品'),
      h('div', { className: 'ov-next' },
        h('button', { type: 'button', className: 'ov-next-primary', onClick: () => latestChapter ? openChapter(latestChapter) : onNavigate('write') },
          h('strong', null, latestChapter ? '继续写作' : '开始第一章'),
          h('span', null, latestChapter ? titleOf(latestChapter) : '打开创作空间，新建章节')),
        h('button', { type: 'button', onClick: () => reviewChapter ? openChapter(reviewChapter) : onNavigate('tasks') },
          h('strong', null, reviewChapter ? '处理批注' : '查看审阅'),
          h('span', null, open.length ? open.length + ' 条未处理批注' : '查看 AI 审阅与执行记录')),
        h('button', { type: 'button', onClick: () => onNavigate('outline') },
          h('strong', null, '梳理故事'), h('span', null, '展开大纲和章节安排')),
        h('button', { type: 'button', onClick: () => onNavigate('library') },
          h('strong', null, '查找设定'), h('span', null, '人物、地点、势力与世界规则')),
      ),
    ),

    h(
      'section',
      { className: 'ov-stats' },
      h('div', { className: 'ov-stat' }, h('span', null, '章节'), h('strong', null, chapters.length)),
      h('div', { className: 'ov-stat' }, h('span', null, '正文字数（估算）'), h('strong', null, total.toLocaleString())),
      h('div', { className: 'ov-stat' }, h('span', null, '已完成'), h('strong', null, done)),
      h('div', { className: 'ov-stat' }, h('span', null, '未开始'), h('strong', null, empty)),
      h('div', { className: 'ov-stat' }, h('span', null, '资料'), h('strong', null, referenceDocs.length)),
    ),

    h(
      'section',
      { className: 'ov-progress' },
      h('div', { className: 'ov-progress-head' },
        h('span', null, '成稿进度'),
        h('b', null, progress + '%'),
      ),
      h('div', { className: 'ov-progress-track', role: 'progressbar', 'aria-valuenow': progress, 'aria-valuemin': 0, 'aria-valuemax': 100 },
        h('i', { style: { width: progress + '%' } }),
      ),
      h('p', null, done + ' 章已完成 · ' + writing + ' 章草稿 · ' + (chapters.length - done - writing) + ' 章未开始'),
    ),

    h(
      'section',
      { className: 'ov-block' },
      h('div', { className: 'ov-block-head' }, h(icons.BookOpen, { size: 15 }), h('h2', null, '章节')),
      chapters.length
        ? h('ul', { className: 'ov-chapters' }, chapters.map(function (doc, index) {
          const status = statusOf(doc);
          return h('li', { key: doc.id || doc.path },
            h('button', { type: 'button', className: 'ov-chapter', onClick: function () { openChapter(doc); } },
              h('span', { className: 'ov-chapter-no' }, String(index + 1).padStart(2, '0')),
              h('span', { className: 'ov-chapter-title' }, titleOf(doc)),
              h('span', { className: 'ov-chapter-words' }, charsOf(doc.content).toLocaleString() + ' 字'),
              h('span', { className: 'ov-chapter-status is-' + status }, status),
            ),
          );
        }))
        : h('p', { className: 'ov-empty' }, '还没有章节'),
    ),

    h(
      'section',
      { className: 'ov-block' },
      h('div', { className: 'ov-block-head' }, h(icons.Activity, { size: 15 }), h('h2', null, '最近改动')),
      recent.length
        ? h('ul', { className: 'ov-recent' }, recent.map(function (doc) {
          return h('li', { key: doc.id || doc.path },
            h('button', { type: 'button', onClick: function () { onOpenDocument(doc); } },
              h('span', { className: 'ov-recent-title' }, titleOf(doc)),
              h('span', { className: 'ov-recent-path' }, String(doc.path || '')),
            ),
          );
        }))
        : h('p', { className: 'ov-empty' }, '还没有文档'),
    ),
  );
}

module.exports = { Overview: Overview };
