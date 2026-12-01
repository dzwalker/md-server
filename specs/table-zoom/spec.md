# spec: 表格全屏视图（hover 浮出「全屏」→ 盖满阅读区单独看）

## 背景

`specs/wide-tables/` 让超宽表格能横向滚动了，但**滚动条长在表底**：66 行的合规台账要滚到表底才抓得到，
等于不可用（用户反馈「可读性还是很差」）。

用户要的形态：表格 hover 时在表头处浮出一个「全屏」入口，点开后把这张表**全宽全高**铺满右侧阅读区，
滚动条像 Excel 那样固定在底部和右侧边缘。

## 调研结论（为什么不用现成的表格插件）

| 候选 | 许可 / 体积(unpacked) | 结论 |
|---|---|---|
| @tanstack/react-table 9.3.1 | MIT / 122KB | headless，只提供数据模型，表格 DOM 与滚动容器仍要自己写；正文是渲染好的 HTML 而非结构化数据，用不上 |
| ag-grid-react + community 36.3 | MIT / 22MB | 功能够，但单元格要写 custom renderer 注入 HTML，包体与 `.md-content` 样式/术语浮层/行号锚点的冲突面大 |
| @glideapps/glide-data-grid 6.0.3 | MIT / 3.6MB | canvas 绘制，单元格不是 DOM → 链接、术语下划线、富文本全丢 |
| @revolist/revogrid 4.32.4 | MIT / 7.8MB | 要把内容拆成 data + cell template，正文里的 `<a>` / 术语 span / `data-line-*` 得重写 |
| react-data-grid 7.0.0-beta | MIT | peer 要求 React 19，本项目 React 18 |
| handsontable 19 | 非 MIT（免费限非商用）/ 65MB | 许可与体积都不合适 |
| overlayscrollbars 2.17 | MIT / 3.1MB | 只解决「滚动条常显」，Chrome/Safari 用 `::-webkit-scrollbar` 即可 |

**关键事实**：Excel 那种「底部/右侧固定滚动条」不需要插件——把表格放进一个**定高定宽**的滚动容器，
两轴滚动条天然就在容器下边缘/右边缘。已在无头 Chrome 用真实构建产物 CSS + 真实渲染 HTML 验证：
容器 1568px / 表格 4301px → 横向可滚 2717px；`thead th { position: sticky; top: 0 }` 滚动 900px 后仍吸附；
`td:first-child { position: sticky; left: 0 }` 首列冻结同样生效。

顺手踩到的坑：`.md-table-wrap` 上的 `content-visibility: auto`（= paint containment）会**裁掉**溢出部分，
放大视图里必须 `contain: none; overflow: visible`，才能让外层容器同时接管两个方向的滚动。

## 目标

1. 阅读态 hover 表格 → 表格可见区右上角浮出「全屏」按钮（长表格滚到中段也仍然可点）。
2. 点击 → 一个只读视图**精确覆盖右侧阅读区**（左侧栏、tab 栏、标题栏保留），里面只有这张表。
3. 视图内：横向滚动条在下边缘、纵向在右边缘，**常显可拖**（macOS 也不会自动隐藏）；表头钉顶、首列钉左。
4. 放大视图里链接、`[[双链]]`、术语悬浮定义照常可用；关闭后正文里的表格 DOM 原封不动。
5. 关闭方式：`Esc`、右上角 `✕`。

## 非目标

- 不做排序 / 筛选 / 列宽拖拽 / 单元格编辑（纯阅读，可选中复制）。
- 不做 Excel 的行号列标、冻结行列面板。
- 不改窄表格的正文渲染（按钮对**所有** markdown 表格出现，交互一致；宽度/滚动行为仍由 `specs/wide-tables/` 决定）。
- 不在编辑态提供入口（块编辑器 / Milkdown 里的表格不动）。

## 方案

- `web/src/lib/table-zoom-button.ts`（新增，命令式单例）：
  - 按钮挂在 `document.body`（不能放进 `.md-table-wrap`——那层是横向滚动容器，按钮会被滚走，
    而且正文 HTML 会被整篇重写/局部替换）；
  - 绑在常驻 `.md-content` 上：`mousemove` 命中 `.md-table-wrap` → 定位并显示（`position: fixed`，
    贴在「表格可见顶部 + 阅读区右边缘」）；离开表格/mouseleave 后 160ms 收起（留出移到按钮的时间）；
  - 按钮自身的 `mouseenter` 取消收起、`mouseleave` 重新计时；点击 `stopPropagation` 后回调 `onOpen(wrap)`。
- `web/src/components/table-zoom.tsx`（新增）：`createPortal(document.body)` 的浮层，
  `left/top/width/height` 由阅读区元素 `getBoundingClientRect()` 实测（`ResizeObserver` + `resize` 跟随），
  内容用点击那一刻的 `.md-table-wrap` `outerHTML`，顶部条显示 `文件名 · N 行 × M 列 · Esc 关闭` + `✕`。
  - 术语浮层用同一个 `bindGlossaryTooltip` 绑到放大容器上（正文的委托在另一个 `.md-content` 上，覆盖不到）；
  - `Esc` 关闭；
  - 滚动容器唯一：`overflow: auto` + `overscroll-behavior: contain`。
- `web/src/components/doc-view.tsx`：加 `tableZoom` 状态与 `bindTableZoomButton` 的 effect；
  切文档/进编辑态自动收起；放大视图复用 `onContentClick`（链接、双链、笔记锚点的点击委托）。
- `web/src/index.css`：`.md-table-fs-btn` / `.md-table-zoom*` 一套样式（含 sticky 表头/首列、常显方形滚动条、明暗主题跟随 `--md-bg/--md-fg`）。

## 验收标准（Given-When-Then）

- [x] Given 12 列台账，When 鼠标悬停在表格上，Then 表格可见区右上角出现「全屏」按钮（实测 61×26，距表格上沿 6px）。
- [x] Given 按钮显示中，When 鼠标移到正文外，Then 约 160ms 后按钮收起（实测 `flex → none`）。
- [x] Given 点击「全屏」，Then 浮层几何等于阅读区几何（实测 359,92 / 1241×908 与阅读区完全一致）。
- [x] Given 浮层打开，Then 两轴都可滚（实测横向可滚 3107px、纵向 1767px），滚动条位于容器下/右边缘。
- [x] Given 浮层里滚动 900/700，Then 表头仍贴容器顶（`thStuck: true`）、首列贴左边缘。
- [x] Given 浮层里点一条 `[[双链]]`，Then 照常打开目标文档（实测 tab 标题切到目标文档），
      且浮层随文档切换自动关闭。
- [x] Given 按 `Esc` 或点 `✕`，Then 浮层关闭，正文里 3 张表仍在原位（DOM 未被搬移）。
- [x] Given 分块编辑态悬停表格块，Then 不出现「全屏」按钮。
- [x] 门禁：根目录 `npx tsc --noEmit`、`npm test`、`cd web && npm run build`（含 `tsc --noEmit`）全绿。

## 交付记录

- 2026-12-01 新增 `web/src/lib/table-zoom-button.ts`、`web/src/components/table-zoom.tsx`；
  `web/src/components/doc-view.tsx` 接线；`web/src/index.css` 新增浮层样式。
- 验证方式：本地起服务（只挂 AIDC 空间，独立 `MD_INDEX_DB`），Playwright 无头 Chrome 在**真实应用**里
  走完「hover → 点击 → 双轴滚动 → sticky → 点双链 → Esc」全流程，控制台零报错。
