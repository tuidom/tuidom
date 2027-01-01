import { compositeOver, isColorValue, TRANSPARENT_COLOR } from "../common/colorUtils.ts";
import type { CursorStyle } from "../common/cursorStyle.ts";
import { DisplayLine } from "../common/displayLine.ts";
import { BoxConstraints, Offset, Point, Rect, Size } from "../common/geometryPromitives.ts";
import { StyleFlags } from "../common/styleFlags.ts";
import type { DamageList } from "../rendering/damage.ts";
import type { CellPatch, ReadonlyCellData } from "../rendering/grid.ts";
import { TerminalScreen } from "../rendering/terminalScreen.ts";

import { BORDER_ROUNDED, type BorderStyle } from "./borderStyle.ts";
import type { FocusManager } from "./events/focusManager.ts";
import { EventPhase, TUIEventBase } from "./events/tuiEventBase.ts";
import type { TUIFocusEvent } from "./events/tuiFocusEvent.ts";
import { TUIKeyboardEvent } from "./events/tuiKeyboardEvent.ts";
import type { TUIMouseEvent } from "./events/tuiMouseEvent.ts";
import type { TUIPasteEvent } from "./events/tuiPasteEvent.ts";
import { GLYPH_TOKEN_DEFAULTS, type GlyphTable, type GlyphToken } from "./glyphTokens.ts";
import type { OverlayLayer } from "./overlayLayer.ts";
import type { AnyStyleToken } from "./styles/styleTokens.ts";
import { ROOT_VAR_SCOPE } from "./styles/styleTokens.ts";
import type {
    ResolvedTUIStyle,
    StyleColor,
    StyleResolutionContext,
    StyleState,
    StyleStateSelector,
    TUIStyle,
} from "./styles/tuiStyle.ts";
import type { StyleVarScope } from "./styles/tuiStyle.ts";
import {
    extendVarScope,
    mergeStyleVariants,
    resolveStyleColor,
    ROOT_RESOLVED_STYLE,
    ROOT_STYLE_CONTEXT,
    styleEquals,
} from "./styles/tuiStyle.ts";
import { querySelector, querySelectorAll } from "./tuiSelector.ts";

const MAX_COORD = 100_000;
const INFINITE_CLIP = new Rect(new Point(0, 0), new Size(MAX_COORD, MAX_COORD));

export class RenderContext {
    public readonly canvas: TerminalScreen;
    public readonly offset: Offset;
    public readonly clipRect: Rect;

    public constructor(canvas: TerminalScreen, offset: Offset = new Offset(0, 0), clipRect: Rect = INFINITE_CLIP) {
        this.canvas = canvas;
        this.offset = offset;
        this.clipRect = clipRect;
    }

    public withOffset(extra: Offset): RenderContext {
        return new RenderContext(
            this.canvas,
            new Offset(this.offset.dx + extra.dx, this.offset.dy + extra.dy),
            this.clipRect,
        );
    }

    public withClip(rect: Rect): RenderContext {
        return new RenderContext(this.canvas, this.offset, this.clipRect.intersect(rect));
    }

    /**
     * Патчит ячейку: заданные поля перезаписываются, опущенные остаются
     * прежними (так проходы-подсветки кладут один `bg`, не трогая глиф).
     *
     * Непрозрачная запись ячейки — та, что кладёт свой `char`, — обязана
     * задавать и `style`: иначе ячейка донашивает атрибуты того, кто рисовал
     * здесь раньше в этом же кадре, и оверлей поверх подчёркнутого текста
     * получает чужую волну (`drawText`/`drawBox`/{@link TUIElement.paintOwnBackground}
     * так и делают).
     */
    public setCell(x: number, y: number, cell: CellPatch): void {
        const screenX = x + this.offset.dx;
        const screenY = y + this.offset.dy;
        if (!this.clipRect.containsPoint(new Point(screenX, screenY))) return;
        this.canvas.setCell(new Point(screenX, screenY), cell);
    }

    /**
     * Читает уже отрисованную ячейку в локальных координатах (тот же оффсет и
     * клип, что у {@link setCell}). Возвращает null вне клипа или вне экрана.
     * Нужен пост-обработке вроде оверлея выделения в списках: прочитать ячейку,
     * решить по её текущим цветам и патчнуть через {@link setCell}.
     */
    public getCell(x: number, y: number): ReadonlyCellData | null {
        const screenX = x + this.offset.dx;
        const screenY = y + this.offset.dy;
        if (!this.clipRect.containsPoint(new Point(screenX, screenY))) return null;
        if (screenX < 0 || screenY < 0 || screenX >= this.canvas.width || screenY >= this.canvas.height) return null;
        return this.canvas.getCell(new Point(screenX, screenY));
    }

    /**
     * Put the hardware cursor at (x, y). `style` is its shape (DECSCUSR); without one the
     * cursor takes the terminal's default shape, so an element that doesn't care never
     * inherits the shape another element set.
     */
    public setCursorPosition(x: number, y: number, style: CursorStyle | null = null): void {
        const screenX = x + this.offset.dx;
        const screenY = y + this.offset.dy;
        if (!this.clipRect.containsPoint(new Point(screenX, screenY))) return;
        this.canvas.setCursorPosition(new Point(screenX, screenY), style);
    }

    /**
     * Render a text string at (x, y), handling wide chars, tabs, combining marks and emoji.
     * Each column within [startCol, startCol + maxWidth) is rendered.
     *
     * Каждая записанная ячейка получает ПОЛНЫЙ стиль: не переданные флаги —
     * {@link StyleFlags.None}, а не то, что лежало в ячейке до текста.
     *
     * @param x       Left screen column (local coordinates)
     * @param y       Screen row (local coordinates)
     * @param text    Raw text to render
     * @param style   Optional cell style (fg, bg, style flags) applied to every cell
     * @param options tabSize (default 4) and maxWidth (default: no limit);
     *   displayLine — готовый DisplayLine, чтобы не сегментировать text заново
     *   на каждом кадре; вызывающий гарантирует, что он построен из тех же
     *   text/tabSize
     * @returns Number of display columns written
     */
    public drawText(
        x: number,
        y: number,
        text: string,
        style?: { fg?: number; bg?: number; style?: number },
        options?: {
            tabSize?: number;
            maxWidth?: number;
            displayLine?: DisplayLine;
            getStyle?: (offset: number) => { fg?: number; bg?: number; style?: number } | undefined;
        },
    ): number {
        const dl = options?.displayLine ?? new DisplayLine(text, options?.tabSize);
        const maxWidth = options?.maxWidth ?? dl.displayWidth;
        let col = 0;
        while (col < maxWidth) {
            const char = dl.charAtColumn(col);
            /* v8 ignore start -- unreachable: the loop always advances col past a wide char's continuation cell, so charAtColumn never returns "" here */
            if (char === "") {
                col++;
                continue;
            }
            /* v8 ignore stop */
            const slot = dl.graphemeAtColumn(col);
            const w = slot ? slot.displayWidth : 1;
            const slotStyle = slot && options?.getStyle ? options.getStyle(slot.offset) : undefined;
            const resolvedStyle = slotStyle !== undefined ? { ...style, ...slotStyle } : style;
            const cellStyle = resolvedStyle?.style ?? StyleFlags.None;
            if (w === 2 && col + 1 >= maxWidth) {
                this.setCell(x + col, y, { char: " ", width: 1, ...resolvedStyle, style: cellStyle });
                col++;
            } else {
                this.setCell(x + col, y, { char, width: w, ...resolvedStyle, style: cellStyle });
                col += w;
            }
        }
        return col;
    }

