import MarkdownIt from 'markdown-it';
import cjkFriendly from 'markdown-it-cjk-friendly';
import hljs from 'highlight.js';
import path from 'node:path';
import { NOTE_LINE_RE } from './notes.js';
import { normalizeGlossaryName, type GlossaryIndex } from './glossary.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const anchorModule = require('markdown-it-anchor');
const emojiModule = require('markdown-it-emoji');
const taskListsModule = require('markdown-it-task-lists');
const footnoteModule = require('markdown-it-footnote');

const anchor = (anchorModule as any).default || anchorModule;
const emoji = (emojiModule as any).full || (emojiModule as any).default?.full || emojiModule;
const taskLists = (taskListsModule as any).default || taskListsModule;
const footnote = (footnoteModule as any).default || footnoteModule;
const grayMatter = (() => {
  const m = require('gray-matter');
  return m.default || m;
})();

/** 目录条目里的一段内容：纯文本，或需要前端用 KaTeX 渲染的行内公式。 */
export interface TocPart { type: 'text' | 'math'; value: string; }
export interface TocHeading {
  level: number;
  /** 纯文本（实体已解码、公式为 LaTeX 原文）：无 parts 时直接显示，也用于无障碍标签。 */
  text: string;
  id: string;
  /** 仅在标题里出现公式时给出：有序片段，前端据此在目录中渲染 KaTeX。 */
  parts?: TocPart[];
}
/** 浮层里的一条术语定义（服务端已渲染成 HTML）。 */
export interface GlossaryDefPayload { source: string; html: string; }
/** 一个名字 → 主名称 / 别名 / 前 N 条定义（见 specs/glossary/spec.md）。 */
export interface GlossaryTermPayload { names: string[]; defs: GlossaryDefPayload[]; total: number; }
/** 本次渲染用到的术语定义（只带命中的名字，避免把整张表塞进每篇文档）。 */
export interface GlossaryPayload { version: string; terms: Record<string, GlossaryTermPayload>; }

export interface RenderResult {
  html: string;
  headings: TocHeading[];
  /** 本文档命中的术语定义；没有命中时省略。 */
  glossary?: GlossaryPayload;
  /** 术语表集合版本（无术语表时为空串），前端轮询据此刷新已打开文档。 */
  glossaryVersion?: string;
}

const md = MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: false,
  highlight(str: string, lang: string): string {
    if (lang === 'mermaid') {
      return `<pre class="mermaid-src"><code class="language-mermaid">${md.utils.escapeHtml(str)}</code></pre>`;
    }
    if (lang && hljs.getLanguage(lang) && str.length < 50000) {
      try {
        return `<pre class="hljs"><code class="language-${lang}">${hljs.highlight(str, { language: lang, ignoreIllegals: true }).value}</code></pre>`;
      } catch { /* ignore */ }
    }
    return `<pre class="hljs"><code>${md.utils.escapeHtml(str)}</code></pre>`;
  },
});

