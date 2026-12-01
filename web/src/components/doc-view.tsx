import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { X, Star, ListTree, Layers, PanelLeftOpen, Download, Pencil } from 'lucide-react';
import { useStore, type OpenDoc } from '@/state/store';
import { api } from '@/lib/api';
import { downloadDocByPath } from '@/lib/download';
import { bindGlossaryTooltip } from '@/lib/glossary';
import { bindTableZoomButton } from '@/lib/table-zoom-button';
import type { Backlink, NoteRequest, Outlink, RenderResult } from '@/lib/types';
import { cn, stripMdExt } from '@/lib/utils';
import { renderExtras, highlightContent } from '@/lib/markdown-extras';
import { findAnchor, resolveMarkdownLink, resolveWikilink } from '@/lib/doc-links';
import {
  closeActiveNoteEditor,
  flashNote,
  resolveNoteContext,
  startInsertEditor,
  startNoteEditor,
  type NoteContextTarget,
} from '@/lib/notes';
import {
  captureScrollAnchor,
  restoreScrollAnchor,
  shiftAnchorLine,
  type ScrollAnchor,
} from '@/lib/scroll-anchor';
import {
  flushScrollPositions,
  getScrollPos,
  readScrollPos,
  setScrollPos,
  settleElementTop,
  settleScrollPos,
} from '@/lib/scroll-positions';
import { patchNoteCard } from '@/lib/note-patch';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useElementSize } from '@/hooks/use-element-size';
import { prefetchEditorChunk } from '@/lib/prefetch-editor';
import { GraphView } from './graph-view';
import { DocEditor, type DocEditorHandle, type EditorDraft } from './doc-editor';
import { EDITOR_MODES, type EditorMode } from './rich-editor-types';
import { TocPanel } from './toc-panel';
import { TableZoom, type TableZoomTarget } from './table-zoom';
import {
  MD_MAX_WIDTH,
  PADDING_X,
  TOC_FLOAT_BREAKPOINT,
  TOC_GAP,
} from '@/lib/toc';

interface TabProps {
  doc: OpenDoc;
  active: boolean;
  showFilename: boolean;
  /** 这篇文档正在编辑且未保存：tab 上点一个小圆点。 */
  dirty?: boolean;
  onActivate: () => void;
  onClose: () => void;
}

// 已渲染正文的 DOM 缓存上限（按文档篇数，LRU 淘汰），避免长时间浏览把内存撑大。
const DOM_CACHE_MAX = 12;
/** 正文滚动时记录阅读位置的节流窗口（落盘另有 300ms 去抖，见 lib/scroll-positions.ts） */
const SCROLL_SAVE_DELAY = 200;
/** 工具型「文档」（图谱等）没有正文块，记阅读位置没意义 */
const isToolPath = (path: string | null): boolean => !!path && path.startsWith('/__tools__/');