    /**
     * Отрисовывает прямоугольную рамку box-drawing глифами — единый хелпер для
     * всех бордер-виджетов (см. {@link BorderStyle}). Рисует углы, верхнюю/нижнюю
     * горизонтали и боковые вертикали; строки из `separators` (offset от верха
     * рамки, 1-based относительно `y`) рисуются как T-коннекторы `├───┤`.
     *
     * Координаты локальные (как у {@link drawText}). Клиппинг/оффсет применяются
     * через {@link setCell}.
     *
     * @param x       Левый столбец рамки
     * @param y       Верхняя строка рамки
     * @param width   Ширина рамки в столбцах (>= 2)
     * @param height  Высота рамки в строках (>= 2)
     * @param options fg/bg, пресет `style` (по умолчанию {@link BORDER_ROUNDED} —
     *                канонический стиль оверлеев Diode), `fill` (залить фон внутри
     *                рамки), `separators` (ряды-разделители)
     *
     * Как и {@link drawText}, кладёт ячейки целиком: флаги стиля сбрасываются в
     * {@link StyleFlags.None}. Рамка — непрозрачная поверхность (обычно оверлей),
     * и подчёркивание текста под ней сквозь неё проступать не должно.
     */
    public drawBox(
        x: number,
        y: number,
        width: number,
        height: number,
        options: {
            fg?: number;
            bg?: number;
            style?: BorderStyle;
            fill?: boolean;
            separators?: readonly number[];
        } = {},
    ): void {
        const border = options.style ?? BORDER_ROUNDED;
        const fg = options.fg;
        const bg = options.bg;
        const style = StyleFlags.None;
        const right = x + width - 1;
        const bottom = y + height - 1;

        if (options.fill === true) {
            for (let yy = y; yy <= bottom; yy++) {
                for (let xx = x; xx <= right; xx++) {
                    this.setCell(xx, yy, { char: " ", fg, bg, style });
                }
            }
        }

        const separators = new Set(options.separators);

        // Top border.
        this.setCell(x, y, { char: border.topLeft, fg, bg, style });
        this.setCell(right, y, { char: border.topRight, fg, bg, style });
        for (let xx = x + 1; xx < right; xx++) this.setCell(xx, y, { char: border.horizontal, fg, bg, style });

        // Side borders (+ separator T-connectors).
        for (let yy = y + 1; yy < bottom; yy++) {
            if (separators.has(yy - y)) {
                this.setCell(x, yy, { char: border.leftJoint, fg, bg, style });
                this.setCell(right, yy, { char: border.rightJoint, fg, bg, style });
                for (let xx = x + 1; xx < right; xx++) this.setCell(xx, yy, { char: border.horizontal, fg, bg, style });
            } else {
                this.setCell(x, yy, { char: border.vertical, fg, bg, style });
                this.setCell(right, yy, { char: border.vertical, fg, bg, style });
            }
        }

        // Bottom border.
        this.setCell(x, bottom, { char: border.bottomLeft, fg, bg, style });
        this.setCell(right, bottom, { char: border.bottomRight, fg, bg, style });
        for (let xx = x + 1; xx < right; xx++) this.setCell(xx, bottom, { char: border.horizontal, fg, bg, style });
    }
}

export interface AddEventListenerOptions {
    capture?: boolean;
}

export interface TUIElementEventMap {
    keydown: TUIKeyboardEvent;
    keyup: TUIKeyboardEvent;
    keypress: TUIKeyboardEvent;
    focus: TUIFocusEvent;
    blur: TUIFocusEvent;
    mousedown: TUIMouseEvent;
    mouseup: TUIMouseEvent;
    mousemove: TUIMouseEvent;
    click: TUIMouseEvent;
    dblclick: TUIMouseEvent;
    mouseenter: TUIMouseEvent;
    mouseleave: TUIMouseEvent;
    wheel: TUIMouseEvent;
    paste: TUIPasteEvent;
}

interface ListenerEntry {
    handler: (event: TUIEventBase) => void;
    capture: boolean;
}

export class TUIElement {
    private allocatedSize: Size = new Size(80, 24);

    public dirty = false;
    public layoutStyle: unknown = undefined;
    public layoutState: unknown = undefined;

    // Identity
    public id: string | undefined = undefined;
    public role: string | undefined = undefined;

    // Участие в Tab-обходе и фокусе по клику. Порядок обхода — это порядок
    // детей в дереве (как z-порядок и хит-тест); числового приоритета в духе
    // DOM tabindex нет намеренно — он был бы вторым источником порядка.
    public focusable = false;

    // Pointer capture (opt-in): while a button is held on this element, the dispatcher
    // routes subsequent move/release events here even if the cursor leaves its bounds.
    public capturesPointer = false;

    /**
     * Mouse pointer shape over this element — a CSS cursor name (`"ew-resize"`, `"pointer"`),
     * the analogue of CSS `cursor`. `null` inherits the parent's; with no shape on the whole
     * chain the pointer is `"default"`. While a button pressed on the element is held, its
     * shape stays even when the pointer leaves it. Resolved by `MouseEventDispatcher.pointerShape`.
     */
    public pointerShape: string | null = null;

    // Coordinate system
    public localPosition: Offset = new Offset(0, 0);
    public isLayoutDirty = true;

    // ─── Damage-tracking отрисовки (см. docs/LAYOUT.md) ───
    // Сам элемент просил перерисовку (его markDirty). Снимается в collectDamage.
    private isPaintDirty = true;
    // В поддереве есть paint-dirty потомок — путь для damage-обхода (аналог
    // subtreeStyleDirty). Снимается в collectDamage.
    private hasPaintDirtyDescendant = false;
    // Экранный rect на момент последнего damage-обхода; null — не рисовался
    // или отцеплён. Даёт old-rect повреждение при переезде/скрытии/отцеплении.
    private lastPaintedRect: Rect | null = null;
    // Только на корне: rect'ы поддеревьев, отцеплённых с последнего кадра.
    private pendingDetachDamage: Rect[] = [];

    /**
     * Есть ли что отдать следующему кадру в этом поддереве: кто-то просил
     * перерисовку ({@link markDirty}) или отцепил поддерево, и кадра с тех пор
     * не было.
     *
     * Это — и только это — гейт отложенного кадра (`TuiApplication`
     * `scheduleRender`) и кадра после ввода. В отличие от
     * {@link isLayoutDirty}, снимается ТОЛЬКО damage-обходом настоящего кадра
     * ({@link collectDamage}): layout снимает кто угодно — ленивый фоллбэк
     * геттера {@link layoutSize} зовут хит-тест мыши
     * ({@link elementFromPoint}), инспектор и любой виджет, измеряющий соседа.
     * Пока гейтом была layout-грязь, такой читатель гасил флаг посреди
     * ожидания, и запланированный кадр не состоялся вовсе — а экран
     * ретейн-буфер, так что старые ячейки оставались на нём до следующей
     * несвязанной перерисовки.
     */
    public get needsRepaint(): boolean {
        return (
            this.isPaintDirty ||
            this.hasPaintDirtyDescendant ||
            this.isLayoutDirty ||
            this.pendingDetachDamage.length > 0
        );
    }

    protected _parent: TUIElement | null = null;
    // Якорь дерева: выставляется setAsRoot() (BodyElement, тестовые корни).
    // Сам root НЕ кэшируется — getRoot() выводит его из цепочки родителей.
    private isRootAnchor = false;

    // Callback invoked when markDirty reaches the root — used by TuiApplication to schedule a render
    private requestRenderCallback: (() => void) | null = null;

    // Focus manager — set only on root element
    public focusManager: FocusManager | null = null;

    // ─── Style system ───
    private styleValue: Readonly<TUIStyle> = {};
    private resolvedStyleValue: ResolvedTUIStyle = ROOT_RESOLVED_STYLE;
    private isStyleDirty = true;
    private subtreeStyleDirty = false;
    // Сырые цвета ПОСЛЕ when-merge (до резолва сентинелов) — отвечают на
    // вопрос «задан ли цвет собственным стилем» (заливка фона, инспектор).
    private appliedFgValue: StyleColor | undefined;
    private appliedBgValue: StyleColor | undefined;
    /** Красит ли элемент собственный фон: bg задан своим стилем и не TRANSPARENT_COLOR. */
    private paintsOwnBackgroundValue = false;
    // Активные состояния (hover/focus ведёт ядро, прочие — виджеты). Lazy:
    // у подавляющего большинства элементов состояний нет.
    private styleStatesSet: Set<string> | null = null;
    // Собственная таблица токенов (обычно только у корня — хост кладёт тему).
    private styleVarsValue: Readonly<Record<string, number>> | null = null;
    // Собственная таблица глифов (обычно только у корня) — см. setGlyphs.
    private glyphsValue: GlyphTable | null = null;
    // Ближайший резолвленный var-scope — источник styleVar(). До первого
    // резолва — дефолты tuidom.
    private varScopeRef: StyleVarScope = ROOT_VAR_SCOPE;
    // Контекст, переданный детям на последнем резолве. Валиден, пока элемент
    // чист: любая смена входа (стиль/состояние предка) дирявит всё поддерево.
    private childStyleContext: StyleResolutionContext = ROOT_STYLE_CONTEXT;