md.use(anchor, {
  level: [1, 2, 3, 4, 5, 6],
  // 默认取词只认 text/code_inline：整条标题就是一个公式（`### $F_1$`）时会得到空 slug → id=""，
  // 这类标题既进不了目录也点不动。默认取词为空时兜底把公式源码算进去。
  getTokensText: (tokens: any[]) => {
    const text = tokens
      // glossary_term 是术语表插件切出来的文本片段：标题的 anchor id 必须把它算进去，
      // 否则 `# CLIP 是什么` 的 id 会退化成「是什么」，目录跳转就丢了前半句。
      .filter((t) => t.type === 'text' || t.type === 'code_inline' || t.type === 'glossary_term')
      .map((t) => t.content)
      .join('');
    if (text.trim()) return text;
    return tokens
      .filter((t) => t.type === 'math_inline' || t.type === 'math_block')
      .map((t) => t.content)
      .join('');
  },
  slugify: (s: string) =>
    s.toLowerCase().trim().replace(/<[^>]+>/g, '').replace(/[^\w\u4e00-\u9fff\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, ''),
});
md.use(emoji);
md.use(taskLists, { enabled: true });
md.use(footnote);
md.use(frontmatterPlugin);
// CJK-friendly 强调（opt-in 的 CommonMark 修订草案，见 specs/cjk-friendly-emphasis/spec.md）：
// 不加这一条时 `**"中文"**中文`、`汉字**（括号）**汉字` 这类写法会退化成字面 `**`
// （CommonMark 的 left/right-flanking 规则假设词与标点间有空格，见 commonmark-spec#650）。
// 该插件只在中/日/韩字符与 CJK 标点相邻时生效，CommonMark 官方 652 例输出不变。
md.use(cjkFriendly);
md.use(katexPlugin);
md.use(wikilinkPlugin);
md.use(notePlugin);
md.use(glossaryPlugin);
md.use(srcLinePlugin);
md.use(tableScrollPlugin);

/**
 * 围栏代码块的原始行号锚点。
 *
 * markdown-it 的 fence 规则有个特例：`options.highlight` 返回以 `<pre` 开头的字符串时，
 * 它把这段字符串**原样返回，token 上的属性全部丢掉**（`fence` 的 renderer 直接 return）。
 * 本项目的块编辑器与正文右键笔记都靠 `data-line-*` 定位，所以这里把锚点补回第一个 `<pre>`。
 * mermaid 围栏（`<pre class="mermaid-src">`）走的是同一个规则，一并修好。
 */
const defaultFenceRenderer = (md as any).renderer.rules.fence;
(md as any).renderer.rules.fence = (tokens: any[], idx: number, options: any, env: any, self: any) => {
  const out: string = defaultFenceRenderer(tokens, idx, options, env, self);
  const start = tokens[idx].attrGet('data-line-start');
  const end = tokens[idx].attrGet('data-line-end');
  if (!start || !end || !out.startsWith('<pre')) return out;
  return out.replace(/^<pre/, `<pre data-line-start="${start}" data-line-end="${end}"`);
};

/**
 * 笔记行（`> note: 内容`）→ 笔记卡片（见 specs/notes/spec.md）。
 *
 * 必须排在 blockquote 之前，否则这一行会先被当成普通引用块吃掉。
 * 卡片上带三个 data 属性，供前端就地编辑（详见 specs/notes/plan.md）：
 *   - data-note-line：笔记所在行号（1-based）
 *   - data-note-raw ：笔记正文的**原始 markdown**（编辑器初值，不能从渲染结果反推）
 *   - data-line-start / data-line-end：与普通块统一的行号锚点
 */
function notePlugin(md: MarkdownIt) {
  md.block.ruler.before('blockquote', 'md_note', (state: any, startLine: number, endLine: number, silent: boolean) => {
    const from = state.bMarks[startLine];
    const to = state.eMarks[startLine];
    const rawLine = state.src.slice(from, to);
    const m = NOTE_LINE_RE.exec(rawLine);
    if (!m) return false;
    if (silent) return true;
    const token = state.push('md_note', 'div', 0);
    token.block = true;
    token.content = m[1];
    token.map = [startLine, startLine + 1];
    token.attrSet('data-note-line', String(startLine + 1));
    token.attrSet('data-note-raw', m[1]);
    token.attrSet('data-line-start', String(startLine + 1));
    token.attrSet('data-line-end', String(startLine + 1));
    state.line = startLine + 1;
    return true;
  });

  md.renderer.rules.md_note = (tokens: any[], idx: number, _options: any, env: any) => {
    const t = tokens[idx];
    const raw = String(t.attrGet('data-note-raw') ?? '');
    return (
      `<div class="md-note" data-note-line="${md.utils.escapeHtml(t.attrGet('data-note-line') || '')}"` +
      ` data-note-raw="${md.utils.escapeHtml(raw)}"` +
      ` data-line-start="${md.utils.escapeHtml(t.attrGet('data-line-start') || '')}"` +
      ` data-line-end="${md.utils.escapeHtml(t.attrGet('data-line-end') || '')}">` +
      `<div class="md-note-label">笔记</div>` +
      `<div class="md-note-body">${renderNoteBody(md, raw, env)}</div>` +
      `</div>\n`
    );
  };
}

/**
 * 术语表插件：把正文 / 标题 / 笔记卡片里命中的术语名包成
 * `<span class="glossary-term" data-glossary="…">`，悬浮定义由前端读取
 * 本次渲染响应里的 glossary payload（见 specs/glossary/spec.md）。
 *
 * 只处理 inline 的 text token：代码块（fence/code_block）与行内代码（code_inline）
 * 本来就不是 text；链接文字按 link 深度跳过。真正决定「同起点长词优先」的是
 * glossary.ts 里的 matcher（alternatives 按长度降序），这里只负责切分。
 */
function glossaryPlugin(md: MarkdownIt) {
  md.core.ruler.after('inline', 'glossary_terms', (state: any) => {
    const index = state.env?.glossary as GlossaryIndex | undefined;
    if (!index || !index.names.size) return;
    for (const block of state.tokens) {
      if (block.type !== 'inline' || !block.children) continue;
      wrapGlossaryChildren(state.Token, block.children, index);
    }
  });

  md.renderer.rules.glossary_term = (tokens: any[], idx: number, _options: any, env: any) => {
    const token = tokens[idx];
    const key = token.attrGet('data-glossary') || '';
    if (env && env.glossaryUsed instanceof Set) env.glossaryUsed.add(key);
    return (
      `<span class="glossary-term" data-glossary="${md.utils.escapeHtml(key)}">` +
      `${md.utils.escapeHtml(token.content)}</span>`
    );
  };
}

/** 在 inline children 里切分 text token（链接文字与代码不参与）。 */
function wrapGlossaryChildren(TokenCtor: any, children: any[], index: GlossaryIndex): void {
  let linkDepth = 0;
  for (let i = 0; i < children.length; i++) {
    const token = children[i];
    if (token.type === 'link_open') { linkDepth++; continue; }
    if (token.type === 'link_close') { linkDepth = Math.max(0, linkDepth - 1); continue; }
    if (linkDepth > 0) continue;
    if (token.type !== 'text' || !token.content) continue;
    const parts = splitGlossaryText(TokenCtor, token.content, index);
    if (!parts) continue;
    children.splice(i, 1, ...parts);
    i += parts.length - 1;
  }
}

/** 一段纯文本按术语切分成 text / glossary_term 序列；没有命中返回 null。 */
function splitGlossaryText(TokenCtor: any, text: string, index: GlossaryIndex): any[] | null {
  const matcher = index.matcher;
  matcher.lastIndex = 0; // 共享的 g 正则：每个 text token 都从头扫
  const out: any[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    const matched = match[0];
    if (!matched) { matcher.lastIndex++; continue; } // 防御空匹配死循环
    if (match.index > last) out.push(makeTextToken(TokenCtor, text.slice(last, match.index)));
    const term = makeTextToken(TokenCtor, matched);
    term.type = 'glossary_term';
    term.attrSet('data-glossary', normalizeGlossaryName(matched));
    out.push(term);
    last = match.index + matched.length;
  }
  if (!last) return null;
  if (last < text.length) out.push(makeTextToken(TokenCtor, text.slice(last)));
  return out;
}

function makeTextToken(TokenCtor: any, content: string): any {
  const token = new TokenCtor('text', '', 0);
  token.content = content;
  return token;
}

/** 笔记卡片（`> note:`）的正文渲染：复用同一套切分，让笔记里的术语也有下划线。 */
function renderNoteBody(md: MarkdownIt, raw: string, env: any): string {
  const index = (env && env.glossary) as GlossaryIndex | undefined;
  if (!index || !index.names.size) return md.renderInline(raw, env);
  const parsed = md.parseInline(raw, env) as any[];
  const inline = parsed.find((token) => token.type === 'inline');
  if (!inline || !inline.children) return md.renderInline(raw, env);
  const TokenCtor = tokenCtor(md);
  if (!TokenCtor) return md.renderInline(raw, env);
  wrapGlossaryChildren(TokenCtor, inline.children, index);
  return md.renderer.renderInline(inline.children, md.options, env);
}

// markdown-it 包入口没导出 Token 构造器；用一个最小 parse 取一次即可。
let cachedTokenCtor: any = null;
function tokenCtor(md: MarkdownIt): any {
  if (cachedTokenCtor) return cachedTokenCtor;
  cachedTokenCtor =
    (md.parse('x', {}) as any[]).find((token) => token.type === 'inline')?.constructor || null;
  return cachedTokenCtor;
}

/**
 * 给每个顶层块打上源文件行号锚点：前端右键「插入笔记」时据此知道
 * 「插在这个块之后的一行」，不靠文本模糊匹配（详见 specs/notes/plan.md）。
 * data-line-start = 块首行（1-based），data-line-end = 块末行的行号（含）。
 */
function srcLinePlugin(md: MarkdownIt) {
  md.core.ruler.push('src_line_attrs', (state: any) => {
    for (const token of state.tokens) {
      if (!token.map || token.level !== 0 || token.nesting < 0) continue;
      if (token.type === 'inline' || token.type === 'md_note') continue;
      token.attrSet('data-line-start', String(token.map[0] + 1));
      token.attrSet('data-line-end', String(token.map[1]));
    }
  });
}

/**
 * 超宽表格的横向滚动容器 + 单元格换行上限（见 specs/wide-tables/）。
 *
 * 背景：markdown-it 直接产出 `<table>`，正文列宽只有 ~980px。列数一多，浏览器的自动表格布局
 * 会按「各列内容长度」的比例摊这 980px——12 列的长文台账里 `#`、`决定性` 这类短列只剩
 * 30~40px（约一个汉字宽），整表还顶着正文宽度、没有横向滚动条。
 *
 * 做法：
 *   - 表格外面包一层 `.md-table-wrap`（`overflow-x: auto`）：表格按内容变宽、在本层横向滚动，
 *     纵向滚动与正文共用一个滚动条；
 *   - 单元格内容再包一层 `.md-cell`（`max-width: 32em`）：`max-width` 对 `td` 在自动表格布局里
 *     不生效，只有包一层块级元素才顶得住；不包的话长句单元格会变成一行几百上千像素。
 *
 * 行号锚点（`data-line-*`）必须留在最外层元素上：前端按 `.md-content > *` 归块
 * （`web/src/components/doc-editor.tsx` 的 `classifyEl`、`lib/scroll-anchor.ts`、`lib/notes.ts`），
 * 所以把锚点额外复制一份到容器上；表格自身的锚点保持原样（`closest('[data-line-start]')` 照旧能命中）。
 */
function tableScrollPlugin(md: MarkdownIt) {
  const lineAttrs = (token: any) =>
    ['data-line-start', 'data-line-end']
      .map((name) => {
        const value = token.attrGet(name);
        return value == null ? '' : ` ${name}="${value}"`;
      })
      .join('');

  md.renderer.rules.table_open = (tokens: any[], idx: number, options: any, _env: any, self: any) =>
    `<div class="md-table-wrap"${lineAttrs(tokens[idx])}>${self.renderToken(tokens, idx, options)}`;
  md.renderer.rules.table_close = () => '</table></div>';

  for (const [open, close, tag] of [['th_open', 'th_close', 'th'], ['td_open', 'td_close', 'td']] as const) {
    md.renderer.rules[open] = (tokens: any[], idx: number, options: any, _env: any, self: any) =>
      `${self.renderToken(tokens, idx, options)}<div class="md-cell">`;
    md.renderer.rules[close] = () => `</div></${tag}>`;
  }
}

/**
 * 文档顶部的 YAML frontmatter（`---\n...\n---`）→ 默认收起的「文档信息」折叠块。
 *
 * 背景：不加这一条时，markdown-it 会把结尾的 `---` 当成 Setext 标题下划线，
 * 把整块 frontmatter 渲染成一个 <h2>（既难看，又混进右侧目录）。这里在第 0 行命中
 * frontmatter 时整块消费掉；只消费、不删行，所以后续块的行号锚点（笔记定位用）不受影响。
 *
 * 用原生 <details>/<summary> 实现展开/收起，默认不写 open 即收起——前端无需任何 JS。
 */
function frontmatterPlugin(md: MarkdownIt) {
  md.block.ruler.before('hr', 'md_frontmatter', (state: any, _startLine: number, _endLine: number, silent: boolean) => {
    if (state.line !== 0) return false; // 必须是文档第一行
    const lineText = (i: number) =>
      state.src.slice(state.bMarks[i] + state.tShift[i], state.eMarks[i]).trim();
    if (lineText(0) !== '---') return false;
    let close = -1;
    for (let i = 1; i < state.lineMax; i++) {
      const t = lineText(i);
      if (t === '---' || t === '...') { close = i; break; }
    }
    if (close < 0) return false; // 没有闭合分隔线 → 不是 frontmatter，交回默认规则（仍是 <hr>）
    if (silent) return true;
    const token = state.push('md_frontmatter', 'div', 0);
    token.block = true;
    token.map = [0, close + 1]; // 保留真实行号跨度
    token.content = state.src.slice(state.bMarks[1], state.eMarks[close]);
    state.line = close + 1;
    return true;
  });

  md.renderer.rules.md_frontmatter = (tokens: any[], idx: number, _options: any, env: any) => {
    const raw = String(tokens[idx].content || '');
    const esc = (s: string) => md.utils.escapeHtml(s);
    const data = parseFrontmatter(raw);
    const entries = data ? Object.entries(data) : [];

    // 解析失败或为空：退回原样 YAML，至少不丢信息。
    let body: string;
    if (!entries.length) {
      body = `<pre class="md-frontmatter-raw">${esc(raw.replace(/^\n+|\n+$/g, ''))}</pre>`;
    } else {
      body = '<dl class="md-frontmatter-body">' +
        entries.map(([k, v]) => renderFrontmatterRow(md, k, v, env)).join('') +
        '</dl>';
    }

    const date = formatScalar(data?.date);
    const dateHtml = date ? `<span class="md-frontmatter-date">${esc(date)}</span>` : '';
    return (
      `<details class="md-frontmatter">` +
      `<summary class="md-frontmatter-summary">` +
      `<span class="md-frontmatter-chevron" aria-hidden="true"></span>` +
      `<span class="md-frontmatter-label">文档信息</span>` +
      dateHtml +
      `</summary>` +
      body +
      `</details>\n`
    );
  };
}

/** 解析 frontmatter 原始文本；YAML 非法或为空时返回 null（调用方回退到原样显示）。 */
function parseFrontmatter(raw: string): Record<string, unknown> | null {
  try {
    const parsed = grayMatter(`---\n${raw}\n---\n`);
    return (parsed.data as Record<string, unknown>) || {};
  } catch {
    return null;
  }
}

/** YAML 日期（gray-matter 会解析成 Date）与字符串的统一展示形态。 */
function formatScalar(v: unknown): string | undefined {
  if (v instanceof Date) return formatYamlDate(v);
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

function formatYamlDate(d: Date): string {
  const iso = d.toISOString();
  // YAML 里的纯日期（2026-10-08）解析出来是当天 UTC 零点：只显示日期，别带时间。
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('T', ' ').replace(/\.\d+Z$/, '');
}

/** 一行 key/value：字符串值走行内 markdown（链接可点、**加粗**生效），其余转义直出。 */
function renderFrontmatterRow(md: MarkdownIt, key: string, value: unknown, env: any): string {
  const esc = (s: string) => md.utils.escapeHtml(s);
  let valHtml: string;
  if (typeof value === 'string') valHtml = md.renderInline(value, env);
  else if (value instanceof Date) valHtml = esc(formatYamlDate(value));
  else if (value === null || value === undefined) valHtml = '<span class="md-frontmatter-empty">—</span>';
  else if (typeof value === 'object') valHtml = `<code>${esc(JSON.stringify(value))}</code>`;
  else valHtml = esc(String(value));
  return `<div class="md-frontmatter-row"><dt>${esc(key)}</dt><dd>${valHtml}</dd></div>`;
}

// 把 [[目标]] / [[目标|别名]] / [[目标#锚点]] 渲染成可点击链接。
// 目标解析（basename → 真实 urlPath）在前端点击时进行（store.fileIndex）。
function wikilinkPlugin(md: MarkdownIt) {
  const rule = (state: any, silent: boolean): boolean => {
    const src = state.src as string;
    const pos = state.pos as number;
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false; // [[
    let end = pos + 2;
    while (end < state.posMax - 1) {
      if (src.charCodeAt(end) === 0x5d && src.charCodeAt(end + 1) === 0x5d) break;
      end++;
    }
    if (end >= state.posMax - 1) return false; // 没有闭合 ]]
    const raw = src.slice(pos + 2, end);
    if (!raw.trim()) return false;

    let target = raw;
    let alias = '';
    const pipe = raw.indexOf('|');
    if (pipe >= 0) {
      alias = raw.slice(pipe + 1).trim();
      target = raw.slice(0, pipe).trim();
    }
    let anchor = '';
    const hash = target.indexOf('#');
    if (hash >= 0) {
      anchor = target.slice(hash + 1).trim();
      target = target.slice(0, hash).trim();
    }
    if (!target) return false;
    const text = alias || target;

    if (!silent) {
      const token = state.push('wikilink', '', 0);
      token.content = text;
      token.attrSet('class', 'wikilink');
      token.attrSet('data-target', target);
      token.attrSet('data-anchor', anchor);
      token.attrSet('href', '#');
    }
    state.pos = end + 2;
    return true;
  };
  md.inline.ruler.before('emphasis', 'wikilink', rule);

  md.renderer.rules.wikilink = (tokens: any[], idx: number) => {
    const t = tokens[idx];
    const target = md.utils.escapeHtml(t.attrGet('data-target') || '');
    const anchor = md.utils.escapeHtml(t.attrGet('data-anchor') || '');
    const text = md.utils.escapeHtml(t.content);
    return `<a class="wikilink" href="#" data-target="${target}" data-anchor="${anchor}">${text}</a>`;
  };
}

function katexPlugin(md: MarkdownIt) {
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    if (state.src.charCodeAt(start) !== 0x24) return false;
    if (start + 1 < max && state.src.charCodeAt(start + 1) === 0x24) {
      let pos = start + 2;
      while (pos + 1 < max) {
        if (state.src.charCodeAt(pos) === 0x24 && state.src.charCodeAt(pos + 1) === 0x24) {
          const content = state.src.slice(start + 2, pos).trim();
          if (content.length === 0) return false;
          if (!silent) { const token = state.push('math_block', '', 0); token.content = content; }
          state.pos = pos + 2;
          return true;
        }
        if (state.src.charCodeAt(pos) === 0x0a) return false;
        pos++;
      }
      return false;
    }
    if (start + 1 >= max) return false;
    let pos = start + 1;
    while (pos < max) {
      if (state.src.charCodeAt(pos) === 0x24) {
        const content = state.src.slice(start + 1, pos);
        if (content.length === 0) return false;
        if (!silent) { const token = state.push('math_inline', '', 0); token.content = content; }
        state.pos = pos + 1;
        return true;
      }
      if (state.src.charCodeAt(pos) === 0x0a) return false;
      pos++;
    }
    return false;
  });

  md.block.ruler.after('blockquote', 'math_block', (state, startLine, endLine, silent) => {
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    if (pos + 2 > max) return false;
    if (state.src.slice(pos, pos + 2) !== '$$') return false;
    const afterOpen = state.src.slice(pos + 2, max);
    const closeIdx = afterOpen.indexOf('$$');
    if (closeIdx >= 0) {
      const trailing = afterOpen.slice(closeIdx + 2).trim();
      if (trailing.length !== 0) return false;
      const content = afterOpen.slice(0, closeIdx).trim();
      if (content.length === 0) return false;
      if (silent) return true;
      const token = state.push('math_block', '', 0);
      token.content = content;
      token.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    }
    let nextLine = startLine + 1;
    while (nextLine < endLine) {
      const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
      const lineMax = state.eMarks[nextLine];
      if (lineMax - lineStart >= 2 && state.src.slice(lineStart, lineStart + 2) === '$$') {
        if (state.src.slice(lineStart + 2, lineMax).trim().length !== 0) { nextLine++; continue; }
        const content = state.src.slice(pos + 2, lineStart).trim();
        if (content.length === 0) return false;
        if (silent) return true;
        const token = state.push('math_block', '', 0);
        token.content = content;
        token.map = [startLine, nextLine + 1];
        state.line = nextLine + 1;
        return true;
      }
      const lineContent = state.src.slice(lineStart, lineMax).trimEnd();
      if (lineContent.length >= 2 && lineContent.endsWith('$$')) {
        const closePos = lineStart + lineContent.length - 2;
        const content = state.src.slice(pos + 2, closePos).trim();
        if (content.length === 0) return false;
        if (silent) return true;
        const token = state.push('math_block', '', 0);
        token.content = content;
        token.map = [startLine, nextLine + 1];
        state.line = nextLine + 1;
        return true;
      }
      nextLine++;
    }
    return false;
  });
}

