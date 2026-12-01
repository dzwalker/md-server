/**
 * 正文表格的「全屏查看」悬浮按钮（单例）。
 *
 * 为什么是命令式、而且是 body 上的单例：
 *   - 正文 HTML 由 `doc-view.tsx` 命令式注入（`innerHTML`），整篇会被反复重写、局部也会被补丁替换，
 *     往 `.md-table-wrap` 里塞按钮会被一起冲掉；
 *   - `.md-table-wrap` 自己就是横向滚动容器，放进去的按钮会跟着内容左右滚走。
 *   - 所以按钮挂在 body 上，靠 mousemove 定位到「当前悬停表格的可见顶部右上方」：
 *     长表格滚到中段时按钮仍贴在阅读区上沿，永远点得到。
 *
 * 触发：鼠标进入表格 → 显示；离开表格/移到表格外 → 160ms 后收起（留出把鼠标移过去的时间）。
 * 点击 → 回调 `onOpen(wrap)`，由 doc-view 打开放大视图（见 components/table-zoom.tsx）。
 */

const BTN_ID = 'md-table-fs-btn';
const HIDE_DELAY_MS = 160;

/** 放大视图的触发入口：拿到的是被点中的 `.md-table-wrap`。 */
export type TableZoomOpener = (wrap: HTMLElement) => void;

let btn: HTMLButtonElement | null = null;
let opener: TableZoomOpener | null = null;
let current: HTMLElement | null = null;
let hideTimer: number | null = null;
let frame = 0;
let bindCount = 0;

const ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>';

function ensureButton(): HTMLButtonElement {
  if (btn) return btn;
  const el = document.createElement('button');
  el.id = BTN_ID;
  el.type = 'button';
  el.className = 'md-table-fs-btn';
  el.title = '全屏查看表格';
  el.setAttribute('aria-label', '全屏查看表格');
  el.innerHTML = ICON + '<span>全屏</span>';
  // 按钮在 body 上（不在 .md-content 子树里），点它不能冒泡到正文的点击委托（链接/笔记）
  el.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
  el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const wrap = current;
    hideNow();
    if (wrap && opener) opener(wrap);
  });
  el.addEventListener('mouseenter', cancelHide);
  el.addEventListener('mouseleave', scheduleHide);
  document.body.appendChild(el);
  btn = el;
  return el;
}

/** 最近的滚动祖先（正文阅读区），用来把按钮夹在可见区域内。 */
function scrollParentOf(el: Element): HTMLElement | null {
  let p = el.parentElement;
  while (p) {
    const style = getComputedStyle(p);
    if (/(auto|scroll)/.test(style.overflowX) || /(auto|scroll)/.test(style.overflowY)) return p;
    p = p.parentElement;
  }
  return null;
}

function cancelHide() {
  if (hideTimer != null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function hideNow() {
  cancelHide();
  if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  current = null;
  if (btn) btn.style.display = 'none';
}

function scheduleHide() {
  cancelHide();
  hideTimer = window.setTimeout(() => hideNow(), HIDE_DELAY_MS);
}

/** 把按钮摆到表格可见区域的右上角；表格已完全滚出视口时收起。 */
function place(wrap: HTMLElement) {
  const el = ensureButton();
  const host = scrollParentOf(wrap);
  const hostRect = host ? host.getBoundingClientRect() : { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
  const wrapRect = wrap.getBoundingClientRect();
  const visibleTop = Math.max(wrapRect.top, hostRect.top);
  const visibleBottom = Math.min(wrapRect.bottom, hostRect.bottom);
  if (visibleBottom - visibleTop < 40) {
    hideNow();
    return;
  }
  current = wrap;
  if (el.style.display !== 'inline-flex') {
    el.style.display = 'inline-flex';
    el.style.visibility = 'hidden';
  }
  const btnW = el.offsetWidth || 74;
  const btnH = el.offsetHeight || 24;
  const right = Math.min(wrapRect.right, hostRect.right) - 8;
  const left = Math.max(right - btnW, hostRect.left + 8);
  const top = visibleTop + 6;
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  // 表格太窄/按钮会盖住整行时也不显示（比如 1 列表格）
  if (wrapRect.width < btnW + 40 || top + btnH > visibleBottom) {
    hideNow();
    return;
  }
  el.style.visibility = 'visible';
}

/**
 * 把悬浮按钮绑到正文容器上（阅读态；编辑态不绑）。
 * @param container 常驻的 `.md-content` 元素
 * @param onOpen 点击「全屏」时的回调
 * @returns 解绑函数（引用计数归零时把按钮从 DOM 摘掉）
 */
export function bindTableZoomButton(container: HTMLElement, onOpen: TableZoomOpener): () => void {
  opener = onOpen;
  bindCount += 1;

  const requestPlace = (wrap: HTMLElement) => {
    current = wrap;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (current) place(current);
    });
  };

  const onMove = (e: MouseEvent) => {
    const target = e.target as Element | null;
    if (!target) return;
    // 悬停在按钮自己身上（按钮在 body 上，这里不会收到事件；防御性保留）
    if (target.closest?.(`#${BTN_ID}`)) return;
    const wrap = target.closest?.('.md-table-wrap') as HTMLElement | null;
    if (!wrap) {
      if (current) scheduleHide();
      return;
    }
    cancelHide();
    requestPlace(wrap);
  };

  const onScroll = () => {
    if (current) requestPlace(current);
  };

  container.addEventListener('mousemove', onMove);
  // 鼠标离开正文（移到侧栏/工具栏）时容器收不到 mousemove，得靠 mouseleave 收尾
  container.addEventListener('mouseleave', scheduleHide);
  const host = scrollParentOf(container);
  host?.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);

  return () => {
    container.removeEventListener('mousemove', onMove);
    container.removeEventListener('mouseleave', scheduleHide);
    host?.removeEventListener('scroll', onScroll);
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onScroll);
    bindCount -= 1;
    hideNow();
    if (bindCount <= 0 && btn) {
      btn.remove();
      btn = null;
      opener = null;
    }
  };
}
