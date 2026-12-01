# spec: 超宽表格（列被压成一个字宽 / 没有横向滚动条）

## 背景

用户反馈：内容超宽的表格可读性很低，缺少横向滚动条，有些列被挤成一个字宽。案例：
`/Bitari_Wheeler_Dumas/david/20_合规与许可/00_合规核对表.md`（12 列、66 行、单元格里是整句中文）。

实测（无头 Chrome，`web/dist` 构建产物 CSS + 真实 `/api/render` 输出，正文列宽 945~980px）：

| 列 | `#` | `事项` | `路线归属` | `管辖/依据` | `触发门槛` | `当前判定` | `决定性` |
|---|---|---|---|---|---|---|---|
| 修前列宽 px | 35 | 81 | 40 | 93 | 153 | 101 | 39 |

- 根因在 CSS + 服务端产出结构，不在 markdown 源文件：
  - `src/render.ts` 直接产出 `<table>`，`.md-content` 全文没有横向滚动容器；
  - 浏览器的**自动表格布局**在可用宽度（~980px）里按「各列内容长度」比例分摊：12 列里
    `触发门槛` 这种长句列分到 153px，`#`/`决定性`/`路线归属` 这类短列只剩 35~40px（约一个汉字）。
    正文 `.md-content { word-break: break-word }` 让中文可以在任意字之间断行，所以短列真的会退化成「一个字一行」。

## 目标

1. 表格按内容需要变宽，在**表格自己的横向滚动容器**里左右滚动；页面级（正文滚动区）不出现横向滚动条。
2. 列宽不再按比例摊薄到「一个字宽」：单列内容在可读宽度内换行，上限 32em（15px 字号下 ≈480px）。
3. 窄表格（能放进正文宽度）行为不变：仍然铺满正文宽度（`min-width: 100%`）。
4. 服务端产出的 DOM 增加一层容器后，块编辑器 / 滚动复原 / 插入笔记仍然按「顶层块 + `data-line-*`」工作。

## 非目标

- 不改 markdown 源码、不给表格加 `colgroup` / 不做列宽拖拽（富文本编辑器里已有拖拽，见下）。
- 不改 `table-layout`：`fixed` 会让所有列等宽（正是「压扁」的另一种形态），维持浏览器自动布局。
- 不改富文本（Milkdown/Crepe）编辑态里的表格——它走 ProseMirror 的 `table-layout: fixed` + 等宽列
  （实测 12 列各 82px、`.table-wrapper` 无 `overflow-x`）。这是**另一个问题**，本次不混在一起改。

## 方案

- `src/render.ts` 新增 `tableScrollPlugin`：
  - `table_open` / `table_close` 外面包 `<div class="md-table-wrap" data-line-start=… data-line-end=…>`；
  - `th_open`/`td_open` 内层包 `<div class="md-cell">`（`max-width` 对 `td` 在自动表格布局里不生效，
    必须包块级元素才顶得住换行上限）；
  - 行号锚点**复制**一份到容器上（表格自身的保留）：前端按 `.md-content > *` 归块
    （`doc-editor.tsx` 的 `classifyEl`、`lib/scroll-anchor.ts`、`lib/notes.ts` 的
    `closest('[data-line-end]')`），容器必须是带锚点的那一层。
- `web/src/index.css`：
  ```css
  .md-content .md-table-wrap { overflow-x: auto; margin: 1em 0; scrollbar-width: thin; }
  .md-content .md-table-wrap > table { margin: 0; width: max-content; min-width: 100%; }
  .md-content .md-cell { max-width: 32em; }
  ```
  - `width: max-content` → 表格按内容变宽；`min-width: 100%` → 窄表格仍铺满；
  - 表格 `margin` 归零、间距交给容器，避免和 `.md-block[data-kind='table']` 的外边距叠加。
- `web/src/components/doc-editor.tsx`：`classifyEl` 认得 `div.md-table-wrap` → 仍归「表格」独立块
  （否则表格块没有行号区间，会退化成源码块）。

为什么不用 `table { display: block; width: max-content }`（GitHub 那套）：实测无效——
`max-width: 100%` 把块压回正文宽度后，里面的匿名表格按「可用宽度」重新摊平，列又被压扁
（实测修前修后列宽完全一致：35/81/40/…）。必须让滚动容器与表格是两个盒子。

## 验收标准（Given-When-Then）

- [x] Given 上面那篇 12 列台账，When 阅读态打开，Then 表格宽 4301px、容器可视宽度 945~980px
      （容器内横向滚动可用），页面级横向溢出 = 0。
- [x] Given 同一篇，Then 列宽不再塌成 35~40px：实测列为
      `48 / 501 / 81 / 501 / 501 / 501 / 66 / 501 / 434 / 397 / 268 / 501`（上限 32em≈480px + padding）。
- [x] Given 3 列小表，Then 表格仍铺满正文宽度（实测 980px、容器无滚动条）。
- [x] Given 块编辑器「分块」模式，Then 3 张表都识别为 `data-kind="table"`（「表格 · 点击编辑」），
      且块内表格同样可横向滚动（容器 978 / 内容 4301）。
- [x] Given 单元格里的行内标记（**粗体**、链接、术语、`:--`/`--:` 对齐），Then 渲染结果不变
      （对齐 `style` 留在 `td` 上）。
- [x] Given markdown 里手写的原始 HTML `<table>`（`html_block`），Then 不被包容器，行为与以前一致。
- [x] 门禁：根目录 `npx tsc --noEmit`、`npm test`（170 passed）、`cd web && npm run build`（含 `tsc --noEmit`）全绿。

## 已知限制

- 横向滚动条出现在**表格底部**（66 行的表要滚到表底才抓得到），滚动条不吸顶；
  触控板左右滑动 / `Shift + 滚轮` 在表格任意位置都能横向滚。
  → 已由 `specs/table-zoom/`（表格全屏视图）补上：hover 表格浮出「全屏」按钮，点开在一个定高容器里看，
  两个滚动条固定在容器下/右边缘。
- 富文本（Milkdown）编辑态里的表格仍是等宽挤压（见「非目标」），需要单独一条 spec。

## 交付记录

- 2026-12-01 改动：`src/render.ts`（`tableScrollPlugin`）、`web/src/index.css`（3 条规则）、
  `web/src/components/doc-editor.tsx`（`classifyEl` 认容器）、`src/render.test.ts`（新增 6 个用例）。
- 复核方式：本地起服务（`MD_SETS_FILE` 指向只含 AIDC 的临时 set，独立 `MD_INDEX_DB`），
  Playwright 无头 Chrome 打开 `http://127.0.0.1:3099/set/aidc` 并 localStorage 预置打开的 tab，
  在**应用内**实测阅读态与「分块」编辑态的表格几何。