(md as any).renderer.rules.math_inline = (tokens: any[], idx: number) =>
  `<span class="katex-math">${md.utils.escapeHtml(tokens[idx].content)}</span>`;
(md as any).renderer.rules.math_block = (tokens: any[], idx: number) => {
  const t = tokens[idx];
  // 数学块是自定义 token：这里手动带上行号锚点，右键才能定位到它。
  const start = t.attrGet('data-line-start');
  const end = t.attrGet('data-line-end');
  const anchor = start && end ? ` data-line-start="${start}" data-line-end="${end}"` : '';
  return `<span class="katex-block"${anchor}>${md.utils.escapeHtml(t.content)}</span>\n`;
};

const defaultImageRenderer = (md as any).renderer.rules.image ||
  ((tokens: any[], idx: number, options: any, _env: any, self: any) => self.renderToken(tokens, idx, options));
(md as any).renderer.rules.image = (tokens: any[], idx: number, options: any, env: any, self: any) => {
  const token = tokens[idx];
  const src = token.attrGet('src');
  const baseDir = (env && env.baseDir) || '';
  if (src && !/^(https?:|data:|#|\/\/)/i.test(src) && !src.startsWith('/')) {
    const abs = path.posix.normalize(path.posix.join(baseDir, src));
    token.attrSet('src', '/api/asset' + abs);
  }
  return defaultImageRenderer(tokens, idx, options, env, self);
};

/**
 * 正文里指向本地「非 md 文件」的相对链接（互动 HTML、PDF、CSV、脚本源码…）：
 * 改写成绝对 `/api/asset/<文档目录相对路径>`，交给 `/api/asset/*` 内联返回。
 *
 * 为什么必须改写：前端 SPA 会把地址栏重写成 `/set/<id>`，浏览器对**相对 href** 会以
 * `/set/<id>` 为基址解析 → `interactive/xxx.html` 变成 `/set/interactive/xxx.html`，
 * 落到 SPA 兜底后被重定向回默认空间（看着像「点了链接被重定向」）。在服务端按文档目录
 * （`env.baseDir`）改写为绝对路径，行为与图片一致，且无需改前端。
 *
 * 只处理「相对 + 带扩展名 + 非 md」的链接：外部链接/协议、绝对路径、纯锚点、`[[双链]]`、
 * 无扩展名的相对文档链接一概不动（后者由前端文档路由自己解析）。
 */
const defaultLinkOpenRenderer = (md as any).renderer.rules.link_open ||
  ((tokens: any[], idx: number, options: any, _env: any, self: any) => self.renderToken(tokens, idx, options));
(md as any).renderer.rules.link_open = (tokens: any[], idx: number, options: any, env: any, self: any) => {
  const token = tokens[idx];
  if (token.attrs && token.attrIndex('href') >= 0) {
    const href = token.attrs[token.attrIndex('href')][1] as string;
    const next = rewriteLocalAssetHref(href, (env && env.baseDir) || '');
    if (next) token.attrs[token.attrIndex('href')][1] = next;
  }
  return defaultLinkOpenRenderer(tokens, idx, options, env, self);
};

/** 见上方 link_open 规则说明；不满足改写条件时返回 null（保持原 href）。 */
function rewriteLocalAssetHref(href: string, baseDir: string): string | null {
  if (!href || !baseDir) return null;
  // 外链 / 协议 / 绝对路径 / 协议相对 / 纯锚点：交给浏览器（绝对路径本就能正确解析）
  if (/^(?:https?:|mailto:|tel:|data:|javascript:|blob:|#)/i.test(href)) return null;
  if (href.startsWith('/')) return null;
  const cut = href.search(/[?#]/);
  const pathPart = cut >= 0 ? href.slice(0, cut) : href;
  const suffix = cut >= 0 ? href.slice(cut) : '';
  if (!pathPart) return null;
  if (/\.(md|markdown)$/i.test(pathPart)) return null; // md 走前端文档路由（会带上 #锚点）
  const lastSeg = pathPart.split('/').pop() || '';
  if (!lastSeg.includes('.')) return null; // 无扩展名当文档链接，交给前端
  const abs = path.posix.normalize(path.posix.join(baseDir, pathPart));
  return '/api/asset' + abs + suffix;
}

// 标题内容用 [\s\S]：行内位置的 `$$…$$` 走 math_block 渲染器，会在 </hN> 前留一个换行。
const headingRegex = /<h([1-6])\s+id="([^"]+)"[^>]*>([\s\S]+?)<\/h[1-6]>/g;

// 正文里的公式占位符（见 katexPlugin 的 renderer 规则）。
const katexSpanRegex = /<span class="katex-(?:math|block)"[^>]*>([\s\S]*?)<\/span>/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

function fromCodePoint(code: number): string | null {
  try {
    return String.fromCodePoint(code);
  } catch {
    return null;
  }
}

/**
 * 还原 markdown-it escapeHtml 出来的实体。
 *
 * 目录直接用标题 HTML 去标签后的文本，实体（`"` → `&quot;`）会原样显示在界面上，
 * 所以要解码一次；只解一次，源码里字面写的 `&quot;`（渲染成 `&amp;quot;`）仍显示为字面量，
 * 与正文的显示语义保持一致。
 */
function decodeEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, dec, hex, named) => {
    if (dec !== undefined) return fromCodePoint(parseInt(dec, 10)) ?? whole;
    if (hex !== undefined) return fromCodePoint(parseInt(hex, 16)) ?? whole;
    const key = String(named).toLowerCase();
    return key in NAMED_ENTITIES ? NAMED_ENTITIES[key] : whole;
  });
}

