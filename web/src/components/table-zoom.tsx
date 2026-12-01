import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { bindGlossaryTooltip } from '@/lib/glossary';
import type { GlossaryPayload } from '@/lib/types';

/**
 * 表格全屏视图（见 specs/table-zoom/）。
 *
 * 解决的是「表格的横向滚动条长在表底」：正文里 66 行的台账要滚到表底才抓得到那个滚动条。
 * 这里把表格放进一个**定高定宽**的滚动容器里单独看，于是——
 *   - 横向滚动条天然在容器**下边缘**、纵向滚动条在**右边缘**，不再跟着表格长度跑（Excel 观感）；
 *   - 表头 `position: sticky` 钉在顶部、首列钉在左侧，滚到哪都知道自己在看哪一列；
 *   - 滚动条用 `::-webkit-scrollbar` 常显（macOS 默认会自动隐藏），12px 方形滑块，可拖。
 *
 * 覆盖范围：只盖住右侧阅读区（`area` = doc-view 的正文滚动区），左侧栏、tab 栏、标题栏都保留。
 * 内容用点击时的 `.md-table-wrap` 外框 HTML（`dangerouslySetInnerHTML`），不搬移原 DOM——
 * 关闭后正文里的表格原封不动。
 */
export interface TableZoomTarget {
  /** `.md-table-wrap` 的 outerHTML（已渲染好的表格，含术语 span / 链接 / 脚注锚点）。 */
  html: string;
  rows: number;
  cols: number;
}

interface TableZoomProps {
  target: TableZoomTarget;
  /** 阅读区元素：放大视图正好盖住它。 */
  area: HTMLElement | null;
  title: string;
  mdTheme: string;
  onClose: () => void;
  /** 复用正文的点击委托：放大后链接、双链、笔记锚点照样可点。 */
  onClickContent: (e: ReactMouseEvent<HTMLDivElement>) => void;
  getGlossary: () => GlossaryPayload | null | undefined;
}

interface ZoomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function boundsOf(el: HTMLElement): ZoomRect {
  const r = el.getBoundingClientRect();
  return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
}

export function TableZoom({ target, area, title, mdTheme, onClose, onClickContent, getGlossary }: TableZoomProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<ZoomRect | null>(() => (area ? boundsOf(area) : null));
  // 回调进 ref：这两个都是父组件每次渲染新建的函数，放进 effect 依赖会让术语绑定反复重建。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const getGlossaryRef = useRef(getGlossary);
  getGlossaryRef.current = getGlossary;

  // 跟随阅读区尺寸：窗口缩放、拖侧栏、开关目录都会改变这块区域的大小。
  useEffect(() => {
    if (!area) return;
    const measure = () => setRect(boundsOf(area));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(area);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [area]);

  // Esc 关闭；术语浮层绑到放大容器上（正文的委托绑在另一个 `.md-content` 上，覆盖不到这里）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    const el = scrollRef.current;
    const unbind = el ? bindGlossaryTooltip(el, () => getGlossaryRef.current()) : undefined;
    return () => {
      document.removeEventListener('keydown', onKey, true);
      unbind?.();
    };
  }, []);

  if (typeof document === 'undefined') return null;

  const style: React.CSSProperties = rect
    ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    : { left: 0, top: 0, width: '100vw', height: '100vh' };

  return createPortal(
    <div
      className={`md-table-zoom md-theme-${mdTheme}`}
      style={style}
      role="dialog"
      aria-modal="true"
      aria-label={`表格全屏视图：${title}`}
    >
      <div className="md-table-zoom-bar">
        <span className="md-table-zoom-name">{title}</span>
        <span className="md-table-zoom-meta">
          {target.rows} 行 × {target.cols} 列
        </span>
        <span className="md-table-zoom-hint">Esc 关闭</span>
        <button type="button" className="md-table-zoom-close" onClick={onClose} title="关闭（Esc）" aria-label="关闭">
          ✕
        </button>
      </div>
      <div
        ref={scrollRef}
        className="md-table-zoom-scroll md-content"
        onClick={onClickContent}
        dangerouslySetInnerHTML={{ __html: target.html }}
      />
    </div>,
    document.body,
  );
}
