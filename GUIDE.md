# TUIDom Usage Guide

> ⚠️ **Experimental.** The API is unstable — no semver guarantees, anything may
> change between releases. Deep imports expose internals on purpose: there is no
> curated public surface yet.

TUIDom is a DOM-like terminal UI engine: an element tree with flex layout,
double-buffered grid rendering with ANSI diffing, keyboard/mouse input parsing
(incl. the Kitty protocol), focus management, capture/bubble events, widgets,
and a WebSocket inspector for devtools/e2e.

This guide covers the usage basics. Per-widget API reference is intentionally
not written by hand — it will be generated from source
(see `docs/TODO/ApiReferenceGeneration.md`).

- [Packages](#packages)
- [Getting started](#getting-started)
- [Core concepts](#core-concepts)
- [Layout](#layout)
- [Styling and themes](#styling-and-themes)
- [Input and events](#input-and-events)
- [Backends](#backends)
- [Inspector](#inspector)
- [Testing](#testing)
- [Elements overview](#elements-overview)
- [Demos](#demos)

## Packages

Lockstep-versioned, zero runtime dependencies (besides each other):

| Package | What's inside |
|---|---|
| `@tuidom/core` | element tree, flex layout, styles cascade, events/focus, grid rendering, input parsing, the `ITerminalBackend` contract |
| `@tuidom/elements` | widgets: lists, trees, menus, inputs, quick pick, scrollbars, … |
| `@tuidom/terminal-backend` | the real Node terminal backend (tty, ANSI diffing, Kitty protocol) |
| `@tuidom/headless-backend` | in-memory backend for screenshots/e2e (`captureFrame()`) |
| `@tuidom/inspector` | WebSocket inspector for devtools/e2e (hand-written RFC6455, zero-dep) |
| `@tuidom/testing` | test harness: `TestApp`, `renderElement`, `expectScreen`, mock backend |

## Getting started

Requirements:

- Node.js ≥ 24
- TypeScript consumers: `moduleResolution` must be `"node16"`, `"nodenext"` or
  `"bundler"` (the packages use subpath `exports`)
- `@types/node` — some public signatures reference `Buffer`/`process`

```sh
npm install @tuidom/core @tuidom/elements @tuidom/terminal-backend
```

Everything is imported via deep paths — one module per file, no barrel:

```ts
import { TuiApplication } from "@tuidom/core/dom/tuiApplication";
import { BodyElement } from "@tuidom/elements/body/bodyElement";
```

### Hello world

```ts
import { TuiApplication } from "@tuidom/core/dom/tuiApplication";
import { BodyElement } from "@tuidom/elements/body/bodyElement";
import { BoxElement } from "@tuidom/elements/layout/boxElement";
import { NodeTerminalBackend } from "@tuidom/terminal-backend/nodeTerminalBackend";

const backend = new NodeTerminalBackend();
const app = new TuiApplication(backend);

const body = new BodyElement();
body.title = "TUIDom host — minimal (Ctrl+C to exit)";
body.setContent(new BoxElement());

// With the Kitty protocol Ctrl+C arrives as an input event, not SIGINT.
backend.onInput((event) => {
    if (event.ctrlKey && event.key === "c") {
        backend.teardown();
        process.exit(0);
    }
});

app.root = body;
app.run();
```

`TuiApplication` owns the frame loop: it lays out the tree to the terminal
size, resolves styles, collects damage and flushes a minimal ANSI diff.
`BodyElement` is the typical root widget: a full-screen chrome (title bar)
with a single content slot (`setContent`) and the overlay layer for popups.

## Core concepts

**The tree.** Everything on screen is a `TUIElement` in one tree rooted at
`app.root`. Child lists are owned by the base class — you never splice them
directly; each container exposes its own domain API instead (`setContent`,
`addChild`, `appendRow`, …). Child order is significant, and it is a single
source of truth for three things at once: paint order (last child on top),
hit-testing (scanned in reverse) and Tab traversal. There is deliberately no
`z-index` and no numeric `tabIndex`.

**Visibility.** The `hidden` flag is the analogue of `display: none`: the
element stays in the tree (styles and the root still reach it) but is skipped
by layout, rendering, hit-testing and Tab traversal.

**Focus.** An element opts into focus with `focusable = true` (default
`false`). Focus moves with Tab/Shift+Tab in child order, or by mouse click.

**The frame.** Each frame runs layout (full, cheap) → style resolution
(gated by dirty flags) → damage collection → rendering of damaged regions →
ANSI diff to the terminal. The contract that makes damage tracking work:
**any visible change must go through `markDirty()`** on the element that
changed. Built-in widget setters do this for you; a custom widget mutating
its own paint state must call it itself. `app.invalidateScreen()` is the
escape hatch that forces a full repaint.

**Custom widgets.** Subclass `TUIElement`, override `render(context)` and draw
through `RenderContext` in local coordinates: `context.setCell(x, y, cell)`,
`drawText` (wide-char aware), `drawBox` (borders). The context translates to
screen coordinates and clips to the element's bounds — a widget cannot paint
outside the area its parent allocated.

## Layout

The mental model is Flutter's, not CSS's: **an element has no width, height or
position of its own**. The parent container decides where each child goes and
how much space it gets; the child only gets a vote through its *intrinsic
size* methods, and that vote counts only when the container asks (Fit mode or
loose constraints). So:

- want a fixed-size element → wrap it in `SizedBoxElement`;
- want an element sized to its content → `FitContentElement`;
- want a fixed slot in a row/column → `hflexFixed(n)` / `vflexFixed(n)`;
- want an element at an explicit position → put it in the overlay layer.

### Flex rows and columns

`HFlexElement` lays children out in a row; each child is added with a layout
style in the container's vocabulary:

```ts
import { HFlexElement, hflexFill, hflexFixed } from "@tuidom/elements/layout/hFlexElement";

const row = new HFlexElement();
row.addChild(sidebar, { width: hflexFixed(30), height: "fill" });
row.addChild(content, { width: hflexFill(), height: "fill" });
```

Width modes: `hflexFixed(n)` — exactly n columns; `hflexFit()` — measure the
child's intrinsic width; `hflexFill()` — take what remains (at most one fill
child). `VFlexElement` is the same with the axes swapped
(`vflexFixed`/`vflexFit`/`vflexFill`).

### Scrolling

Scrolling is composed: `ScrollViewport` is the engine (offsets and clips a
scrollable child), `ScrollBarDecorator` draws the scrollbar next to it:

```
ScrollBarDecorator → ScrollViewport → TextBlockElement
```

A child can also mark rows on the vertical bar (an overview ruler, as in VS
Code): implement `getScrollBarMarkers()` from `IScrollable` and return
`{ start, end, color, priority }` spans in content rows. The decorator's
`markerPlacement` decides where they go: `"inside"` (default) draws them over
the bar; `"outside"` gives them a column
of their own left of an untouched bar; `"auto"` picks outside from
`markerColumnMinWidth` (80) columns up; `"none"` ignores them. A cell holding
several marks shows the highest priority's colour and a density glyph
(`─ ═ ≡`); rows covered by marks longer than one row fill solid, with
half-block ends. The marks are laid out on the track once per array: return
the same array while nothing changed (a frame that only scrolls then costs
nothing for them) and a new one when something did — never mutate the array
you handed out.

### Overlays (popups, dialogs)

Anything that visually "overflows" its anchor — popup, dropdown, dialog — is
not a child of the anchor. It goes into the `OverlayLayer` (a full-screen
child of `BodyElement`) via `layer.createSession(element, position, options)`.
The session's `pointerPolicy` option is mandatory and defines the click
contract:

- `"close-on-outside"` — a click outside closes the session and still reaches
  the element behind it (context menus, quick open);
- `"modal"` — clicks outside are blocked and Tab focus is trapped (dialogs);
- `"passthrough"` — clicks go through, the session doesn't auto-close (find
  widgets, menu bar dropdowns).

### Splitters

`SashElement` is a mouse-draggable splitter between parts; the host container
lays it out on the boundary and turns the reported coordinate into a size.
An IDE-like workbench shell is application-level and lives in the host
(Diode), not in the engine.
A sash is invisible at rest unless `restColorVar` names a style token: then
it always draws its line in that color and switches to `sash.hoverBorder` on
hover and drag. `EditorPartElement.separatorColorVar` turns this on between
editor groups and gives each boundary a column (or row) of its own.
`hoverColorVar` (default `sash.hoverBorder`, `null` for none) is the line on
hover and drag. A sash may be several cells thick — say, over two frame lines
that meet at a boundary; it then follows the cell the user grabbed and reports
the boundary of its `anchor` cell, so the drag never jumps.
`EditorPartElement.framedGroups` lays groups in frames of their own side by
side: no separator cell, a two-cell sash over both frame lines, no hover line.

### Editor tabs

`EditorTabStripElement` draws tabs as boxes three rows tall standing on a
baseline: the active tab opens into the editor below, the others stand on the
line. The baseline is meant to be the top line of the editor's frame: the
strip's first column is the frame's left side (the first tab's side goes on
into it) and, unless `endCorner` is off, its last column is the corner `╮`.
Lines are `tab.border`; tabs and the baseline lie on `tab.activeBackground`;
beside the tabs, above the line, the strip shows
`editorGroupHeader.tabsBackground`.

A tab can carry a file decoration: `labelColor` (a number or a token) paints the
name, `badge` (a letter or two) stands after it in the same color. A tab too
narrow for both cuts the name and keeps the badge.

### Tree rows

`ITreeItem.labelHighlights` marks parts of a row's label (search matches): each
`[start, end)` range, in string offsets, gets the `list.filterMatchBackground`
background over the row's own one, so it stays visible on a selected row.

`ITreeItem.checked` gives the row a checkbox, `[✓]` or `[ ]`, between the chevron
and the icon; a row without the field reserves no space for one. The provider owns
the state: a click on the box (which neither selects nor opens the row) or Space on
the cursor row calls `onToggleCheckbox`; change the state there and call
`rerender()`, which rereads the rows without asking for children again.

`onHover` tells which row is under the mouse: once per row entered, `null` when the
mouse leaves the rows or the row moves away from under it (a scroll, a rebuild). The
row that lands under a resting mouse is reported on the next mouse move, so scrolling
from the keyboard never hovers one.

### Repaint from layout

An element whose look follows its children's layout (a frame drawing joints
where a child's separators fall) can ask for a repaint from `performLayout`
with `markPaintDirtyDuringLayout()`: the damage pass of the same frame picks
it up. `markDirty()` there would leave the tree dirty after the frame.

## Styling and themes

Colors are never set imperatively at render time. An element declares a
`TUIStyle` and the core cascade resolves it:

```ts
element.style = {
    fg: "menu.foreground",                  // number | INHERITED_* sentinel | token name
    bg: INHERITED_BG,
    when: [                                 // state variants
        { states: ["hover"], bg: "list.hoverBackground" },
        { states: ["selected"], fg: "...", bg: "..." },
        { states: ["selected", "in:focus"], bg: "..." },
    ],
};
```

- A `when` entry applies when **all** of its selectors are active (AND); of
  the active entries, the one declared later wins — order is priority, like
  CSS rules.
- Selector `"x"` matches a state on the element itself; `"in:x"` — on itself
  or any ancestor (the descendant combinator). This is the key to
  active/inactive selection styling: the row declares
  `["selected", "in:focus"]` while the focus state lives on the list.
- `hover` and `focus` states are managed by the core (mouse dispatcher and
  focus manager). Arbitrary string states (`"selected"`, `"checked"`, …) are
  set by widgets via `setStyleState(state, active)`.
- Children inherit the parent's **resolved** style — a hovered list row's
  background automatically flows into its labels.

**Tokens.** `fg`/`bg` values are either concrete numbers or theme token names
in the VS Code color-id convention (`"list.activeSelectionBackground"`).
Token→color tables cascade down the tree; the bottom of the chain is
`STYLE_TOKEN_DEFAULTS` (`@tuidom/core/dom/styles/styleTokens`). An unknown
token throws on the first frame — fail fast instead of silently rendering
wrong colors.

**Colors and alpha.** A color is a number: opaque `0xRRGGBB` (`packRgb`),
or with alpha via `packRgba(r, g, b, a)` / `parseHexColor("#RRGGBBAA")` from
`@tuidom/core/common/colorUtils`. Terminals cannot blend, so the engine
composites in paint order, like a browser: a translucent `bg` written into a
cell is blended over whatever that cell already holds this frame (the parent's
background, a line highlight underneath a selection), a translucent `fg` over
the resulting `bg`. An element's own translucent `bg`/`fg` is composited with
the inherited background by the cascade, so `resolvedStyle` and children always
see opaque values. `#RRGGBB00` (`TRANSPARENT_COLOR`) paints nothing. Over the
terminal's default color (`DEFAULT_COLOR`) there is nothing to blend with, so
the alpha is dropped — give the root an opaque background.

**Theme delivery is one call.** The host puts the whole palette of the active
theme into the root var scope:

```ts
root.setStyleVars(vars); // Record<string, number>: token name → color (alpha allowed)
```

Hot-swapping the theme is just calling it again — the tree re-resolves through
the cascade. Widgets declare token *names* once at construction and never
listen to theme changes.

### Widget glyphs (no Nerd Font)

The glyphs widgets draw themselves — tree and list chevrons, the lock of a
read-only editor tab, completion kind icons — default to Nerd Font symbols
(`GLYPH_TOKEN_DEFAULTS` in `@tuidom/core/dom/glyphTokens`). A host whose
terminal font lacks them overrides any of them with one call, the same way as
the palette:

```ts
root.setGlyphs({ "tree.expanded": "▾", "tree.collapsed": "▸", "editorTab.readOnly": "•" });
```

The table cascades into the subtree over the ancestors' tables and the
defaults; calling it again (or with `null`) repaints the tree. Each value must
be exactly one terminal cell — no emoji or wide characters. Custom widgets read
a glyph with `this.glyph("tree.expanded")`.

### Overlay shadow

Popups in VS Code cast a `box-shadow`; the TUI counterpart is
`element.shadow = true` (or `shadow: true` in `OverlaySessionOptions`): the
parent darkens the column to the right and the row below the element with the
translucent `widget.shadow` token, composited over whatever is already drawn.
It is off by default everywhere, including the built-in context menus,
menu-bar dropdowns and select lists: the host opts in per popup. A wide glyph
(CJK, emoji) under the shadow's edge is shaded whole — a cell cannot be
half-shaded. Themes that draw `menu.border` in the menu's own background color
(Catppuccin) rely on it.

## Input and events

Events propagate like in the web DOM: **capture → target → bubble → default
action on the target**. Listeners attach with
`addEventListener(type, listener)` / `removeEventListener`.

- `preventDefault()` (at any phase) cancels the element's built-in default
  action; `stopPropagation()` does **not** — it only stops other listeners.
- The default action runs **only on `event.target`**, not along the chain.
  Gotcha: if the hit-test lands on an inner child (a label inside a menu
  item), the parent's default action will not run — use a bubble listener and
  check `defaultPrevented`.

**Keyboard.** Parsed stdin arrives as `keydown`/`keypress`/`keyup` events on
the focused element. With the Kitty protocol enabled by the terminal backend,
chords like Ctrl+C arrive as regular key events, not signals — the host
decides what quits the app.

**Mouse.** Click, double-click, move, wheel and hover events hit-test through
the tree (last child on top). A widget that drags (splitters, scrollbar
thumbs) sets `capturesPointer = true` to receive `mousemove`/`mouseup` during
the drag even when the cursor leaves its bounds.

**Pointer shape.** `element.pointerShape` is the CSS `cursor` analogue: a CSS
cursor name (`"ew-resize"`, `"pointer"`, `"text"`), `null` (the default)
inherits the parent's, no shape on the chain means `"default"`. After every
mouse event the app resolves the shape under the pointer — or, while a button
is held, the shape of the element it was pressed on — and the backend writes OSC 22 only when it changes
(through passthrough inside tmux, which needs `allow-passthrough on`).
Terminals without OSC 22 (VTE, Alacritty) ignore it. `SashElement` sets
`ew-resize` / `ns-resize`. Known limitation: once the pointer leaves the
window or the tmux pane the app gets no events, so the last shape stays until
the pointer comes back.

**Text cursor shape.** `context.setCursorPosition(x, y, style)` places the
hardware cursor and, optionally, its shape: `{ shape: "block" | "underline" |
"bar", blinking }` (DECSCUSR, `CSI n q`). Without a style the cursor takes the
terminal's own default shape, so an input next to an editor with a bar cursor
gets the user's terminal shape back on focus. The backend writes the sequence
only when the shape changes (directly, tmux tracks it per pane); a run that
never sets a shape writes nothing, and `teardown` sends `CSI 0 q` only if some
frame changed it. The headless backend keeps it in the frame snapshot as
`cursorStyle`. Terminals without DECSCUSR ignore it.

**Context menu.** Right click, the ContextMenu key and Shift+F10 are unified
into a single `contextmenu` event with a normalized anchor.

## Backends

The engine talks to the outside world through the `ITerminalBackend` contract
(`@tuidom/core/backend/iTerminalBackend`); the application code stays
identical across backends.

- `NodeTerminalBackend` (`@tuidom/terminal-backend`) — the real thing: raw-mode
  tty, ANSI diffing, Kitty keyboard protocol, mouse tracking. Environment
  helpers like `isInsideTmux` live in `@tuidom/terminal-backend/terminalEnv`.
- `HeadlessCaptureBackend` (`@tuidom/headless-backend`) — renders into memory;
  used for screenshots, e2e and CI:

```ts
import { Size } from "@tuidom/core/common/geometryPromitives";
import { HeadlessCaptureBackend } from "@tuidom/headless-backend/headlessCaptureBackend";

const backend = new HeadlessCaptureBackend(new Size(80, 24));
// ...app.run(), then:
const frame = backend.captureFrame(); // plain-data GridSnapshot
```

- `MockTerminalBackend` (`@tuidom/testing`) — a scripted backend for unit
  tests (send keys, assert frames), see [Testing](#testing).

## Inspector

`@tuidom/inspector` attaches a WebSocket server to a running app for devtools
and e2e drivers: inspect the element tree, send keys/mouse, capture frames,
await idle by frame count. Zero dependencies (hand-written RFC 6455).

```ts
import { attachInspector } from "@tuidom/inspector/attachInspector";

await attachInspector(app, { host: "127.0.0.1", port: 7007 });
```

See `npm run demo:inspect` for a complete host.

## Testing

The harness TUIDom's own suite uses ships as `@tuidom/testing`:

```ts
import { BoxElement } from "@tuidom/elements/layout/boxElement";
import { expectScreen, screen } from "@tuidom/testing/expectScreen";
import { renderElement } from "@tuidom/testing/renderElement";
import { TestApp } from "@tuidom/testing/TestApp";

// Single-shot render of a standalone element:
const backend = renderElement(new BoxElement(), 6, 3);
expectScreen(
    backend,
    screen`
        +----+
        |    |
        +----+
    `,
);

// Full app loop with a scripted backend:
const app = TestApp.createWithContent(new BoxElement());
app.sendKey("Tab");
app.querySelector("BoxElement");   // by class name; also "#id" and "@role"
app.focusedElement;                // who has focus now
```

By default the harness seeds the root var scope with a snapshot of the VS Code
Dark+ palette (`@tuidom/testing/darkPlusStyleVars`), so widget style tokens
resolve to concrete colors. Pass your own palette (or `null`) as the last
argument of `TestApp.create`/`createWithContent`, or via the `styleVars`
option of `renderElement`.

`TestApp` also validates tree invariants after every frame (topology, layout
contract, child-inside-parent). In a real app the same check is opt-in via
`app.validateTreeAfterRender = true`.

To profile frames, set `app.onFrameTimings = (t) => …`: after every frame it
receives the frame number, its start (`performance.now()`) and the time spent
in each phase — `layout`, `style`, `damage`, `paint` and `flush` (diff plus
the write to the terminal), in ms. While it is `null` a frame doesn't read the
clock at all.

## Elements overview

A one-line map of `@tuidom/elements` (import paths follow the source layout,
e.g. `@tuidom/elements/list/listViewElement`). A full per-widget reference
will be generated from source — see `docs/TODO/ApiReferenceGeneration.md`.

| Element | What it is |
|---|---|
| **Layout** | |
| `BoxElement` | bordered box |
| `BoxContainerElement` | bordered box with a child, optional title |
| `HFlexElement` / `VFlexElement` | flex row / column (`fixed`/`fit`/`fill` children) |
| `VStackElement` | vertical stack with per-child width/height style |
| `SizedBoxElement` | forces a preferred size onto its child |
| `FitContentElement` | sizes itself to its child's content (dialog/popover root) |
| `PaddingContainerElement` | insets around a child |
| `FillerElement` | empty area repainted with the inherited background |
| **Text** | |
| `TextLabelElement` | label with per-char styling (`setCharStyle`); one line, or wrapped to its width with `wrap = true` (as tall as the lines it takes) |
| `TextBlockElement` | multi-line word-wrapped text, scrollable content |
| **Controls** | |
| `ButtonElement` | push button; `{ wrap: true }` wraps a label wider than the box by words; `{ bare: true }` drops the brackets (` Aa `) for compact toggles; the label may be a glyph token (`{ glyph: "tree.collapsed" }`), `setLabel` swaps it |
| `InputElement` | text input; `maskChar` renders every grapheme as that glyph (password field); `multiline = true` — `\n` breaks lines, the field grows up to `maxVisibleLines`, Up/Down move between lines (and are left to the owner on the first/last line, see `cursorLine`/`lineCount`), Home/End go to the line's ends, a paste keeps its line breaks |
| `SelectBoxElement` | dropdown select |
| `CompletionListElement` / `CompletionWidgetElement` / `CompletionDetailsElement` | completion popup family |
| **Lists** | |
| `ListViewElement` | virtualized list of element rows (100k rows ≈ 1 ms/frame); cursor (`clearCursor()` — no current row), multi-select, typeahead, collapsible hierarchy; multi-line rows (`appendRow(el, { height })`, scrolling snaps to row tops; `height: "auto"` — the row's own `getMinIntrinsicHeight` at the width it gets, measured again when the list width changes: wrapped text) an optional separator line between rows (`rowSeparatorColor`); a group line above a row (`appendRow(el, { separatorBefore: true })`, color `groupSeparatorColor`, none above the first visible row); `openOnSingleClick` |
| `TreeViewElement` | data-driven tree (provider model) |
| **Menus** | |
| `MenuBarElement` / `MenuBarItemElement` | horizontal menu bar with mnemonics |
| `PopupMenuElement` / `PopupMenuItemElement` / `PopupMenuSeparatorElement` | popup menu |
| `ContextMenuController` | wires the `contextmenu` event to a popup over the overlay layer |
| **App chrome** | |
| `BodyElement` | full-screen root: title, content slot, overlay layer |
| `TitledPanelElement` | panel with a title row |
| `EditorPartElement` / `EditorTabStripElement` / `EditorTabItemElement` | editor area with a tab strip |
| `SashElement` | draggable splitter, invisible or a visible separator line |
| `OverlayHostElement` | content + local overlay layer on top |
| **Scrolling** | |
| `ScrollViewport` | scroll engine: offsets and clips a scrollable child |
| `ScrollBarDecorator` | draws a scrollbar next to its child |
| **Terminal** | |
| `TerminalViewElement` | embedded-terminal view over an `ITerminalSurface` (PTY wiring is host-side) |

## Demos

Standalone hosts live in `demos/` and run straight from the repo:

| Command | What it shows |
|---|---|
| `npm run demo` | minimal host (the hello world above) |
| `npm run demo:inspect` | host with the WebSocket inspector attached |
| `npm run demo:events` | event log: capture/bubble, focus, default actions |
| `npm run demo:mouse` | mouse events and hover |
| `npm run demo:layout` | layout/rendering internals |
| `npm run demo:renderer` | grid renderer |
| `npm run demo:raw-events` / `demo:key-parser` | input tokenization and key parsing |