function SortableTab({ doc, active, showFilename, dirty, onActivate, onClose }: TabProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: doc.path,
  });
  const style = { transform: CSS.Transform.toString(transform), transition };
  const isToolDoc = doc.path.startsWith('/__tools__/');
  const label = showFilename && !isToolDoc ? (stripMdExt(doc.path.split('/').pop() || '') || doc.title) : doc.title;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      data-active={active || undefined}
      className={cn(
        'group flex shrink-0 cursor-grab items-center gap-1.5 rounded-md px-3 py-1 text-sm',
        active
          ? 'bg-muted text-foreground'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
        isDragging && 'z-10 opacity-60',
      )}
    >
      {dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="有未保存的修改" />}
      <span className="max-w-40 truncate" onClick={onActivate}>
        {label}
      </span>
      <button
        type="button"
        className="rounded p-0.5 text-muted-foreground opacity-0 hover:bg-muted-foreground/20 hover:text-foreground group-hover:opacity-100"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        title="关闭"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function DocView({ onOpenSidebar }: { onOpenSidebar?: () => void }) {
  const {
    openDocs,
    activeDoc,
    activateDoc,
    closeDoc,
    reorderDocs,
    activeRender,
    cacheRender,
    activeQuery,
    dataVersion,
    openDoc,
    toggleFavorite,
    isFavorite,
    showFilename,
    mdTheme,
    mermaidTheme,
    tocWidth,
    tocExpandTo,
    tocOpenAll,
    fileIndex,
    scrollTarget,
    clearScrollTarget,
    editingPaths,
    dirtyByPath,
    beginEdit,
    endEdit,
    setEditingDirty,
    activeSetId,
    docStat,
  } = useStore();

  const contentRef = useRef<HTMLDivElement>(null);
  // 已渲染正文的 DOM 缓存（键 = 路径\0HTML）：切走时把整块正文节点存起来，切回时整块挪回，
  // 跳过 innerHTML 重注入与 KaTeX/mermaid 二次渲染 —— 切 tab / 切 set 零延迟、不闪。
  const domCacheRef = useRef<Map<string, DocumentFragment>>(new Map());
  const restoredFromCacheRef = useRef(false);
  const tabsBarRef = useRef<HTMLDivElement>(null);
  // 上一次生效的 mermaid 主题：用于区分「首次挂载」和「用户真的换了主题」。
  const prevMermaidThemeRef = useRef(mermaidTheme);
  const { ref: contentAreaRef, width: contentWidth } = useElementSize<HTMLDivElement>();

  // 预热编辑器 chunk：页面空闲后一次；悬停「编辑」按钮时也触发（两者都幂等）。
  // 这样点下去时 Crepe 的 JS/CSS 已经在缓存里，不再出现「转圈等下载」。
  useEffect(() => {
    const t = window.setTimeout(prefetchEditorChunk, 1500);
    return () => window.clearTimeout(t);
  }, []);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [outlinks, setOutlinks] = useState<Outlink[]>([]);
  const [tocOpen, setTocOpen] = useState(true);
  const [downloading, setDownloading] = useState(false);
  // 正文右键菜单（插入笔记 / 编辑 / 删除，见 specs/notes/）
  const [noteMenu, setNoteMenu] = useState<NoteContextTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  // 正文编辑态（见 specs/doc-editing/）：草稿全文在 DocEditor 内部，这里只管保存/取消与守卫。
  const editorRef = useRef<DocEditorHandle | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  // 编辑器的三种模式（文档头右侧切换）：分块 / 源码 / Milkdown（Muya 已下线）
  // 进入编辑态默认用 Milkdown（Crepe），其它模式按需切换。
  const [editorMode, setEditorMode] = useState<EditorMode>('milkdown');
  /**
   * 各篇的草稿快照：切走时 DocEditor 卸载前把自己的全文写进这里，切回来再喂回去。
   * 这样多篇可以同时处于编辑态，切 tab 不会丢草稿、也不会被打断。
   */
  const draftsRef = useRef<Map<string, EditorDraft>>(new Map());
  const editing = !!activeDoc && editingPaths.includes(activeDoc);
  const editingDirty = !!activeDoc && !!dirtyByPath[activeDoc];

  // 正文整篇重注入时的滚动锚点：长文档里 content-visibility 的「记忆尺寸」会随替换丢失，
  // 不做补偿的话保存笔记后可视位置会漂移（见 lib/scroll-anchor.ts）。
  const scrollAnchorRef = useRef<{ path: string; anchor: ScrollAnchor } | null>(null);

  const markScrollAnchor = useCallback((shift?: (line: number) => number) => {
    const el = contentRef.current;
    const scroller = contentAreaRef.current;
    if (!el || !scroller || !activeDoc) {
      scrollAnchorRef.current = null;
      return;
    }
    const anchor = captureScrollAnchor(el, scroller);
    scrollAnchorRef.current = anchor
      ? { path: activeDoc, anchor: shift ? { ...anchor, line: shift(anchor.line) } : anchor }
      : null;
  }, [activeDoc]);

  const restoreScroll = useCallback(() => {
    const pending = scrollAnchorRef.current;
    const el = contentRef.current;
    const scroller = contentAreaRef.current;
    // 锚点必须属于当前文档：保存后立刻切文档时，不能把旧锚点套到新正文上。
    if (!pending || pending.path !== activeDoc || !el || !scroller) return;
    restoreScrollAnchor(el, scroller, pending.anchor);
  }, [activeDoc]);

  // 重注入发生在 React 提交阶段，这里在同一个布局帧里把锚点块钉回原位（不等绘制，避免闪一下）。
  useLayoutEffect(() => {
    restoreScroll();
  }, [activeRender, restoreScroll]);

  /**
   * 切入某篇文档 / 刷新后首帧：把它上次的阅读位置恢复回来
   * （行号锚点优先、scrollTop 兜底，见 lib/scroll-positions.ts）。
   * 注入首帧里屏外块还是 content-visibility 的估值高度，所以按「逐帧校准到稳定」恢复，
   * 而不是定一次就完事。
   */
  const scrollRestoreTokenRef = useRef(0);
  const restoreSavedScroll = useCallback(
    (path: string) => {
      const el = contentRef.current;
      const scroller = contentAreaRef.current;
      if (!el || !scroller || !path || isToolPath(path)) return;
      const pos = getScrollPos(activeSetId, path);
      if (!pos) return;
      // 新的一次恢复让上一次还在跑的校准立刻失效（切文档 / 进编辑态后不能继续钉旧锚点）。
      const token = ++scrollRestoreTokenRef.current;
      settleScrollPos(el, scroller, pos, () => scrollRestoreTokenRef.current === token);
    },
    [activeSetId],
  );

  // 正文注入改为**命令式**：`dangerouslySetInnerHTML` 会让 React 在每次渲染缓存更新时
  // 整篇重写 innerHTML（保存笔记时就是它把公式/图表全部打回未渲染状态 → 闪一下）。
  // 现在由这里决定「什么时候真的需要整篇替换」，笔记保存走局部替换（见 note-patch.ts），
  // 只要 key 没变就不再注入；换了容器节点（如切到图谱再切回）也一定会重新注入。
  const appliedHtmlRef = useRef<{ el: HTMLElement; key: string } | null>(null);
  const contentKey = (path: string | null, html: string) => `${path ?? ''}\u0000${html}`;
  // 这一篇的「上次阅读位置」是否已经恢复过：切到别的文档时清空，同篇整篇重注入不重复恢复。
  const restoredPosPathRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const html = activeRender?.html ?? '';
    const key = contentKey(activeDoc, html);
    const applied = appliedHtmlRef.current;
    if (applied && applied.el === el && applied.key === key) return;

    // 这次替换是「换了一篇」还是「同一篇整篇重注入」：两者的滚动处理完全不同。
    const prevPath = applied ? applied.key.slice(0, applied.key.indexOf('\u0000')) : '';
    const curPath = activeDoc ?? '';
    const sameDoc = !!prevPath && prevPath === curPath;
    const scroller = contentAreaRef.current;

    // 换篇：先把上一篇的阅读位置记下来（此刻正文还是旧文档的 DOM，读到的才是真位置）。
    // 旧文档正处在编辑态时阅读区是隐藏的（读不到位置），不能拿 0 覆盖已有记录；
    // 被关掉的 tab（已不在 openDocs 里）也不记：关掉再打开就该从头读。
    if (
      !sameDoc &&
      prevPath &&
      !isToolPath(prevPath) &&
      scroller &&
      !editingPaths.includes(prevPath) &&
      openDocs.some((d) => d.path === prevPath) &&
      el.getClientRects().length > 0
    ) {
      setScrollPos(activeSetId, prevPath, readScrollPos(el, scroller));
    }

    // 同一篇整篇重注入（保存笔记 / 外部改动）才保留原来的滚动锚点补偿；
    // 换篇时旧锚点不能套到新正文上。
    if (sameDoc) markScrollAnchor();
    else {
      scrollAnchorRef.current = null;
      restoredPosPathRef.current = null;
      // 换篇：上一次的「位置校准」立刻作废，别把旧文档的锚点继续钉到新正文上。
      scrollRestoreTokenRef.current += 1;
    }
    closeActiveNoteEditor();

    const cache = domCacheRef.current;
    // 把上一份已渲染的正文节点整块收进缓存（保留事件监听与 KaTeX/mermaid 渲染成果）。
    // 带关键词高亮（<mark>）的正文与查询词绑定，不入缓存，避免切回时套错高亮。
    if (applied && applied.el === el && el.firstChild && !el.querySelector('mark')) {
      const frag = document.createDocumentFragment();
      while (el.firstChild) frag.appendChild(el.firstChild);
      cache.delete(applied.key);
      cache.set(applied.key, frag); // 重新 set，维持 LRU 顺序
      if (cache.size > DOM_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
    // 命中缓存：整块挪回（消费掉，切走时再存回），不再重注入 / 重渲染。
    // 仅无查询时复用（缓存里存的都是无高亮正文）。
    const cached = activeQuery == null ? cache.get(key) : undefined;
    if (cached) {
      cache.delete(key);
      el.appendChild(cached);
      restoredFromCacheRef.current = true;
    } else {
      el.innerHTML = html;
      restoredFromCacheRef.current = false;
    }
    appliedHtmlRef.current = { el, key };

    if (sameDoc) restoreScroll();
    // 恢复这篇上次的阅读位置：必须等**正文真的有内容**的那次注入（打开文档时先是空
    // html、随后渲染结果到达，两次都会走到这里）；带锚点打开（双链 / ⌘P / 笔记跳转）
    // 时不恢复，位置交给下面的锚点滚动。
    if (
      curPath &&
      !isToolPath(curPath) &&
      el.firstChild &&
      restoredPosPathRef.current !== curPath &&
      scrollTarget?.path !== curPath
    ) {
      restoredPosPathRef.current = curPath;
      restoreSavedScroll(curPath);
    }
  }, [
    activeRender,
    activeDoc,
    activeQuery,
    activeSetId,
    editingPaths,
    openDocs,
    scrollTarget,
    markScrollAnchor,
    restoreScroll,
    restoreSavedScroll,
  ]);

  // 进编辑态时阅读区被隐藏（浏览器会把 scrollTop 归零），退出编辑后把那篇的位置找回来。
  const prevEditingRef = useRef(false);
  useLayoutEffect(() => {
    const wasEditing = prevEditingRef.current;
    prevEditingRef.current = editing;
    if (editing) {
      // 阅读区马上要被隐藏：正在跑的位置校准作废（此时量到的都是 0 高度）。
      scrollRestoreTokenRef.current += 1;
      return;
    }
    if (!wasEditing || !activeDoc) return;
    restoreSavedScroll(activeDoc);
  }, [editing, activeDoc, restoreSavedScroll]);

  // 滚动过程中持续记录当前文档的阅读位置（节流），刷新 / 关页回来能接上。
  useEffect(() => {
    if (!activeDoc || isToolPath(activeDoc) || editing) return;
    const scroller = contentAreaRef.current;
    if (!scroller) return;
    const path = activeDoc;
    let timer: number | null = null;
    const record = () => {
      const el = contentRef.current;
      const sc = contentAreaRef.current;
      // 阅读区被隐藏（编辑态 / 空 set）时量不到真实位置，跳过。
      if (!el || !sc || el.getClientRects().length === 0) return;
      setScrollPos(activeSetId, path, readScrollPos(el, sc));
    };
    const onScroll = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        record();
      }, SCROLL_SAVE_DELAY);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [activeDoc, activeSetId, editing, contentAreaRef]);

  // 关页 / 切后台：把手上的位置立刻落盘（等不到 300ms 去抖）。
  useEffect(() => {
    const saveNow = () => {
      const el = contentRef.current;
      const sc = contentAreaRef.current;
      if (
        el &&
        sc &&
        activeDoc &&
        !isToolPath(activeDoc) &&
        !editing &&
        el.getClientRects().length > 0
      ) {
        setScrollPos(activeSetId, activeDoc, readScrollPos(el, sc));
      }
      flushScrollPositions();
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', saveNow);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [activeDoc, activeSetId, editing]);

  // 工具型「文档」（如图谱）用保留路径 /__tools__/... 打开为 tab
  const isTool = !!activeDoc && activeDoc.startsWith('/__tools__/');

  // 拦截正文里对其它文档的链接：不整页刷新，走 SPA 打开新 tab 并带上锚点位置。
  function onContentClick(e: MouseEvent<HTMLDivElement>) {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;

    // 1) [[双链]]（服务端已渲染成 <a class="wikilink" data-target=... data-anchor=...>）
    if (a.classList.contains('wikilink')) {
      e.preventDefault();
      const wTarget = a.getAttribute('data-target') || '';
      const wAnchor = a.getAttribute('data-anchor') || '';
      const r = resolveWikilink(wTarget, fileIndex);
      if (r) openDoc(r.path, r.title, null, wAnchor || undefined);
      return;
    }

    const href = a.getAttribute('href') || '';
    if (!href) return;

    // 纯 #锚点（同文档内跳转）
    if (href.startsWith('#')) {
      e.preventDefault();
      let anchor = href.slice(1);
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        /* ignore */
      }
      const el = contentRef.current ? findAnchor(contentRef.current, anchor) : null;
      if (el) el.scrollIntoView({ behavior: 'auto', block: 'start' });
      return;
    }

    // 外部链接 / 协议 / 绝对 //：交给浏览器
    if (/^(https?:|mailto:|tel:|data:|javascript:)/i.test(href) || href.startsWith('//')) return;

    // 带非 md 扩展名视为资源（图片/pdf 等）：交给浏览器
    const clean = href.split('#')[0].split('?')[0];
    const lastSeg = clean.split('/').pop() || '';
    if (lastSeg.includes('.') && !/\.(md|markdown)$/i.test(clean)) return;

    // 内部文档链接
    e.preventDefault();
    const { path, anchor } = resolveMarkdownLink(href, activeDoc);
    if (path && fileIndex.has(path)) {
      openDoc(path, fileIndex.get(path)!, null, anchor || undefined);
    }
  }

  // 带锚点打开文档后，等正文渲染进 DOM 再滚动到目标位置。
  useEffect(() => {
    if (!scrollTarget || !activeRender || scrollTarget.path !== activeDoc) return;
    const el = contentRef.current;
    const scroller = contentAreaRef.current;
    if (!el || !scroller) return;
    const targetEl = findAnchor(el, scrollTarget.anchor);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'auto', block: 'start' });
      // 跳一次不够：屏外块的估值高度补齐会把落点顶偏，按「逐帧校准」钉住（见 lib/scroll-positions.ts）。
      const token = ++scrollRestoreTokenRef.current;
      settleElementTop(targetEl, scroller, () => scrollRestoreTokenRef.current === token);
      // 跳到某条笔记（侧栏「笔记」面板）时闪一下，落点才看得见。
      if (targetEl.classList.contains('md-note')) flashNote(targetEl);
    }
    clearScrollTarget();
  }, [activeRender, activeDoc, scrollTarget, clearScrollTarget]);

  // ===== 表格全屏视图（见 specs/table-zoom/）=====
  // 表格 hover 时在表头右上方浮出「全屏」按钮，点开把这张表盖满右侧阅读区。
  // 悬浮按钮是 body 上的单例（lib/table-zoom-button.ts），绑在常驻的 `.md-content` 上即可，
  // 正文被重写/局部替换都不影响它。
  const [tableZoom, setTableZoom] = useState<TableZoomTarget | null>(null);
  const openTableZoom = useCallback((wrap: HTMLElement) => {
    setTableZoom({
      html: wrap.outerHTML,
      rows: wrap.querySelectorAll('tbody tr').length,
      cols: wrap.querySelectorAll('thead th').length,
    });
  }, []);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    return bindTableZoomButton(el, openTableZoom);
  }, [openTableZoom]);

  // 切文档 / 进编辑态就收起：放大视图里的 HTML 是打开那一刻的快照，不能跨文档留着。
  useEffect(() => {
    setTableZoom(null);
  }, [activeDoc, editing]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  // 仅当当前文档还没缓存时才拉取：切换 tab 时已缓存的文档直接无缝显示，不重新请求。
  useEffect(() => {
    if (!activeDoc || activeDoc.startsWith('/__tools__/')) return;
    if (activeRender) return;
    let alive = true;
    api
      .render(activeDoc, { raw: true })
      .then((r) => {
        if (alive) cacheRender(activeDoc, r);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      alive = false;
    };
  }, [activeDoc, activeRender, cacheRender]);

  // 文件更新时只刷新「当前打开的这篇」：状态来自 store 的**唯一**心跳
  // （`GET /api/status?path=`，见 store.tsx），不再单独轮询 /api/stat。
  // 切回已缓存文档时的磁盘校验也在同一个心跳里完成（store 在切文档时立刻补取一次）。
  const renderRef = useRef<RenderResult | null>(activeRender);
  renderRef.current = activeRender;
  // 术语浮层（见 specs/glossary/）：正文是命令式注入/局部替换的，监听绑在常驻容器上，
  // 定义从当前渲染响应里取（重渲染后 renderRef 自动是新值）。
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    return bindGlossaryTooltip(el, () => renderRef.current?.glossary);
  }, []);
  useEffect(() => {
    if (!activeDoc || activeDoc.startsWith('/__tools__/') || editing) return;
    if (!docStat || !docStat.exists || docStat.path !== activeDoc) return;
    const cur = renderRef.current;
    // 还没渲染过：交给上面「首次加载」那个 effect；mtime 与术语表版本都没变：不用重渲染。
    if (!cur) return;
    if (cur.mtimeMs === docStat.mtimeMs && cur.glossaryVersion === docStat.glossaryVersion) return;
    let alive = true;
    void (async () => {
      try {
        const r = await api.render(activeDoc, { raw: true });
        // 外部改动触发的整篇重注入：滚动锚点由注入那一步统一保住（同篇重注入会 markScrollAnchor）。
        if (alive) cacheRender(activeDoc, r);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      alive = false;
    };
  }, [docStat, activeDoc, cacheRender, editing]);

  useEffect(() => {
    if (!activeDoc || activeDoc.startsWith('/__tools__/')) {
      setBacklinks([]);
      setOutlinks([]);
      return;
    }
    let alive = true;
    api
      .backlinks(activeDoc)
      .then((b) => {
        if (alive) setBacklinks(b);
      })
      .catch(() => {
        /* ignore */
      });
    api
      .outlinks(activeDoc)
      .then((o) => {
        if (alive) setOutlinks(o);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      alive = false;
    };
  }, [activeDoc, dataVersion]);

  // 正文二次渲染（数学/图表/关键词高亮）延后到首屏绘制之后，先出正文再“补妆”，
  // 避免长文档在注入 HTML 的同一帧里再做一遍全量扫描。
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !activeRender) return;
    // 命中 DOM 缓存整块挪回的正文，KaTeX/mermaid 与关键词高亮都已处理过：跳过二次渲染，
    // 避免重复处理（否则 mermaid 会重画、关键词会被二次包裹）。
    if (restoredFromCacheRef.current) {
      restoredFromCacheRef.current = false;
      return;
    }
    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      // 数学/图表二次渲染还会改变块高：等它落地后再校正一次锚点，然后清掉本次锚点。
      void renderExtras(el).then(() => {
        if (cancelled) return;
        restoreScroll();
        scrollAnchorRef.current = null;
      });
      highlightContent(el, activeQuery);
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    if (typeof ric === 'function') {
      const id = ric(run, { timeout: 200 });
      return () => { cancelled = true; if (typeof cic === 'function') cic(id); };
    }
    const id = window.setTimeout(run, 0);
    return () => { cancelled = true; window.clearTimeout(id); };
  }, [activeRender, activeQuery, restoreScroll]);

  // mermaid 主题切换后，把正文重置回服务端占位符并整体重渲染，让图表立即换肤。
  // 注意：只在主题真的变了时才执行——挂载时的正文渲染已由上面那个 effect 负责，
  // 这里再渲染一遍会让同一份正文被处理两次（数学公式、图表都会重复）。
  useEffect(() => {
    if (prevMermaidThemeRef.current === mermaidTheme) return;
    prevMermaidThemeRef.current = mermaidTheme;
    const el = contentRef.current;
    if (!el || !activeRender) return;
    markScrollAnchor();
    closeActiveNoteEditor();
    el.innerHTML = activeRender.html;
    void renderExtras(el).then(() => {
      restoreScroll();
      scrollAnchorRef.current = null;
    });
    highlightContent(el, activeQuery);
  }, [mermaidTheme, markScrollAnchor, restoreScroll]);

  // 切换文档时，把当前 tab 滚动到可见位置
  useEffect(() => {
    const bar = tabsBarRef.current;
    if (!bar) return;
    const active = bar.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
  }, [activeDoc]);

  function onDragEnd(e: DragEndEvent) {
    const { active, over } = e;
    if (over && active.id !== over.id) {
      const from = openDocs.findIndex((d) => d.path === active.id);
      const to = openDocs.findIndex((d) => d.path === over.id);
      if (from >= 0 && to >= 0) reorderDocs(from, to);
    }
  }

  // 下载当前文档的原始 md 文件（走 /api/files/*，拿到的是磁盘原文而不是渲染结果）。
  async function onDownload() {
    if (!activeDoc || isTool || downloading) return;
    setDownloading(true);
    try {
      await downloadDocByPath(activeDoc);
    } catch (err) {
      console.warn('下载失败：', err);
    } finally {
      setDownloading(false);
    }
  }

  // ===== 正文编辑态（见 specs/doc-editing/）=====

  // 保存：DocEditor 持有全文草稿；成功后由 onEditorSaved 退出编辑态并重渲染这篇文档。
  const onSaveEditor = useCallback(async () => {
    const h = editorRef.current;
    if (!h || savingEdit) return;
    setSavingEdit(true);
    try {
      await h.save();
    } catch {
      // 失败原因（含 409 冲突条）由编辑器自己展示，这里只避免未处理的 rejection。
    } finally {
      setSavingEdit(false);
    }
  }, [savingEdit]);

  const onCancelEditor = useCallback(() => {
    const h = editorRef.current;
    if (h?.isDirty() && !window.confirm('有未保存的修改，确定放弃？')) return;
    if (activeDoc) draftsRef.current.delete(activeDoc);
    endEdit(activeDoc ?? undefined);
  }, [activeDoc, endEdit]);

  // 保存成功：**留在编辑态**（用户要求可以连着写），只做两件事——
  // 丢掉这篇的草稿快照（磁盘与编辑器已一致），并刷新预览缓存（结束编辑后立刻是新的渲染）。
  const onEditorSaved = useCallback(async () => {
    const p = activeDoc;
    if (p) draftsRef.current.delete(p);
    if (!p) return;
    try {
      const r = await api.render(p, { raw: true });
      appliedHtmlRef.current = null;
      cacheRender(p, r);
    } catch {
      /* ignore */
    }
  }, [activeDoc, cacheRender]);

  // 编辑态快捷键：⌘S 保存、Esc 取消（文本框里的 Esc 交给块编辑器收起草稿）。
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      // 源码编辑器（CodeMirror）或原生输入框里的 Esc 只收当前块，不取消整篇编辑。
      const inField = !!target?.closest?.('textarea, input, .cm-editor');
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void onSaveEditor();
        return;
      }
      if (e.key === 'Escape' && !inField) {
        e.preventDefault();
        onCancelEditor();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, onSaveEditor, onCancelEditor]);

  // 有未保存改动时关页面/刷新要拦一下（浏览器原生确认框）。
  useEffect(() => {
    if (!editingDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [editingDirty]);

  // 进入编辑态前先收掉正文里可能的笔记编辑器（两套编辑模型不要同时在页面上）。
  useEffect(() => {
    if (editing) {
      closeActiveNoteEditor();
      setEditorMode('milkdown');
    }
  }, [editing]);

  // 关闭 tab 后清掉对应草稿（编辑态由 store 的 openDocs 监听负责收尾）。
  useEffect(() => {
    const open = new Set(openDocs.map((d) => d.path));
    for (const p of [...draftsRef.current.keys()]) {
      if (!open.has(p)) draftsRef.current.delete(p);
    }
  }, [openDocs]);

  // ===== 笔记（`> note: 内容` 一行；见 specs/notes/）=====

  function showNotice(msg: string) {
    setNotice(msg);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, 3000);
  }

  // 写笔记：带上渲染时看到的 mtimeMs 做乐观锁（服务端不一致会返回 409，绝不覆盖别处改动）。
  // 保存成功后**只替换这一条笔记的 DOM 节点**（note-patch.ts）：整篇正文不动，
  // 公式/图表/图片都不重渲染，所以不会再闪。结构不符时才回退整篇重注入（并保住滚动位置）。
  const submitNote = useCallback(
    async (payload: Omit<NoteRequest, 'path' | 'mtimeMs'>, tempEl?: HTMLElement | null) => {
      if (!activeDoc) throw new Error('没有打开的文档');
      const res = await api.saveNote({ path: activeDoc, mtimeMs: activeRender?.mtimeMs, ...payload });
      const fresh = await api.render(activeDoc, { raw: true });
      const el = contentRef.current;
      const patched =
        !!el &&
        (await patchNoteCard(
          el,
          fresh.html,
          { op: payload.op, line: res.line, afterLine: payload.afterLine },
          tempEl ?? null,
        ));
      if (patched && el) {
        // DOM 已经是新内容：把 key 对齐，注入 effect 就不会再整篇重写。
        appliedHtmlRef.current = { el, key: contentKey(activeDoc, fresh.html) };
      } else {
        // 回退路径：强制整篇注入，并按插入/删除的行号位移修正滚动锚点。
        appliedHtmlRef.current = null;
        markScrollAnchor((line) => shiftAnchorLine(line, payload));
      }
      cacheRender(activeDoc, fresh);
    },
    [activeDoc, activeRender, cacheRender, markScrollAnchor],
  );

  // 正文右键：已存在的笔记 → 「编辑 / 删除」；其它位置 → 只有「插入笔记」。
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !activeDoc || isTool || editing) return;
    const onContextMenu = (e: globalThis.MouseEvent) => {
      // 编辑器自己的右键留给系统菜单（方便复制/粘贴草稿）
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.md-note-editor')) return;
      // 顶部 frontmatter 折叠块不是正文块、没有笔记行号锚点：不弹「插入笔记」菜单。
      if (target?.closest?.('.md-frontmatter')) return;
      e.preventDefault();
      closeActiveNoteEditor();
      setNoteMenu(resolveNoteContext(el, e));
    };
    el.addEventListener('contextmenu', onContextMenu);
    return () => el.removeEventListener('contextmenu', onContextMenu);
  }, [activeDoc, activeRender, isTool, editing]);

  // 切文档 / 卸载时收掉就地编辑器与菜单，避免残留状态。
  useEffect(() => {
    return () => {
      closeActiveNoteEditor();
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, [activeDoc]);

  function onInsertNote() {
    const t = noteMenu;
    setNoteMenu(null);
    if (!t || t.kind !== 'insert') return;
    const el = contentRef.current;
    if (!el) return;
    const tempEl = startInsertEditor(el, t.anchor, (text) =>
      submitNote({ op: 'insert', afterLine: t.afterLine, text }, tempEl),
    );
  }

  function onEditNote() {
    const t = noteMenu;
    setNoteMenu(null);
    if (!t || t.kind !== 'note') return;
    startNoteEditor(t.el, t.raw, (text) => submitNote({ op: 'update', line: t.line, text }));
  }

  function onDeleteNote() {
    const t = noteMenu;
    setNoteMenu(null);
    if (!t || t.kind !== 'note') return;
    setPendingDelete(t.line);
  }

  async function onConfirmDelete() {
    if (pendingDelete === null || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await submitNote({ op: 'delete', line: pendingDelete });
      setPendingDelete(null);
    } catch (e) {
      setPendingDelete(null);
      showNotice(e instanceof Error ? e.message : '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  }

  // TOC 响应式布局：宽→md 固定 980；中→压缩 md；窄→TOC 悬浮覆盖
  const measured = contentWidth > 0;
  const w = measured ? contentWidth : 4096;
  const tocFootprint = tocWidth + TOC_GAP;
  // 编辑态一律按「没有目录」处理：不预留 TOC 宽度、也不渲染 TOC（否则正文会被推窄/左移）
  const floatToc = tocOpen && measured && contentWidth < TOC_FLOAT_BREAKPOINT && !editing;
  const inlineToc = tocOpen && !floatToc && !editing;
  const mdMax = Math.min(
    MD_MAX_WIDTH,
    Math.max(0, w - PADDING_X - (inlineToc ? tocFootprint : 0)),
  );
  const containerMax = Math.min(
    w,
    MD_MAX_WIDTH + (inlineToc ? tocFootprint : 0) + PADDING_X,
  );

  const activeDocInfo = openDocs.find((d) => d.path === activeDoc);
  const title = isTool
    ? activeDocInfo?.title || '工具'
    : activeRender?.title || activeDoc || '选择文件查看';
  const fav = !!activeDoc && !isTool && isFavorite(activeDoc);

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center">
        {onOpenSidebar && (
          <button
            type="button"
            onClick={onOpenSidebar}
            aria-label="打开侧栏"
            title="打开侧栏"
            className="ml-1 flex h-7 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={openDocs.map((d) => d.path)} strategy={horizontalListSortingStrategy}>
            <div
              ref={tabsBarRef}
              onWheel={(e) => {
                if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY;
              }}
              className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2 py-1.5"
            >
              {openDocs.map((d) => (
                <SortableTab
                  key={d.path}
                  doc={d}
                  active={d.path === activeDoc}
                  showFilename={showFilename}
                  dirty={!!dirtyByPath[d.path]}
                  onActivate={() => activateDoc(d.path)}
                  onClose={() => closeDoc(d.path)}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 px-5 pb-2 pt-3">
        <span className="min-w-0 flex-1 truncate text-base font-semibold">{title}</span>
        {activeDoc && !isTool && !editing && (
          <>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground"
              onClick={() => beginEdit(activeDoc)}
              onMouseEnter={prefetchEditorChunk}
              onFocus={prefetchEditorChunk}
              title="编辑（进入编辑状态）"
            >
              <Pencil className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-8 w-8', !fav && 'text-muted-foreground')}
              onClick={() => toggleFavorite(activeDoc)}
              title="收藏 / 取消收藏"
            >
              <Star className={cn('h-4 w-4', fav && 'fill-current text-yellow-500')} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground"
              onClick={onDownload}
              disabled={downloading}
              title="下载 Markdown 文件"
            >
              <Download className="h-4 w-4" />
            </Button>
          </>
        )}
        {editing && (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="h-8"
              onClick={onCancelEditor}
              disabled={savingEdit}
              title="结束编辑（不写入文件）"
            >
              结束编辑
            </Button>
            <Button
              size="sm"
              className="h-8"
              onClick={() => void onSaveEditor()}
              disabled={savingEdit || !editingDirty}
              title="保存到磁盘（⌘S）"
            >
              {savingEdit ? '保存中…' : '保存'}
            </Button>
            <div className="md-editor-modes" role="group" aria-label="编辑器切换">
              {EDITOR_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  title={m.title}
                  data-active={editorMode === m.id || undefined}
                  onClick={() => setEditorMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </>
        )}
        {!editing && (
          <>
            <Button
              variant="ghost"
              size="sm"
              className={cn('h-8 gap-1.5', tocOpen && 'bg-muted text-foreground')}
              onClick={() => setTocOpen((v) => !v)}
              title="目录"
            >
              <ListTree className="h-4 w-4" /> 目录
            </Button>
            <div className="mx-0.5 h-4 w-px bg-border" />
            <Layers className="h-4 w-4 text-muted-foreground" />
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => tocExpandTo(1)} title="展开到一级">
              1
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => tocExpandTo(2)} title="展开到二级">
              2
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => tocExpandTo(3)} title="展开到三级">
              3
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={tocOpenAll} title="全部展开">
              a
            </Button>
          </>
        )}
      </div>

      <div
        ref={contentAreaRef}
        className={cn('relative min-h-0 flex-1 overflow-auto', !isTool && 'md-theme-' + mdTheme)}
      >
        {isTool ? (
          <GraphView onOpen={(path, title) => openDoc(path, title)} />
        ) : (
          <>
            {/* 正文容器常驻不卸载：切到「没有打开文档」的 set 时也保留同一节点，
                切回时才能整块复用缓存的已渲染 DOM（公式/图表不重画）。 */}
            <div
              className={cn(
                'mx-auto flex w-full items-start px-6 py-6',
                (!activeDoc || editing) && 'hidden',
              )}
              style={{ maxWidth: containerMax, gap: TOC_GAP }}
            >
              <div className="min-w-0 flex-1" style={{ maxWidth: mdMax }}>
                {/* 正文 HTML 由上面的 useLayoutEffect 命令式注入（保存笔记走局部替换，不整篇重写） */}
                <div ref={contentRef} className="md-content" onClick={onContentClick} />
                {backlinks.length > 0 && (
                  <div className="mt-8 border-t pt-4">
                    <h2 className="text-sm font-semibold">🔗 反向链接 ({backlinks.length})</h2>
                    <ul className="mt-2 space-y-1 text-sm">
                      {backlinks.map((b) => (
                        <li key={b.path}>
                          <button className="text-primary hover:underline" onClick={() => openDoc(b.path, b.title)}>
                            {b.title || b.path}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {outlinks.length > 0 && (
                  <div className="mt-6">
                    <h2 className="text-sm font-semibold">↗ 出链 ({outlinks.length})</h2>
                    <ul className="mt-2 space-y-1 text-sm">
                      {outlinks.map((o) => {
                        // 目标解析复用正文里点 [[双链]] 的那套逻辑（lib/doc-links.ts），
                        // 不在出链面板另立一套规则；悬空双链保持灰文本、不可点。
                        const resolved = resolveWikilink(o.target, fileIndex);
                        return (
                          <li key={o.target}>
                            {resolved ? (
                              <button
                                className="text-primary hover:underline"
                                title={resolved.title || o.target}
                                onClick={() => openDoc(resolved.path, resolved.title)}
                              >
                                {o.target}
                              </button>
                            ) : (
                              <span className="text-muted-foreground" title="目标笔记不存在">
                                {o.target}
                              </span>
                            )}
                            {o.count > 1 && (
                              <span className="ml-1.5 text-xs text-muted-foreground">×{o.count}</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
              {activeDoc && inlineToc && (
                <aside className="sticky top-6 shrink-0 self-start" style={{ width: tocWidth }}>
                  <TocPanel />
                </aside>
              )}
            </div>
            {/* 正文编辑态：与渲染区用同一套盒模型（外层 px-6/py-6 + 内层 maxWidth），
                这样进编辑态时内容宽度、换行点与预览完全一致，不会“跳一下”。 */}
            {editing && activeDoc && (
              <div
                className="mx-auto flex w-full items-start px-6 py-6"
                style={{ maxWidth: containerMax, gap: TOC_GAP }}
              >
                <div className="min-w-0 flex-1" style={{ maxWidth: mdMax }}>
                  <DocEditor
                    key={activeDoc}
                    ref={editorRef}
                    path={activeDoc}
                    mode={editorMode}
                    initialDraft={draftsRef.current.get(activeDoc)}
                    preload={
                      typeof activeRender?.content === 'string'
                        ? { content: activeRender.content, mtimeMs: activeRender.mtimeMs }
                        : undefined
                    }
                    onDraft={(d) => {
                      if (activeDoc) draftsRef.current.set(activeDoc, d);
                    }}
                    onSaved={() => void onEditorSaved()}
                    onDirtyChange={(v) => setEditingDirty(activeDoc, v)}
                    onError={(msg) => showNotice(msg)}
                  />
                </div>
              </div>
            )}
            {!activeDoc && (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                选择文件查看
              </div>
            )}
          </>
        )}

        {floatToc && !editing && (
          <div className="absolute right-4 top-4 z-20" style={{ width: tocWidth }}>
            <div className="shadow-lg">
              <TocPanel />
            </div>
          </div>
        )}

        {/* 表格全屏视图（见 specs/table-zoom/）：盖住这块阅读区，只读、可选中复制。 */}
        {tableZoom && !editing && (
          <TableZoom
            target={tableZoom}
            area={contentAreaRef.current}
            title={title}
            mdTheme={mdTheme}
            onClose={() => setTableZoom(null)}
            onClickContent={onContentClick}
            getGlossary={() => renderRef.current?.glossary}
          />
        )}
      </div>

      {/* 正文右键菜单：正文里没有 React 组件树（HTML 是服务端注入的），
          所以用一个 1px 的定位触发器把 Radix 菜单锚在鼠标位置。 */}
      {noteMenu && (
        <DropdownMenu modal={false} open onOpenChange={(o) => { if (!o) setNoteMenu(null); }}>
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              className="pointer-events-none fixed h-px w-px"
              style={{ left: noteMenu.x, top: noteMenu.y }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            side="bottom"
            sideOffset={2}
            className="w-auto min-w-32"
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {noteMenu.kind === 'insert' ? (
              <DropdownMenuItem onSelect={onInsertNote}>插入笔记</DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuItem onSelect={onEditNote}>编辑</DropdownMenuItem>
                <DropdownMenuItem onSelect={onDeleteNote}>删除</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* 删除二次确认 */}
      <Dialog open={pendingDelete !== null} onOpenChange={(o) => { if (!o && !deleteBusy) setPendingDelete(null); }}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>删除这条笔记？</DialogTitle>
            <DialogDescription>
              只会删掉文件里那一行 <code>&gt; note:</code>，其它内容不受影响。删除后无法撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingDelete(null)} disabled={deleteBusy}>
              取消
            </Button>
            <Button variant="destructive" onClick={onConfirmDelete} disabled={deleteBusy}>
              {deleteBusy ? '删除中…' : '删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {notice && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-md bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
          {notice}
        </div>
      )}
    </div>
  );
}