    public get style(): Readonly<TUIStyle> {
        return this.styleValue;
    }

    public set style(value: TUIStyle) {
        if (styleEquals(this.styleValue, value)) return;
        this.styleValue = value;
        this.markStyleDirty();
    }

    // Event listener storage — supports any event type + capture flag
    private _listeners = new Map<string, ListenerEntry[]>();

    /**
     * Allocated visible area on screen, set by parent container via layout().
     * Lazy fallback: if layout is dirty, triggers layout with loose constraints.
     */
    public get layoutSize(): Size {
        if (this.isLayoutDirty) {
            const constraints = BoxConstraints.loose(this.allocatedSize);
            this.layout(constraints);
        }
        return this.allocatedSize;
    }

    public get isFocused(): boolean {
        const fm = this.getRoot()?.focusManager ?? null;
        return fm !== null && fm.activeElement === this;
    }

    public getParent(): TUIElement | null {
        return this._parent;
    }

    /**
     * Абсолютная позиция элемента на экране — **производная** от цепочки
     * родителей: `parent.globalPosition + localPosition`. Раньше это было поле,
     * которое каждый контейнер обязан был выставлять руками параллельно с
     * `localPosition` (LAYOUT.md честно писал «в корректном состоянии они
     * равны») — забытая запись давала элемент, который рисуется, но не
     * кликается. Теперь рассинхрон невозможен по построению.
     *
     * У отсоединённого элемента (parent=null) равна `localPosition` — так
     * standalone-рендер в тестах может позиционировать элемент напрямую.
     */
    public get globalPosition(): Point {
        const parent = this._parent;
        if (parent === null) {
            return new Point(this.localPosition.dx, this.localPosition.dy);
        }
        const parentGlobal = parent.globalPosition;
        return new Point(parentGlobal.x + this.localPosition.dx, parentGlobal.y + this.localPosition.dy);
    }

    // ─── Владение детьми ───
    //
    // Список детей принадлежит базовому классу; топология меняется ТОЛЬКО через
    // appendChild/insertChild/removeChild/replaceChild/setChildren — они же
    // атомарно поддерживают обратную ссылку parent. getChildren() не
    // переопределяется: «ребёнок в списке, но parent не выставлен» (и наоборот)
    // непредставимы. Порядок детей — это z-порядок хит-теста (последний сверху)
    // и порядок Tab-обхода; контейнер задаёт его порядком вставки/setChildren.

    private childrenList: TUIElement[] = [];

    public getChildren(): readonly TUIElement[] {
        return this.childrenList;
    }

    /**
     * Видимость (аналог display:none): скрытый элемент ОСТАЁТСЯ в дереве —
     * root и каскад стилей до него доходят, — но выпадает из hit-теста и
     * Tab-обхода (базовые обходы), а контейнер не раскладывает и не рисует его.
     * Это разводит «структуру» и «что сейчас видно», которые раньше смешивал
     * getChildren(): контейнеры исключали скрытых детей из структуры и потом
     * руками чинили пропагацию при показе (источник семейства багов #204).
     */
    public get hidden(): boolean {
        return this.hiddenValue;
    }

    public set hidden(value: boolean) {
        if (this.hiddenValue === value) return;
        this.hiddenValue = value;
        // Фокус НЕ трогаем: куда уходит фокус при скрытии — политика уровня
        // workbench (PanelFocusContribution возвращает его в редактор, оверлей
        // восстанавливает savedFocus). База лишь гарантирует, что Tab-обход и
        // hit-test в скрытое не заходят.
        this.markDirty();
    }

    private hiddenValue = false;

    /**
     * Тень оверлея — TUI-аналог `box-shadow` VS Code: колонка справа и строка
     * снизу от элемента (сдвиг 1×1) затемняются цветом `widget.shadow`
     * (с альфой, композитится с тем, что уже нарисовано). Рисует не сам
     * элемент, а его родитель после него ({@link renderChildren},
     * `OverlayLayer.render`): клип ребёнка не выпускает его за собственный
     * rect (Н2), а тень лежит снаружи. Damage-обход учитывает её через
     * {@link paintOutset}. Отдаёт форму оверлею там, где тема рисует рамку
     * цветом фона (Catppuccin: `menu.border` = фон меню).
     *
     * Рисуют её канонические циклы — {@link renderChildren} и
     * `OverlayLayer.render` (оба через {@link renderChild}). Контейнеры со своим
     * циклом (`SizedBoxElement`, `ScrollViewport`, строки списка) ребёнка
     * растягивают на весь свой rect — тени там некуда лечь, она осталась бы за
     * клипом самого контейнера.
     */
    public get shadow(): boolean {
        return this.shadowValue;
    }

    public set shadow(value: boolean) {
        if (this.shadowValue === value) return;
        this.shadowValue = value;
        this.markDirty();
    }

    private shadowValue = false;

    /** Прикрепляет ребёнка в конец списка (снимая с прежнего родителя). */
    protected appendChild(child: TUIElement): void {
        this.insertChild(this.childrenList.length, child);
    }

    /** Прикрепляет ребёнка на позицию index (снимая с прежнего родителя). */
    protected insertChild(index: number, child: TUIElement): void {
        if (child === this) {
            throw new Error("TUIElement: элемент не может быть собственным ребёнком");
        }
        child._parent?.removeChild(child);
        this.childrenList.splice(index, 0, child);
        child.setParent(this);
        this.markDirty();
    }

    /** Отцепляет ребёнка (no-op, если он не наш). */
    protected removeChild(child: TUIElement): void {
        const index = this.childrenList.indexOf(child);
        if (index === -1) return;
        this.childrenList.splice(index, 1);
        child.setParent(null);
        this.markDirty();
    }

    /**
     * Заменяет ребёнка, сохраняя позицию в списке — а значит z-порядок и место
     * в Tab-обходе (важно слотовым контейнерам: content меняется, а overlay
     * обязан остаться поверх).
     */
    protected replaceChild(oldChild: TUIElement, newChild: TUIElement): void {
        if (oldChild === newChild) return;
        const index = this.childrenList.indexOf(oldChild);
        if (index === -1) {
            this.appendChild(newChild);
            return;
        }
        newChild._parent?.removeChild(newChild);
        oldChild.setParent(null);
        this.childrenList[index] = newChild;
        newChild.setParent(this);
        this.markDirty();
    }

    /**
     * Декларативно приводит список детей к заданному (слотовые контейнеры
     * пересобирают канонический порядок одним вызовом). Лишние отцепляются,
     * новые прикрепляются, порядок — как в next.
     */
    protected setChildren(next: readonly TUIElement[]): void {
        const nextSet = new Set(next);
        if (nextSet.size !== next.length) {
            throw new Error("TUIElement.setChildren: один элемент дважды в списке");
        }
        for (const child of this.childrenList) {
            if (!nextSet.has(child)) {
                child.setParent(null);
            }
        }
        for (const child of next) {
            if (child._parent !== this) {
                child._parent?.removeChild(child);
                child.setParent(this);
            }
        }
        this.childrenList = [...next];
        this.markDirty();
    }

    /** Гасит фокус, если activeElement — этот элемент или его потомок. */
    private releaseFocusIfInside(): void {
        const fm = this.getRoot()?.focusManager ?? null;
        if (fm === null) return;
        let node = fm.activeElement ?? null;
        while (node !== null && node !== this) {
            node = node.getParent();
        }
        if (node === this) {
            fm.setFocus(null);
        }
    }

    /**
     * Observable state for the inspector, self-described by the widget. The base
     * returns `undefined` (no state to report); interactive widgets override to
     * expose what a test would otherwise have to infer from rendered cells — an
     * editor's cursor/selection/readonly, a panel's active tab, a quick-pick's
     * items. Must be a plain JSON-serialisable snapshot, not live internals:
     * it crosses the inspector wire and is a public contract (test it).
     */
    public inspectState(): Record<string, unknown> | undefined {
        return undefined;
    }