function pushTextPart(parts: TocPart[], html: string) {
  const value = decodeEntities(html.replace(/<[^>]*>/g, ''));
  if (!value) return;
  const prev = parts[parts.length - 1];
  if (prev && prev.type === 'text') prev.value += value;
  else parts.push({ type: 'text', value });
}

/**
 * 标题的行内 HTML → 目录条目：纯文本 + （有公式时）有序片段。
 *
 * 加粗/代码/链接只取文字；公式单独成段，前端在目录里用 KaTeX 渲染，
 * 而不是把 `E=mc^2` 这样的裸 LaTeX 显示出来。
 */
function headingContent(innerHtml: string): { text: string; parts?: TocPart[] } {
  const parts: TocPart[] = [];
  let hasMath = false;
  let last = 0;
  katexSpanRegex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = katexSpanRegex.exec(innerHtml)) !== null) {
    pushTextPart(parts, innerHtml.slice(last, m.index));
    parts.push({ type: 'math', value: decodeEntities(m[1]) });
    hasMath = true;
    last = m.index + m[0].length;
  }
  pushTextPart(parts, innerHtml.slice(last));
  // math_block 渲染器会补一个换行：裁掉目录条目首尾的空白（中间的照旧，靠 HTML 折叠空格）
  if (parts.length && parts[0].type === 'text') parts[0].value = parts[0].value.replace(/^\s+/, '');
  if (parts.length && parts[0].type === 'text' && !parts[0].value) parts.shift();
  const tail = parts[parts.length - 1];
  if (tail && tail.type === 'text') {
    tail.value = tail.value.replace(/\s+$/, '');
    if (!tail.value) parts.pop();
  }
  const text = parts.map((p) => p.value).join('');
  return hasMath ? { text, parts } : { text };
}