    /**
     * Builds the path from root to this element (inclusive on both ends).
     */
    public getAncestorPath(): TUIElement[] {
        const path: TUIElement[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let current: TUIElement | null = this;
        while (current !== null) {
            path.push(current);
            current = current._parent;
        }
        path.reverse();
        return path;
    }

    /**
     * Порядок Tab-обхода поддерева: фокусируемые (focusable) в глубину.
     * Скрытые (hidden) поддеревья пропускаются целиком — Tab не должен уводить
     * фокус в невидимый инпут (закрытый find-виджет, неактивная вкладка).
     */
    public getDepthFirstFocusableOrder(): TUIElement[] {
        if (this.hidden) return [];
        const result: TUIElement[] = [];
        if (this.focusable) result.push(this);
        for (const child of this.getChildren()) {
            result.push(...child.getDepthFirstFocusableOrder());
        }
        return result;
    }

    // ─── Event API (capture/bubble propagation) ───

    public addEventListener<K extends keyof TUIElementEventMap>(
        type: K,
        handler: (event: TUIElementEventMap[K]) => void,
        options?: AddEventListenerOptions,
    ): void;
    public addEventListener(
        type: string,
        handler: (event: TUIEventBase) => void,
        options?: AddEventListenerOptions,
    ): void;
    public addEventListener(
        type: string,
        handler: (event: TUIEventBase) => void,
        options?: AddEventListenerOptions,
    ): void {
        const capture = options?.capture ?? false;
        let entries = this._listeners.get(type);
        if (!entries) {
            entries = [];
            this._listeners.set(type, entries);
        }
        entries.push({ handler, capture });
    }

    public removeEventListener<K extends keyof TUIElementEventMap>(
        type: K,
        handler: (event: TUIElementEventMap[K]) => void,
        options?: AddEventListenerOptions,
    ): void;
    public removeEventListener(
        type: string,
        handler: (event: TUIEventBase) => void,
        options?: AddEventListenerOptions,
    ): void;
    public removeEventListener(
        type: string,
        handler: (event: TUIEventBase) => void,
        options?: AddEventListenerOptions,
    ): void {
        const capture = options?.capture ?? false;
        const entries = this._listeners.get(type);
        if (!entries) return;
        const index = entries.findIndex((e) => e.handler === handler && e.capture === capture);
        if (index !== -1) {
            entries.splice(index, 1);
        }
    }

    /**
     * Dispatches event with capture → target → bubble phases (DOM-like).
     * Returns true if preventDefault() was NOT called.
     */
    public dispatchEvent(event: TUIEventBase): boolean {
        event.target = this;

        // Build path from root → ... → parent (excluding target)
        const path: TUIElement[] = [];
        let current: TUIElement | null = this._parent;
        while (current !== null) {
            path.push(current);
            current = current._parent;
        }
        path.reverse(); // root first

        // Capture phase
        event.eventPhase = EventPhase.CAPTURING;
        for (const el of path) {
            event.currentTarget = el;
            this._invokeListeners(el, event, true);
            if (event.propagationStopped) break;
        }

        // Target phase
        if (!event.propagationStopped) {
            event.eventPhase = EventPhase.AT_TARGET;
            event.currentTarget = this;
            this._invokeListeners(this, event, null); // both capture and bubble listeners
        }

        // Bubble phase
        if (!event.propagationStopped && event.bubbles) {
            event.eventPhase = EventPhase.BUBBLING;
            for (let i = path.length - 1; i >= 0; i--) {
                event.currentTarget = path[i];
                this._invokeListeners(path[i], event, false);
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- side effect from handler
                if (event.propagationStopped) break;
            }
        }

        event.eventPhase = EventPhase.NONE;
        event.currentTarget = null;

        // Default action — analogous to Web DOM default actions.
        // Runs on the target element after all propagation phases.
        // Cancelled by preventDefault() from any listener.
        if (!event.defaultPrevented) {
            this.performDefaultAction(event);
        }

        return !event.defaultPrevented;
    }

    /**
     * Override in subclasses to define built-in element behavior (like opening a menu on click).
     * Called after all capture/target/bubble listeners. Skipped if preventDefault() was called.
     * Analogous to Web DOM default actions (e.g. <a> navigation, <input> text entry).
     */
    protected performDefaultAction(event: TUIEventBase): void {
        if (event.type === "mousedown" && this.focusable) {
            this.focus();
        }
    }

    /**
     * Invoke listeners on an element for the given event.
     * captureFilter: true = only capture, false = only bubble, null = both (target phase)
     */
    private _invokeListeners(el: TUIElement, event: TUIEventBase, captureFilter: boolean | null): void {
        const entries = el._listeners.get(event.type);
        if (!entries) return;
        // Snapshot to avoid mutation during iteration
        const snapshot = entries.slice();
        for (const entry of snapshot) {
            if (captureFilter === null || entry.capture === captureFilter) {
                entry.handler(event);
                if (event.immediatePropagationStopped) break;
            }
        }
    }

    // ─── Style system ───

    public get resolvedStyle(): ResolvedTUIStyle {
        return this.resolvedStyleValue;
    }

    /**
     * Forces a style re-resolution of this element and its whole subtree (and
     * schedules a render). Public so a container can refresh a subtree it just
     * re-attached — e.g. a panel that was excluded from `getChildren()` while
     * hidden and thus missed style propagation.
     */
    public markStyleDirty(): void {
        this.markStyleSubtree();
        this.markSubtreeStyleDirtyUp();
        this.markDirty();
    }

    /**
     * isStyleDirty вглубь по поддереву — БЕЗ подъёма вверх и без markDirty.
     * Подъём достаточен один раз от вершины каскада (внутренним узлам
     * subtreeStyleDirty не нужен — они и так isStyleDirty); прежняя рекурсия
     * через markStyleDirty гоняла markDirty до корня из каждого потомка,
     * O(N×глубина) на каскад.
     */
    private markStyleSubtree(): void {
        this.isStyleDirty = true;
        for (const child of this.getChildren()) {
            child.markStyleSubtree();
        }
    }

    private markSubtreeStyleDirtyUp(): void {
        let current = this._parent;
        while (current && !current.subtreeStyleDirty) {
            current.subtreeStyleDirty = true;
            current = current._parent;
        }
    }

    public performStyleResolution(context: StyleResolutionContext): void {
        if (!this.isStyleDirty && !this.subtreeStyleDirty) return;

        if (this.isStyleDirty) {
            const applied = mergeStyleVariants(this.style, (selector) =>
                this.isStyleSelectorActive(selector, context.ancestorStates),
            );
            this.appliedFgValue = applied.fg;
            this.appliedBgValue = applied.bg;
            const vars =
                this.styleVarsValue !== null ? extendVarScope(context.vars, this.styleVarsValue) : context.vars;
            this.varScopeRef = vars;
            const describe = (): string => this.describeForStyleError();
            // Цвет с альфой композитится уже здесь, с унаследованным bg: в
            // resolvedStyle и детям уходят непрозрачные значения, иначе заливка
            // фона и текст с тем же bg наложились бы на ячейку дважды.
            const ownBg =
                applied.bg !== undefined
                    ? resolveStyleColor(applied.bg, context.fg, context.bg, vars, describe)
                    : context.bg;
            const bg = compositeOver(ownBg, context.bg);
            const ownFg =
                applied.fg !== undefined
                    ? resolveStyleColor(applied.fg, context.fg, context.bg, vars, describe)
                    : context.fg;
            const fg = compositeOver(ownFg, bg);
            this.resolvedStyleValue = { fg, bg };
            this.paintsOwnBackgroundValue = applied.bg !== undefined && ownBg !== TRANSPARENT_COLOR;
            this.childStyleContext = this.buildChildStyleContext(context);
        }
        this.isStyleDirty = false;
        this.subtreeStyleDirty = false;

        this.performChildrenStyleResolution(this.childStyleContext);
    }

    /**
     * Спуск стилевого прохода в детей. Переопределяется виртуализирующим
     * контейнером, чтобы резолвить только видимое окно строк (зеркально
     * hitTestChildren/getDepthFirstFocusableOrder); офскрин-строки остаются
     * style-dirty и дорезолвливаются, когда въезжают в окно — см.
     * {@link markSubtreeStyleDirty}.
     */
    protected performChildrenStyleResolution(context: StyleResolutionContext): void {
        for (const child of this.getChildren()) {
            child.performStyleResolution(context);
        }
    }

    /**
     * «У потомков могут быть неразрезолвленные стили»: subtreeStyleDirty здесь
     * и вверх до корня, БЕЗ пометки самих детей и без markDirty. Для
     * виртуализирующего контейнера, чей performLayout сместил окно: следующий
     * стилевой проход обязан зайти внутрь и дорезолвить въехавшие строки
     * (чистые отсеются ранним выходом performStyleResolution).
     */
    protected markSubtreeStyleDirty(): void {
        this.subtreeStyleDirty = true;
        this.markSubtreeStyleDirtyUp();
    }

    private isStyleSelectorActive(selector: StyleStateSelector, ancestorStates: ReadonlySet<string>): boolean {
        if (selector.startsWith("in:")) {
            const state = selector.slice(3);
            return this.styleStatesSet?.has(state) === true || ancestorStates.has(state);
        }
        return this.styleStatesSet?.has(selector) === true;
    }

    private buildChildStyleContext(context: StyleResolutionContext): StyleResolutionContext {
        const { fg, bg } = this.resolvedStyleValue;
        let ancestorStates = context.ancestorStates;
        if (this.styleStatesSet !== null && this.styleStatesSet.size > 0) {
            const union = new Set(context.ancestorStates);
            for (const state of this.styleStatesSet) {
                union.add(state);
            }
            ancestorStates = union;
        }
        return { fg, bg, vars: this.varScopeRef, ancestorStates };
    }

    private describeForStyleError(): string {
        const id = this.id !== undefined ? `#${this.id}` : "";
        return `${this.constructor.name}${id}`;
    }

    // ─── Переменные стиля (токены) ───

    /**
     * Кладёт таблицу токен→число, каскадирующую в поддерево ПОВЕРХ таблиц
     * предков и дефолтов tuidom (STYLE_TOKEN_DEFAULTS). Обычное место — корень:
     * хост транслирует сюда палитру темы одним вызовом (hot-swap = повторный
     * вызов). Таблица заменяется целиком, null — снимает. Значения — только
     * конкретные числа (packed RGB, в том числе с альфой — `packRgba`/
     * `parseHexColor`, | DEFAULT_COLOR | TRANSPARENT_COLOR); сентинелы
     * INHERITED_* нелегальны.
     */
    public setStyleVars(vars: Readonly<Record<string, number>> | null): void {
        if (vars === this.styleVarsValue) return;
        if (vars !== null) {
            for (const key of Object.keys(vars)) {
                if (!isColorValue(vars[key])) {
                    throw new Error(
                        `${this.describeForStyleError()}.setStyleVars: токен "${key}" содержит сентинел/некорректное значение ${vars[key]} — таблицы принимают только конкретные цвета`,
                    );
                }
            }
        }
        this.styleVarsValue = vars;
        this.markStyleDirty();
    }

    /**
     * Читает токен из ближайшего резолвленного var-scope — для painter-виджетов,
     * рисующих несколько цветов в custom render. Валидно после резолва стилей
     * (render всегда после него в кадре); до первого резолва видит дефолты
     * tuidom. Незнакомый токен — throw; передан fallback (аналог второго
     * аргумента CSS var()) — возвращается он. Fallback — для токенов, чьё
     * отсутствие ЛЕГАЛЬНО и означает «взять из каскада» (editorGutter.background
     * → фон редактора), а не страховка от опечаток.
     */
    public styleVar(name: AnyStyleToken, fallback?: number): number {
        const value = this.varScopeRef[name];
        if (typeof value !== "number") {
            if (fallback !== undefined) return fallback;
            throw new Error(`${this.describeForStyleError()}.styleVar: неизвестный цветовой токен "${name}"`);
        }
        return value;
    }

    /**
     * Резолвит StyleColor (число | сентинел INHERITED_* | имя токена) в
     * конкретный цвет в контексте ЭТОГО элемента (его resolvedStyle и
     * var-scope). Для painter-виджетов, принимающих цвета данными
     * (посимвольные стили TextLabel, iconColor строк дерева): данные могут
     * ссылаться на токены и переживать смену темы без пере-пуша.
     */
    public resolveColor(color: StyleColor): number {
        const { fg, bg } = this.resolvedStyleValue;
        return resolveStyleColor(color, fg, bg, this.varScopeRef, () => this.describeForStyleError());
    }

    // ─── Глифы виджетов ───

    /**
     * Кладёт таблицу глифов, каскадирующую в поддерево поверх таблиц предков и
     * дефолтов tuidom ({@link GLYPH_TOKEN_DEFAULTS}, Nerd Font). Обычное место —
     * корень: хост без Nerd Font задаёт символы Unicode одним вызовом; смена
     * набора — повторный вызов, дерево перерисовывается. Таблица заменяется
     * целиком, null — снимает. Значение — одна ячейка терминала.
     */
    public setGlyphs(glyphs: GlyphTable | null): void {
        if (glyphs === this.glyphsValue) return;
        this.glyphsValue = glyphs;
        // Глиф входит в раскладку (ширина вкладки с замком), поэтому layout,
        // а не только paint; повреждённый rect элемента перерисовывает потомков.
        this.markDirty();
    }

    /** Глиф по токену: ближайшая таблица среди самого элемента и его предков, иначе дефолт tuidom. */
    public glyph(name: GlyphToken): string {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        for (let current: TUIElement | null = this; current !== null; current = current._parent) {
            const value = current.glyphsValue?.[name];
            if (value !== undefined) return value;
        }
        return GLYPH_TOKEN_DEFAULTS[name];
    }

    // ─── Состояния стиля ───

    /**
     * Ставит/снимает состояние стиля. hover и focus ведёт ядро (диспатчер
     * мыши и менеджер фокуса); произвольные строковые состояния ("selected",
     * "checked", …) виджеты ставят сами. Смена состояния перерезолвит стиль
     * элемента и поддерева: дети наследуют РЕЗУЛЬТАТ родителя с учётом его
     * состояний, а `in:`-селекторы потомков видят состояния предков.
     */
    public setStyleState(state: StyleState, active: boolean): void {
        if (this.applyStyleState(state, active)) {
            this.markStyleDirty();
        }
    }

    /**
     * Как {@link setStyleState}, но для вызова из performLayout уже идущего
     * кадра (виртуализирующие контейнеры синхронизируют selected/hover строк в
     * layout). Стилевой проход идёт сразу после layout и потребит флаги, а
     * markDirty здесь лишь оставлял бы корень layout-грязным ПОСЛЕ кадра — и
     * следующее событие ввода рендерило бы пустой кадр (dirty-гейт
     * TuiApplication).
     */
    public setStyleStateDuringLayout(state: StyleState, active: boolean): void {
        if (this.applyStyleState(state, active)) {
            this.markStyleSubtree();
            this.markSubtreeStyleDirtyUp();
        }
    }

    /**
     * Перерисовка элемента без перераскладки — из performLayout уже идущего
     * кадра. Для элемента, чей вид зависит от раскладки потомков (рамка рисует
     * стыки по строкам разделителей ребёнка): потомок переразложился, а рамка
     * сама paint-грязной не стала. Damage-обход идёт сразу после layout и
     * подберёт флаг в этом же кадре; markDirty здесь оставил бы корень
     * layout-грязным ПОСЛЕ кадра (см. {@link setStyleStateDuringLayout}).
     * Вне кадра флаг не планирует рендер — там нужен {@link markDirty}.
     */
    public markPaintDirtyDuringLayout(): void {
        this.isPaintDirty = true;
        for (let current = this._parent; current !== null; current = current._parent) {
            current.hasPaintDirtyDescendant = true;
        }
    }

    /** Мутация набора состояний; true — значение реально изменилось. */
    private applyStyleState(state: StyleState, active: boolean): boolean {
        const current = this.styleStatesSet?.has(state) === true;
        if (current === active) return false;
        if (active) {
            (this.styleStatesSet ??= new Set()).add(state);
        } else {
            this.styleStatesSet?.delete(state);
        }
        return true;
    }

    public hasStyleState(state: StyleState): boolean {
        return this.styleStatesSet?.has(state) === true;
    }

    /**
     * Состояние активно на самом элементе ИЛИ на любом предке — рантайм-двойник
     * `in:`-селектора для кода, который решает не цветом, а геометрией
     * (инлайн-кнопка строки списка раскрывается, только когда строка активна).
     * Селектор в `when` даёт ту же семантику декларативно и дешевле (готовый
     * `ancestorStates` из контекста резолва); этот метод — для тех, кому
     * состояние нужно ДО стилевого прохода, прямо в performLayout.
     */
    public hasStyleStateWithin(state: StyleState): boolean {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let node: TUIElement | null = this;
        while (node !== null) {
            if (node.styleStatesSet?.has(state) === true) return true;
            node = node._parent;
        }
        return false;
    }

    /** Активные состояния (порядок вставки) — инспектор/тесты. */
    public get activeStyleStates(): readonly string[] {
        return this.styleStatesSet !== null ? [...this.styleStatesSet] : [];
    }

    // ─── Focus convenience ───

    public focus(): void {
        const fm = this.getRoot()?.focusManager ?? null;
        if (fm) {
            fm.setFocus(this);
        }
    }

    public blur(): void {
        const fm = this.getRoot()?.focusManager ?? null;
        if (fm?.activeElement === this) {
            fm.setFocus(null);
        }
    }

    /**
     * Marks this element and ancestors as dirty.
     * Call this when layout-affecting properties change.
     *
     * When propagation reaches the root (no parent), fires the
     * requestRenderCallback so TuiApplication can schedule a deferred render.
     * Batching is handled by TuiApplication.scheduleRender().
     */
    public markDirty(): void {
        // Paint-dirty — ТОЛЬКО сам элемент: повреждается его rect, а не вся
        // цепочка предков (иначе любой markDirty = полноэкранный damage).
        this.isPaintDirty = true;
        this.isLayoutDirty = true;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let top: TUIElement = this;
        for (let current = this._parent; current !== null; current = current._parent) {
            current.isLayoutDirty = true;
            current.hasPaintDirtyDescendant = true;
            top = current;
        }
        top.requestRenderCallback?.();
    }

    /**
     * Пост-layout damage-обход (pre-order): собирает в sink повреждённые
     * экранные области — rect'ы paint-dirty элементов и old∪new переехавших /
     * изменивших размер / скрывшихся — и актуализирует lastPaintedRect.
     * Спуск только по путям hasPaintDirtyDescendant или под переехавшим
     * предком; устоявшееся поддерево стоит одну проверку флагов.
     *
     * Не заходит в скрытые и в не разложенные этим кадром поддеревья
     * (isLayoutDirty после полного layout корня — виртуализация: контейнер их
     * не раскладывал ⇒ не рисует ⇒ на экране их нет; чтение layoutSize там
     * запустило бы lazy-layout с мусорными constraints).
     */
    public collectDamage(sink: DamageList, parentOrigin: Point): void {
        if (this.hidden || this.isLayoutDirty) {
            if (this.lastPaintedRect !== null) {
                // Скрылся (или выпал из раскладки) — место под ним перерисовать.
                sink.add(this.lastPaintedRect);
                this.clearPaintedRects();
            }
            this.isPaintDirty = false;
            this.hasPaintDirtyDescendant = false;
            return;
        }
        // Rect для damage — с outset'ом: тень родитель рисует за границей
        // allocatedSize, и её ячейки тоже должны перерисоваться при переезде,
        // скрытии и paint-dirty.
        const outset = this.paintOutset;
        const rect = new Rect(
            new Point(parentOrigin.x + this.localPosition.dx, parentOrigin.y + this.localPosition.dy),
            new Size(this.allocatedSize.width + outset, this.allocatedSize.height + outset),
        );
        const old = this.lastPaintedRect;
        // Ещё не рисовался — тоже moved. Optional chain здесь не подходит: после
        // первого `old?.x` тип уже сужен, и остальные `old?.` стали бы лишними.
        const moved =
            // eslint-disable-next-line @typescript-eslint/prefer-optional-chain
            old === null ||
            old.x !== rect.x ||
            old.y !== rect.y ||
            old.width !== rect.width ||
            old.height !== rect.height;
        const atomic = this.paintsSubtreeAtomically;

        if (this.isPaintDirty || moved || (atomic && this.hasPaintDirtyDescendant)) {
            sink.add(rect);
            if (old !== null && moved) sink.add(old);
        }
        // Спуск: найти paint-dirty потомков и/или обновить их lastPaintedRect
        // после переезда предка (их экранные rect'ы сменились все разом) или
        // его собственной перераскладки (setChildren сдвинул оставшихся детей,
        // сами они чистые): протухший rect оставил бы призрак при следующем
        // переезде.
        const descend = !atomic && (moved || this.isPaintDirty || this.hasPaintDirtyDescendant);
        this.lastPaintedRect = rect;
        this.isPaintDirty = false;
        this.hasPaintDirtyDescendant = false;
        if (descend) this.collectChildrenDamage(sink, rect.origin);
    }

    /**
     * На сколько ячеек вправо и вниз родитель рисует за границей элемента
     * (тень, см. {@link shadow}). Damage-rect элемента расширяется на столько же.
     */
    protected get paintOutset(): number {
        return this.shadowValue ? 1 : 0;
    }

    /** Обход детей damage-сбора — seam для контейнеров с нестандартной структурой. */
    protected collectChildrenDamage(sink: DamageList, origin: Point): void {
        for (const child of this.childrenList) child.collectDamage(sink, origin);
    }

    /**
     * true — поддерево рисуется как одно целое: любой paint-dirty потомок
     * повреждает весь rect элемента, damage-обход внутрь не заходит. Для
     * виртуализирующих контейнеров (ListViewElement: тысячи строк-детей с
     * протухшими офскрин-позициями не итерируются) и контейнеров, рисующих
     * собственный хром по состоянию ребёнка вне его rect'а (ScrollBarDecorator:
     * бегунок в колонке за пределами ребёнка).
     */
    // Именно геттер, не readonly-поле: подклассы переопределяют его геттером
    // (ListViewElement, ScrollContainerElement), а поле базы затенило бы их прототипный аксессор.
    // eslint-disable-next-line @typescript-eslint/class-literal-property-style
    protected get paintsSubtreeAtomically(): boolean {
        return false;
    }

    /** Рекурсивно забывает lastPaintedRect поддерева (отцепление/скрытие). */
    private clearPaintedRects(): void {
        this.lastPaintedRect = null;
        for (const child of this.childrenList) child.clearPaintedRects();
    }

    /**
     * Только для TuiApplication: забрать rect'ы поддеревьев, отцеплённых от
     * этого корня с прошлого кадра (закрытие оверлея, смена вкладки).
     */
    public takePendingDetachDamage(): Rect[] {
        if (this.pendingDetachDamage.length === 0) return this.pendingDetachDamage;
        const out = this.pendingDetachDamage;
        this.pendingDetachDamage = [];
        return out;
    }

    /**
     * Внутренний сеттер обратной ссылки — вызывается ТОЛЬКО из
     * appendChild/insertChild/removeChild/replaceChild/setChildren, поэтому
     * список детей и parent меняются строго вместе. Отцепление (parent=null)
     * гасит фокус, если он был внутри отцепляемого поддерева — иначе
     * клавиатура продолжала бы уходить в элемент, которого больше нет на
     * экране. После смены зовёт {@link onDidChangeParent} (хук для виджетов,
     * вешающих слушатели на родителя, — MenuBarElement).
     */
    private setParent(parent: TUIElement | null): void {
        const oldRoot = this.getRoot(); // снимок ДО мутации — по ещё живой цепочке
        if (parent === null && this._parent !== null) {
            this.releaseFocusIfInside();
            // Отцепление — место, где поддерево рисовалось, надо перерисовать.
            // Rect потомков вложены в наш (Н2) — достаточно верхнего. Запись
            // на СТАРЫЙ корень: только он знает экранные координаты кадра.
            if (this.lastPaintedRect !== null && oldRoot !== null) {
                oldRoot.pendingDetachDamage.push(this.lastPaintedRect);
            }
            this.clearPaintedRects();
        }
        const oldParent = this._parent;
        this._parent = parent;
        if (parent) {
            // Безусловно: даже чистое поддерево обязано пере-резолвиться в
            // контексте нового родителя (другой каскад/состояния предков).
            this.markStyleDirty();
        }
        this.onDidChangeParent(oldParent, parent);

        const newRoot = this.getRoot();
        if (oldRoot !== newRoot) {
            if (oldRoot !== null) this.fireDidDisconnect();
            if (newRoot !== null) this.fireDidConnect(newRoot);
        }
    }

    /**
     * Хук смены родителя: вызывается после каждого перецепления. Базовая
     * реализация пуста; переопределяется вместо запрещённого override
     * setParent. Для доступа к КОРНЮ используйте {@link onDidConnect} — на
     * момент этого хука поддерево может быть ещё не укоренено.
     */
    protected onDidChangeParent(_oldParent: TUIElement | null, _newParent: TUIElement | null): void {
        // Базовая реализация ничего не делает.
    }

    // ─── Подключение к дереву (аналог DOM connectedCallback) ───
    //
    // «Прикреплён к родителю» ≠ «подключён к укоренённому дереву»: поддерево
    // может собираться отвязанно и укорениться позже (или наоборот). Хуки ниже
    // сообщают каждому узлу перемещаемого поддерева о смене укоренённости —
    // это пропагация СОБЫТИЯ, не состояния (getRoot() остаётся производным,
    // протухать нечему; ср. кэш root, удалённый в #214).

    /**
     * Поддерево подключилось к укоренённому дереву: внутри хука
     * `getRoot() === root`. Перенос между родителями (даже внутри одного
     * дерева) — это всегда пара disconnect → connect: будьте идемпотентны.
     * Скрытые (hidden) узлы получают хук наравне с видимыми — подключение
     * не зависит от видимости. НЕ полагайтесь на `root.focusManager` — он
     * появляется позже (TuiApplication.run). Хук не должен бросать; мутации
     * разрешены только в собственном поддереве. Если хук удаляет узел из ещё
     * не обойдённой части дерева, тот получит disconnect без предшествовавшего
     * connect-уведомления (подключение — факт топологии, уведомления
     * догоняют).
     */
    protected onDidConnect(_root: TUIElement): void {
        // Базовая реализация ничего не делает.
    }

    /**
     * Поддерево отключилось от укоренённого дерева: внутри хука
     * `getRoot() === null`. Прежний root хук хранит сам, если нужен для
     * отписки (DOM-прецедент: disconnectedCallback тоже без аргументов).
     */
    protected onDidDisconnect(): void {
        // Базовая реализация ничего не делает.
    }

    /** Подключён ли элемент к укоренённому дереву. */
    public get isConnected(): boolean {
        return this.getRoot() !== null;
    }

    /**
     * Pre-order обход поддерева (родитель раньше детей — DOM tree order).
     * Снимок детей берётся ДО вызова хука узла, перед рекурсией проверяется
     * актуальность связи: ребёнок, добавленный хуком, получит свой connect
     * через собственный setParent; удалённый — уже получил disconnect и
     * пропускается.
     */
    private fireDidConnect(root: TUIElement): void {
        const children = [...this.getChildren()];
        this.onDidConnect(root);
        for (const child of children) {
            if (child.getParent() === this) child.fireDidConnect(root);
        }
    }

    private fireDidDisconnect(): void {
        const children = [...this.getChildren()];
        this.onDidDisconnect();
        for (const child of children) {
            if (child.getParent() === this) child.fireDidDisconnect();
        }
    }

    /**
     * Корень дерева — **производный** от цепочки родителей: прогулка вверх до
     * вершины; если вершина — якорь (setAsRoot), это и есть корень, иначе
     * поддерево отсоединено и корня нет. Раньше root был кэшем, который
     * пропагировался вниз через getChildren() при setParent — контейнеры,
     * прячущие детей из getChildren() (неактивные вкладки), оставляли их с
     * протухшим null-root навсегда (семейство багов #204: focus()/open()
     * молча не работали). Живая цепочка родителей протухнуть не может.
     */
    public getRoot(): TUIElement | null {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let current: TUIElement = this;
        while (current._parent !== null) {
            current = current._parent;
        }
        return current.isRootAnchor ? current : null;
    }

    /**
     * Ближайший overlay-слой вверх по дереву (попапы, контекстные меню,
     * докнутые виджеты). Элементы-хосты слоёв (BodyElement, OverlayHostElement)
     * переопределяют и возвращают свой слой.
     */
    public getOverlayLayer(): OverlayLayer | null {
        return this.getParent()?.getOverlayLayer() ?? null;
    }

    /**
     * Sets this element as the root (used for testing and by BodyElement).
     * Помечает элемент якорем — getRoot() признаёт корнем только вершину
     * цепочки с этой меткой. Уже собранное поддерево получает
     * {@link onDidConnect} (поздний setAsRoot легален); повторный вызов —
     * no-op; якорь на узле с родителем запрещён (getRoot() не видит якорь в
     * середине цепочки — сработал бы только после detach, миной).
     */
    public setAsRoot(): void {
        if (this.isRootAnchor) return;
        if (this._parent !== null) {
            throw new Error("TUIElement.setAsRoot: якорь корня допустим только на вершине цепочки (без родителя)");
        }
        this.isRootAnchor = true;
        this.fireDidConnect(this);
    }

    /**
     * Sets a callback to be invoked when markDirty() reaches the root element.
     * Used by TuiApplication to schedule async re-renders.
     */
    public setRequestRenderCallback(callback: (() => void) | null): void {
        this.requestRenderCallback = callback;
    }

    // ─── Intrinsic Size API ───

    public getMinIntrinsicWidth(_height: number): number {
        return 0;
    }

    public getMaxIntrinsicWidth(_height: number): number {
        return 0;
    }

    public getMinIntrinsicHeight(_width: number): number {
        return 0;
    }

    public getMaxIntrinsicHeight(_width: number): number {
        return 0;
    }

    /**
     * Хелпер контейнера: позиционирует ребёнка (localPosition) и прогоняет его
     * layout — одна строка вместо ритуала из двух-трёх записей. globalPosition
     * не трогает: он производный.
     */
    protected layoutChild(child: TUIElement, x: number, y: number, constraints: BoxConstraints): Size {
        child.localPosition = new Offset(x, y);
        return child.layout(constraints);
    }

    /**
     * Единственный публичный вход в layout — НЕ переопределять (переопределяется
     * {@link performLayout}). Запоминает входные constraints (их читает
     * геометрическая проверка validateTree) и следит за контрактом: размер после
     * layout обязан удовлетворять constraints. «Контент не влез» — вопрос
     * отрисовки (клип), а не геометрии; занимать меньше выделенного можно только
     * под loose-constraints родителя. См. docs/LAYOUT.md, «Контракт performLayout».
     */
    public layout(constraints: BoxConstraints): Size {
        this.lastConstraintsValue = constraints;
        const result = this.performLayout(constraints);
        if (!constraints.isSatisfiedBy(result)) {
            throw new Error(
                `${this.constructor.name}: performLayout вернул ${result.width}×${result.height}, ` +
                    `нарушив constraints [${constraints.minWidth}..${constraints.maxWidth}]×` +
                    `[${constraints.minHeight}..${constraints.maxHeight}]`,
            );
        }
        if (result.width !== this.allocatedSize.width || result.height !== this.allocatedSize.height) {
            throw new Error(
                `${this.constructor.name}: performLayout вернул ${result.width}×${result.height}, ` +
                    `но записал allocatedSize ${this.allocatedSize.width}×${this.allocatedSize.height}`,
            );
        }
        return result;
    }

    /** Constraints последнего layout() — null, если layout ещё не вызывался. */
    public get lastLayoutConstraints(): BoxConstraints | null {
        return this.lastConstraintsValue;
    }

    private lastConstraintsValue: BoxConstraints | null = null;

    /**
     * Переопределяемая реализация layout: применяет constraints к выделенной
     * области. Вызывается ТОЛЬКО из {@link layout} — снаружи зовите layout().
     */
    protected performLayout(constraints: BoxConstraints): Size {
        const resultSize = constraints.constrain(this.allocatedSize);
        this.allocatedSize = resultSize;
        this.isLayoutDirty = false;
        return resultSize;
    }

    /**
     * Дефолт: залить собственный фон (если он задан собственным стилем) и
     * отрисовать детей. Контейнер, которому нужно собственное полотно (рамка,
     * заголовок), рисует его и зовёт {@link renderChildren}; полностью
     * кастомный рендер (виртуализация, скролл-сдвиг) переопределяет метод
     * целиком — и тогда сам зовёт {@link paintOwnBackground} первой строкой,
     * если хочет фон от каскада.
     */
    public render(context: RenderContext): void {
        this.paintOwnBackground(context);
        this.renderChildren(context);
    }

    /**
     * Заливает прямоугольник элемента resolvedStyle.bg, если bg задан
     * СОБСТВЕННЫМ стилем — базой или сработавшим when-вариантом. Элементы без
     * собственного bg прозрачны (как в CSS). Сентинелы INHERITED_* тоже
     * считаются «задан»: это намеренная перезаливка цветом родителя (INHERITED_BG)
     * или инверсия (INHERITED_FG). Выход за границы невозможен — контекст
     * элемента уже клипован родителем.
     *
     * Заливка непрозрачна, поэтому кладёт ячейку целиком, вместе со сбросом
     * флагов стиля: собственный фон — это новая поверхность, и атрибуты того,
     * что нарисовано под ней раньше в этом кадре (подчёркивание диагностики под
     * попапом, жирный токен под диалогом), на ней проступать не должны.
     *
     * Полупрозрачный собственный bg уже скомпозичен каскадом с унаследованным
     * (см. {@link performStyleResolution}); `TRANSPARENT_COLOR` (`#RRGGBB00`)
     * считается «фона нет» — как CSS `transparent`, элемент ничего не красит.
     */
    protected paintOwnBackground(context: RenderContext): void {
        if (!this.paintsOwnBackgroundValue) return;
        const { fg, bg } = this.resolvedStyleValue;
        const { width, height } = this.layoutSize;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                context.setCell(x, y, { char: " ", fg, bg, style: StyleFlags.None });
            }
        }
    }

    /** true, если фон задан собственным стилем (см. {@link paintOwnBackground}). */
    public get hasOwnBackground(): boolean {
        return this.paintsOwnBackgroundValue;
    }

    /**
     * Сырые цвета после when-merge, до резолва токенов/сентинелов: что элемент
     * «попросил сам» (undefined = наследует). Для инспектора и тестов.
     */
    public get appliedStyle(): { fg?: StyleColor; bg?: StyleColor } {
        return { fg: this.appliedFgValue, bg: this.appliedBgValue };
    }

    /**
     * Каноничная отрисовка детей: каждый видимый ребёнок получает контекст со
     * сдвигом на свою localPosition и клипом по своим границам (дети не рисуют
     * за пределами выделенной области). Скрытые (hidden) пропускаются. Это тот
     * самый цикл, который раньше был скопирован в десяток контейнеров.
     */
    protected renderChildren(context: RenderContext): void {
        for (const child of this.getChildren()) {
            if (child.hidden) continue;
            this.renderChild(context, child);
        }
    }

    /**
     * Отрисовка одного ребёнка в контексте родителя: сдвиг на localPosition,
     * клип по границам ребёнка, затем его тень (см. {@link shadow}) — уже в
     * контексте родителя, потому что она лежит за клипом ребёнка. Тень не
     * зависит от того, попал ли сам ребёнок в клип: damage-rect может задеть
     * только полосу тени (перерисовался виджет под ней), и тогда ребёнок
     * пропускается, а тень обязана лечь заново.
     */
    protected renderChild(context: RenderContext, child: TUIElement): void {
        const offset = new Offset(child.localPosition.dx, child.localPosition.dy);
        const clip = new Rect(child.globalPosition, child.layoutSize);
        const childContext = context.withOffset(offset).withClip(clip);
        // Пустой клип — ребёнок целиком вне отрисовываемой области: пропуск
        // всего поддерева, включая side-эффекты его render.
        if (!childContext.clipRect.isEmpty) child.render(childContext);
        if (child.shadow) this.paintChildShadow(context, child);
    }

    /**
     * Тень ребёнка (см. {@link shadow}) в контексте РОДИТЕЛЯ: колонка справа
     * (x = right, строки top+1…bottom) и строка снизу (y = bottom, колонки
     * left+1…right) — классический сдвиг 1×1. Ячейка затемняется цветом
     * `widget.shadow` из var-scope ребёнка: bg композитит грид, fg — здесь
     * (грид кладёт fg с альфой на bg, а не на прежний fg); терминальный
     * DEFAULT_COLOR у fg не трогаем — смешивать не с чем.
     *
     * Широкий глиф (CJK, эмодзи) наполовину не красится: голова тянет цвета в
     * продолжение (`Grid.updateCell`), поэтому глиф под кромкой тени
     * затемняется целиком — тень на этой строке шире на колонку. Продолжение
     * в полосе пропускается: его голова либо сама в полосе (уже покрашена —
     * иначе двойная тень), либо внутри ребёнка (его глиф у правой кромки).
     * Единственное исключение — голова в пропущенном нижнем левом углу: такой
     * глиф красится целиком через голову.
     */
    protected paintChildShadow(context: RenderContext, child: TUIElement): void {
        const color = child.styleVar("widget.shadow");
        if (color === TRANSPARENT_COLOR) return;
        const left = child.localPosition.dx;
        const top = child.localPosition.dy;
        const right = left + child.layoutSize.width;
        const bottom = top + child.layoutSize.height;
        const shadeCell = (x: number, y: number, cell: ReadonlyCellData): void => {
            context.setCell(x, y, { bg: color, fg: cell.fg < 0 ? cell.fg : compositeOver(color, cell.fg) });
        };
        const shade = (x: number, y: number, wholeGlyph: boolean): void => {
            const cell = context.getCell(x, y);
            if (cell === null) return;
            if (cell.width !== 0) {
                shadeCell(x, y, cell);
                return;
            }
            if (!wholeGlyph) return;
            const head = context.getCell(x - 1, y);
            if (head === null) return;
            shadeCell(x - 1, y, head);
        };
        for (let y = top + 1; y <= bottom; y++) shade(right, y, false);
        for (let x = left + 1; x < right; x++) shade(x, bottom, x === left + 1);
    }

    // ─── Hit-testing ───
    //
    // Правило системы (Н6): рендер и Tab обходят детей ВПЕРЁД, хит-тест — тем
    // же списком НАЗАД (последний нарисован сверху). Правило зашито в шаблон
    // ниже и не переопределяется; контейнер объявляет отличия только в двух
    // симметричных точках — {@link hitTestChildren} (зеркало
    // {@link renderChildren}) и {@link hitTestSelf}.

    /**
     * Финальный шаблон хит-теста — НЕ переопределять (кастомизация — через
     * {@link hitTestChildren}/{@link hitTestSelf}): скрытое не кликается,
     * вне собственных границ хита нет (инвариант вложенности Н2 гарантирует,
     * что и у детей его там нет), дети опрашиваются в обратном порядке
     * отрисовки, затем — сам элемент.
     */

    public elementFromPoint(point: Point): TUIElement | null {
        if (this.hidden) return null; // скрытое не кликается
        const bounds = new Rect(this.globalPosition, this.layoutSize);
        if (!bounds.containsPoint(point)) return null;

        const hit = this.hitTestChildren(point);
        if (hit) return hit;

        return this.hitTestSelf(point) ? this : null;
    }

    /**
     * Хит-тест детей — зеркало {@link renderChildren}: тот же список, обратный
     * порядок (верхний — первый), скрытых пропускает сам elementFromPoint
     * ребёнка. Переопределение — для контейнеров с осознанно другой политикой:
     * презентационные строки ListViewElement (`null` — мышь у контейнера),
     * modal-хвост OverlayLayer.
     */
    protected hitTestChildren(point: Point): TUIElement | null {
        const children = this.getChildren();
        for (let i = children.length - 1; i >= 0; i--) {
            const hit = children[i].elementFromPoint(point);
            if (hit) return hit;
        }
        return null;
    }

    /**
     * Берёт ли элемент точку на себя, когда никто из детей её не взял.
     * Дефолт — да (непрозрачный бокс). `false` — прозрачный для кликов
     * контейнер: точка проваливается к элементам ПОД ним (OverlayLayer без
     * попапа в этой точке).
     */
    protected hitTestSelf(_point: Point): boolean {
        return true;
    }

    // ─── Query API (querySelector / querySelectorAll) ───

    public querySelector(selector: string): TUIElement | null {
        return querySelector(this, selector);
    }

    public querySelectorAll(selector: string): TUIElement[] {
        return querySelectorAll(this, selector);
    }
}