/** 浮层里每个名字最多展示几条定义（同一名字被多处定义时的截断，见 specs/glossary）。 */
const MAX_GLOSSARY_DEFS = 3;

export function renderMarkdown(content: string, baseDir = '', glossary?: GlossaryIndex): RenderResult {
  const env: Record<string, any> = { baseDir };
  const useGlossary = !!(glossary && glossary.names.size);
  if (useGlossary) {
    env.glossary = glossary;
    env.glossaryUsed = new Set<string>();
  }
  const rendered = md.render(content, env);
  const headings: TocHeading[] = [];
  let match: RegExpExecArray | null;
  while ((match = headingRegex.exec(rendered)) !== null) {
    const { text, parts } = headingContent(match[3]);
    const heading: TocHeading = { level: parseInt(match[1], 10), text, id: match[2] };
    if (parts) heading.parts = parts;
    headings.push(heading);
  }

  const result: RenderResult = { html: rendered, headings, glossaryVersion: glossary ? glossary.version : '' };
  if (!useGlossary) return result;

  // 只回传本文档真正命中的术语：定义可能很长，不能把整张术语表塞进每篇文档。
  const used = env.glossaryUsed as Set<string>;
  const terms: Record<string, GlossaryTermPayload> = {};
  for (const key of used) {
    const entry = glossary!.names.get(key);
    if (!entry) continue;
    const defs: GlossaryDefPayload[] = entry.defs.map((def) => ({
      source: def.source,
      // 定义用独立的空 env 渲染：否则定义正文里的术语会被再次标注，甚至递归。
      html: md.render(def.raw, {}),
    }));
    terms[key] = { names: entry.names, defs: defs.slice(0, MAX_GLOSSARY_DEFS), total: defs.length };
  }
  if (Object.keys(terms).length) result.glossary = { version: glossary!.version, terms };
  return result;
}
