import { BoxConstraints, Offset, Point, Rect, Size } from "@tuidom/core/common/geometryPromitives";
import type { TUIEventBase } from "@tuidom/core/dom/events/tuiEventBase";
import type { TUIKeyboardEvent } from "@tuidom/core/dom/events/tuiKeyboardEvent";
import { type TUIContextMenuEvent, TUIMouseEvent, type TUIMouseEventType } from "@tuidom/core/dom/events/tuiMouseEvent";
import type { StyleColor, StyleResolutionContext } from "@tuidom/core/dom/styles/tuiStyle";
import type { RenderContext } from "@tuidom/core/dom/tuiElement";
import { TUIElement } from "@tuidom/core/dom/tuiElement";
import type { CellPatch } from "@tuidom/core/rendering/grid";

import { ScrollableElement, type ScrollViewportInfo } from "../scrollbar/scrollableElement.ts";

const DEFAULT_INDENT_SIZE = 2;
// Окно, в течение которого напечатанные символы складываются в одну последовательность
// быстрого поиска; после паузы буфер сбрасывается (как в VS Code / файловых менеджерах).
const TYPEAHEAD_TIMEOUT_MS = 800;
const ROW_SEPARATOR_CHAR = "\u2500";

/**
 * Состояние «строка под указателем ИЛИ под курсором сфокусированного списка» —
 * то, что в вебе назвали бы «строка в фокусе внимания». Ставится на обёртку
 * строки, поэтому потомкам доступно селектором `in:rowActive` и методом
 * {@link TUIElement.hasStyleStateWithin} — так строка раскрывает свои
 * инлайн-кнопки, ничего не зная про список.
 *
 * Почему не `hover`: диспатчер мыши ставит hover на ВСЮ цепочку target→root, а
 * строки презентационные — target'ом всегда оказывается сам список. То есть
 * `in:hover` у потомка строки был бы истиной для всех строк разом, стоит мыши
 * оказаться где угодно над списком.
 */
export const LIST_ROW_ACTIVE_STATE = "rowActive";

export interface IListRowOptions {
    /** Родительская строка; глубина/отступ выводятся из цепочки родителей. */
    readonly parentId?: string;
    /**
     * Текст для typeahead-поиска; строки без label быстрый поиск пропускает.
     * Сам typeahead выключается опцией конструктора `typeahead: false`.
     */
    readonly label?: string;
    /**
     * Высота строки в строках экрана (целое ≥ 1, по умолчанию 1). Вся строка —
     * одна единица списка: курсор, выделение, hover, клик по любой её строке
     * экрана и шаг стрелок относятся к ней целиком.
     *
     * `"auto"` — высоту назначает сама строка: `getMinIntrinsicHeight` её
     * элемента при ширине, которая ей достаётся (переносящийся текст). Список
     * перемеряет такие строки, когда меняется его ширина; до первого layout
     * они в одну строку экрана.
     */
    readonly height?: number | "auto";
    /**
     * Строка добавляется свёрнутой: дети, добавленные под неё потом, скрыты, а
     * шеврон смотрит вправо. {@link ListViewElement.onCollapsedChanged} при этом
     * не зовётся — это начальное состояние, а не действие пользователя. Владелец,
     * который пересобирает строки из своей модели, не ловит свои же события.
     */
    readonly collapsed?: boolean;
    /**
     * Линия `─` во всю ширину над строкой — граница группы (разделитель quick
     * pick'а эталона). Контракт тот же, что у {@link IListViewOptions.rowSeparatorColor}:
     * линия не часть строки, hover и выделение её не красят, клик по ней ничего
     * не выбирает, навигация её не посещает, а высота контента и прокрутка её
     * учитывают. Над первой видимой строкой линии нет (как `border-top` первой
     * строки у эталона), а с `rowSeparatorColor` линия под предыдущей строкой
     * уже есть — вторая не добавляется. Цвет — {@link IListViewOptions.groupSeparatorColor}.
     */
    readonly separatorBefore?: boolean;
}

export interface IListViewOptions {
    readonly indentSize?: number;
    readonly typeahead?: boolean;
    /**
     * Цвет разделителя: после каждой строки список рисует линию `─` во всю
     * ширину. Линия — не часть строки: hover и выделение её не красят, клик по
     * ней строку не выбирает. Не задан — разделителей нет.
     */
    readonly rowSeparatorColor?: StyleColor;
    /** Цвет линий {@link IListRowOptions.separatorBefore}; по умолчанию `widget.border`. */
    readonly groupSeparatorColor?: StyleColor;
    /** См. {@link ListViewElement.openOnSingleClick}. */
    readonly openOnSingleClick?: boolean | (() => boolean);
}

interface ListRow {
    readonly element: TUIElement;
    readonly host: ListRowHostElement;
    readonly id: string;
    readonly parentId: string | null;
    readonly depth: number;
    readonly label: string | undefined;
    /** Для строки `"auto"` — последний замер (см. {@link ListViewElement.measureRow}). */
    height: number;
    readonly autoHeight: boolean;
    readonly separatorBefore: boolean;
    hidden: boolean;
}

/**
 * Внутренняя обёртка строки: владеет when-вариантами состояний
 * (hover < selected < selected+in:focus — порядок = приоритет) и сдвигом
 * контента (гуттер иерархии). Состояния ставит список; in:focus видит
 * focus-состояние самого списка (строки презентационные и фокуса не имеют).
 * Пост-рендерный оверлей прежней реализации умер: смена состояния меняет
 * resolvedStyle строки, дети без собственных цветов наследуют результат, а
 * явные посимвольные подсветки (match highlight) выделение переживают.
 */
class ListRowHostElement extends TUIElement {
    public contentX = 0;
    private readonly child: TUIElement;

    public constructor(child: TUIElement) {
        super();
        this.child = child;
        this.appendChild(child);
        this.style = {
            when: [
                { states: ["hover"], bg: "list.hoverBackground" },
                {
                    states: ["selected"],
                    fg: "list.inactiveSelectionForeground",
                    bg: "list.inactiveSelectionBackground",
                },
                {
                    states: ["selected", "in:focus"],
                    fg: "list.activeSelectionForeground",
                    bg: "list.activeSelectionBackground",
                },
            ],
        };
    }

    protected override performLayout(constraints: BoxConstraints): Size {
        const size = super.performLayout(constraints);
        this.layoutChild(
            this.child,
            this.contentX,
            0,
            BoxConstraints.tight(new Size(Math.max(0, size.width - this.contentX), size.height)),
        );
        return size;
    }
}

/**
 * Виртуализирующий список: настоящие TUIElement-дети высотой в одну или
 * несколько строк экрана ({@link IListRowOptions.height}). Прокрутка привязана
 * к верху строки: инвариант вложенности не даёт показать строку наполовину.
 *
 * Потребитель императивно собирает произвольные строки-элементы и добавляет их
 * через {@link appendRow}; контейнер прячет внутри виртуализацию (layout и render
 * получают только строки видимого окна), иерархию со сворачиванием (`parentId` +
 * {@link setCollapsed}), скрытие ({@link setRowHidden}) и общие механики списка:
 * курсор, множественный выбор, клавиатуру, hover, typeahead и сигнал контекстного
 * меню. У каждой строки обязан быть непустой `element.id` — без него appendRow
 * бросает ошибку.
 *
 * Контракт строк: строки — презентационные. Хит-тест всегда возвращает сам
 * контейнер, поэтому строки не получают mouse-событий и фокуса; вся семантика
 * клика/клавиатуры принадлежит списку. Единственное исключение — делегация
 * левого клика без модификаторов: контейнер ре-диспатчит click/dblclick в
 * поддерево видимой строки, и если чей-то listener вызвал `preventDefault()`,
 * клик считается потреблённым — курсор, выделение и активация не трогаются.
 * Так строка может нести инлайн-кнопки (обычные элементы с click-listener'ом),
 * не зная ничего про список. Фокуса такая кнопка не берёт (строки вне Tab-обхода),
 * поэтому «строка в фокусе внимания» выражена состоянием
 * {@link LIST_ROW_ACTIVE_STATE} на обёртке строки — по нему кнопка решает,
 * показываться ли ей. Выделение и hover рисуются пост-оверлеем
 * поверх отрендеренной строки: перекрашиваются только ячейки, чьи цвета совпадают
 * с унаследованными fg/bg контейнера, так что собственные цвета строки (подсветка
 * совпадения, приглушённый номер) выделение переживают. Строка, явно выставившая
 * цвет, равный унаследованному, неотличима от ненастроенной и тоже будет
 * перекрашена — это осознанное ограничение механизма.
 */
export class ListViewElement extends ScrollableElement {
    private readonly indentSize: number;
    private readonly typeaheadEnabled: boolean;
    private readonly rowSeparatorColor: StyleColor | null;
    private readonly groupSeparatorColor: StyleColor;
    /** Ширина последнего layout: по ней меряются строки `"auto"`; 0 — layout ещё не было. */
    private measureWidth = 0;
    private autoRowCount = 0;

    private rowById = new Map<string, ListRow>();
    /** Дети по родителю в порядке добавления; ключ null — верхний уровень. */
    private childIds = new Map<string | null, string[]>();
    private collapsedIds = new Set<string>();

    /** Ленивая DFS-проекция видимых строк; null = требуется пересборка. */
    private visibleRows: ListRow[] | null = null;
    private visibleIndexById = new Map<string, number>();
    /** Верхняя строка экрана каждой видимой строки (в строках контента), параллельно {@link visibleRows}. */
    private rowTops: number[] = [];
    /** Высота контента в строках экрана: сумма слотов (строка + разделитель). */
    private contentLines = 0;
    private hasCollapsibleRows = false;
    /**
     * Окно строк, реально разложенное последним performLayout. Делегация кликов
     * (см. {@link delegateToRowChild}) доверяет позициям детей только внутри него:
     * скролл или пересборка проекции между кадрами делают layout недействительным
     * (-1), и незалейаученные строки с ленивыми позициями (0,0)/80×24 не ловят
     * чужие клики.
     */
    private lastLayoutScrollTop = -1;
    private lastLayoutViewportHeight = 0;
    /** Индексы строк [start, end), разложенных последним performLayout. */
    private lastLayoutStartIndex = 0;
    private lastLayoutEndIndex = 0;
    /** Строки, разложенные последним performLayout (см. {@link invalidateRowsLeavingWindow}). */
    private laidOutRows: readonly ListRow[] = [];

    private cursorIndex = 0;
    /**
     * Курсор снят ({@link clearCursor}): ни одна строка не текущая и не
     * подсвечена. `cursorIndex` при этом хранит прежнее место — его снова
     * займёт следующая постановка курсора.
     */
    private cursorCleared = false;
    private anchorIndex = 0;
    private selectedIds = new Set<string>();
    /**
     * Линия вьюпорта под указателем. Не индекс строки: строки уезжают из-под неподвижной мыши
     * (прокрутка, {@link clear} с новыми строками), а hover остаётся за тем, что под ней, как `:hover` в CSS.
     */
    private hoveredLine: number | null = null;
    /** Курсор, запомненный по id на время грязной проекции (restoreSelection дерева). */
    private pendingCursorId: string | null = null;
    private pendingCursorIndex = 0;

    private typeaheadBuffer = "";
    private typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

    public onSelect: ((element: TUIElement) => void) | null = null;
    /** Открыть строку: Enter, двойной клик по строке без детей, а с {@link openOnSingleClick} — и одиночный. */
    public onActivate: ((element: TUIElement) => void) | null = null;
    public onCollapsedChanged: ((element: TUIElement, collapsed: boolean) => void) | null = null;
    public onContextMenu: ((element: TUIElement, screenX: number, screenY: number) => void) | null = null;
    /**
     * Контекстное меню мимо строк: правый клик ниже последней строки или по
     * разделителю, а от клавиатуры — когда текущей строки нет (якорь — левый
     * верхний угол списка). Курсор и выбор не меняются.
     */
    public onEmptyAreaContextMenu: ((screenX: number, screenY: number) => void) | null = null;
    /**
     * Одиночный левый клик по строке без детей (без модификаторов) открывает её —
     * `workbench.list.openMode: singleClick` эталона. Выключено по умолчанию:
     * строку открывают двойной клик и Enter. Читается на каждом клике.
     */
    public openOnSingleClick: boolean | (() => boolean);

    public constructor(options?: IListViewOptions) {
        super();
        this.focusable = true;
        this.indentSize = options?.indentSize ?? DEFAULT_INDENT_SIZE;
        this.typeaheadEnabled = options?.typeahead ?? true;
        this.rowSeparatorColor = options?.rowSeparatorColor ?? null;
        this.groupSeparatorColor = options?.groupSeparatorColor ?? "widget.border";
        this.openOnSingleClick = options?.openOnSingleClick ?? false;
        // Смена фокуса входит в LIST_ROW_ACTIVE_STATE курсорной строки, а
        // FocusManager метит поддерево только style-грязным — раскрытие же
        // меняет ГЕОМЕТРИЮ строки, поэтому нужен пересчёт layout.
        this.addEventListener("focus", () => {
            this.markDirty();
        });
        this.addEventListener("blur", () => {
            this.markDirty();
        });
    }

    // ─── Rows ───

    public appendRow(element: TUIElement, options?: IListRowOptions): void {
        const id = element.id;
        if (id === undefined || id === "") {
            throw new Error(
                `ListViewElement: every row element must have a non-empty id (row #${this.rowById.size} has none)`,
            );
        }
        if (this.rowById.has(id)) {
            throw new Error(`ListViewElement: duplicate row id "${id}"`);
        }
        const parentId = options?.parentId ?? null;
        let depth = 0;
        if (parentId !== null) {
            const parent = this.rowById.get(parentId);
            if (!parent) {
                throw new Error(`ListViewElement: unknown parentId "${parentId}" for row "${id}"`);
            }
            depth = parent.depth + 1;
        }

        const requested = options?.height ?? 1;
        const autoHeight = requested === "auto";
        const height = autoHeight ? 1 : requested;
        if (!Number.isInteger(height) || height < 1) {
            throw new Error(`ListViewElement: row "${id}" height must be an integer >= 1 (got ${height})`);
        }

        const host = new ListRowHostElement(element);
        const row: ListRow = {
            element,
            host,
            id,
            parentId,
            depth,
            label: options?.label,
            height,
            autoHeight,
            separatorBefore: options?.separatorBefore === true,
            hidden: false,
        };
        this.rowById.set(id, row);
        if (autoHeight) this.autoRowCount++;
        if (options?.collapsed === true) this.collapsedIds.add(id);
        let siblings = this.childIds.get(parentId);
        if (!siblings) {
            siblings = [];
            this.childIds.set(parentId, siblings);
        }
        siblings.push(id);
        this.appendChild(host);

        this.appendToProjection(row);
        this.markDirty();
    }

    public clear(): void {
        this.setChildren([]);
        this.rowById.clear();
        this.childIds.clear();
        this.collapsedIds.clear();
        this.selectedIds.clear();
        this.autoRowCount = 0;
        this.visibleRows = null;
        this.visibleIndexById.clear();
        this.rowTops = [];
        this.contentLines = 0;
        this.lastLayoutScrollTop = -1;
        this.laidOutRows = [];
        this.cursorIndex = 0;
        this.cursorCleared = false;
        this.anchorIndex = 0;
        this.pendingCursorId = null;
        this.pendingCursorIndex = 0;
        this.scrollTop = 0;
        this.scrollLeft = 0;
        this.markDirty();
    }

    public get rowCount(): number {
        return this.rowById.size;
    }

    // ─── Visibility: collapse / hide ───

    public setCollapsed(id: string, collapsed: boolean): void {
        const row = this.requireRow(id);
        if (!this.rowHasChildren(id)) return;
        if (this.collapsedIds.has(id) === collapsed) return;
        if (collapsed) {
            this.collapsedIds.add(id);
        } else {
            this.collapsedIds.delete(id);
        }
        this.onCollapsedChanged?.(row.element, collapsed);
        this.invalidateProjection();
        this.markDirty();
    }

    public toggleCollapsed(id: string): void {
        this.setCollapsed(id, !this.collapsedIds.has(id));
    }

    public isCollapsed(id: string): boolean {
        return this.collapsedIds.has(id);
    }

    /** Снимок свёрнутых строк — восстановление состояния после полной пересборки. */
    public getCollapsedIds(): readonly string[] {
        return [...this.collapsedIds];
    }

    /**
     * Есть ли в видимой проекции развёрнутая строка с детьми — семантика
     * VS Code `viewHasSomeCollapsibleResult` (тумблер Collapse All/Expand All).
     */
    public hasVisibleExpandedRow(): boolean {
        return this.ensureProjection().some((row) => this.rowHasChildren(row.id) && !this.collapsedIds.has(row.id));
    }

    public setRowHidden(id: string, hidden: boolean): void {
        const row = this.requireRow(id);
        if (row.hidden === hidden) return;
        row.hidden = hidden;
        this.invalidateProjection();
        this.markDirty();
    }

    // ─── Cursor / selection ───

    public getCursorElement(): TUIElement | null {
        if (this.cursorCleared) return null;
        const rows = this.ensureProjection();
        if (this.cursorIndex >= 0 && this.cursorIndex < rows.length) {
            return rows[this.cursorIndex].element;
        }
        return null;
    }

    /**
     * Все выбранные строки. Если множественный выбор пуст, возвращает строку под
     * курсором (в виде массива из одного элемента). Порядок — как в списке.
     */
    public getSelectedElements(): TUIElement[] {
        const rows = this.ensureProjection();
        if (this.selectedIds.size === 0) {
            const cursor = this.getCursorElement();
            return cursor ? [cursor] : [];
        }
        const result: TUIElement[] = [];
        for (const row of rows) {
            if (this.selectedIds.has(row.id)) {
                result.push(row.element);
            }
        }
        return result;
    }

    /**
     * Снимает курсор: ни одна строка не текущая и не подсвечена,
     * {@link getCursorElement} отдаёт `null`, а `Enter`/`Space` действовать не на
     * что. Это состояние «активных нет» у quick pick'а эталона (`activeItems = []`):
     * владелец показывает список, но выбор ещё не сделан. Курсор возвращается
     * любой его постановкой — {@link setCursorTo}, кликом, навигацией (`↓` из
     * снятого состояния идёт на первую строку, `↑` — на последнюю).
     */
    public clearCursor(): void {
        if (this.cursorCleared) return;
        this.cursorCleared = true;
        this.selectedIds.clear();
        this.markDirty();
    }

    /** Курсор снят {@link clearCursor} и с тех пор не ставился. */
    public get isCursorCleared(): boolean {
        return this.cursorCleared;
    }

    /** Ставит курсор на строку, раскрывая свёрнутых предков, и проматывает к ней. */
    public setCursorTo(id: string): void {
        const row = this.requireRow(id);
        for (let parentId = row.parentId; parentId !== null;) {
            const parent = this.rowById.get(parentId);
            /* v8 ignore start -- defensive: parent chains are validated at appendRow time */
            if (!parent) break;
            /* v8 ignore stop */
            if (this.collapsedIds.has(parent.id)) {
                this.setCollapsed(parent.id, false);
            }
            parentId = parent.parentId;
        }
        this.ensureProjection();
        const index = this.visibleIndexById.get(id);
        if (index !== undefined) {
            this.setSelectedIndex(index);
        }
    }

    /** Курсор уходит на строку, накрывающую линию на страницу (высота вьюпорта − 1) ниже. */
    public focusPageDown(): void {
        this.setSelectedIndex(this.pageTargetIndex(1));
    }

    public focusPageUp(): void {
        this.setSelectedIndex(this.pageTargetIndex(-1));
    }

    private pageTargetIndex(direction: 1 | -1): number {
        const rows = this.ensureProjection();
        if (rows.length === 0) return 0;
        const pageSize = Math.max(1, this.layoutSize.height - 1);
        const current = Math.min(Math.max(this.cursorIndex, 0), rows.length - 1);
        const line = Math.min(Math.max(this.rowTops[current] + direction * pageSize, 0), this.contentLines - 1);
        const target = this.slotIndexAtLine(line);
        // Строка выше страницы: шаг всё равно двигает курсор хотя бы на одну строку.
        return target === current ? current + direction : target;
    }

    public focusFirst(): void {
        this.setSelectedIndex(0);
    }

    public focusLast(): void {
        this.setSelectedIndex(this.ensureProjection().length - 1);
    }

    // ─── ScrollableElement contract ───

    /**
     * Прокрутка привязана к началу строки ({@link snapScrollTop}): последняя
     * позиция — верх строки, с которой хвост списка влезает целиком, поэтому под
     * хвостом может остаться пустое место. Оно входит в высоту контента, чтобы
     * бегунок и кламп скролла видели ту же последнюю позицию.
     */
    public get contentHeight(): number {
        this.ensureProjection();
        // Не layoutSize: декоратор скроллбара спрашивает высоту контента ДО layout
        // списка, а ленивый layout по свободным ограничениям (вьюпорт во весь
        // контент) привязал бы смещение к нулю и стёр выставленное заранее.
        const viewportHeight = this.lastLayoutViewportHeight;
        const max = this.maxRowScrollTop(viewportHeight);
        return max === 0 ? this.contentLines : Math.max(this.contentLines, max + viewportHeight);
    }

    /** Смещение всегда — верх строки: строка не бывает видна наполовину (вложенность Н2). */
    public override scrollTo(left: number, top: number): void {
        super.scrollTo(left, this.snapScrollTop(top, this.layoutSize.height));
    }

    // Геттер, а не поле: базовый класс объявляет contentWidth абстрактным аксессором.
    // eslint-disable-next-line @typescript-eslint/class-literal-property-style
    public get contentWidth(): number {
        // Горизонтального скролла нет: строки живут в ширине вьюпорта и клипятся
        // справа. Ноль, а не ширина: не разложенный список ответил бы шириной
        // ленивого layout, и декоратор на кадр показал бы горизонтальную полосу.
        return 0;
    }

    // ─── TUIElement overrides ───

    /**
     * Строки презентационные: в хит-тест не спускаемся — вся семантика мыши
     * живёт в контейнере (и закуленные строки с непосчитанным layout не крадут
     * хиты у чужих углов экрана).
     */
    protected override hitTestChildren(_point: Point): TUIElement | null {
        return null;
    }

    /** Строки не участвуют в Tab-обходе — фокусируется только сам список. */
    public override getDepthFirstFocusableOrder(): TUIElement[] {
        return this.focusable ? [this] : [];
    }

    /**
     * Damage-обход не заходит в строки: их тысячи, офскрин-хосты держат
     * протухшие layout-позиции (виртуализация), а любая смена состояния списка
     * (скролл, курсор, данные) метит сам список — повреждается rect вьюпорта.
     */
    protected override get paintsSubtreeAtomically(): boolean {
        return true;
    }

    protected override performLayout(constraints: BoxConstraints): Size {
        // Базовый кламп считает по contentHeight, а тот — по прежнему вьюпорту
        // (у ещё не разложенного списка — по ленивому, во весь контент): смещение,
        // выставленное до первого layout, он обнулил бы. Привязываем к строке
        // по новому вьюпорту исходное смещение, а не результат базового клампа.
        const requestedScrollTop = this.scrollTop;
        const size = super.performLayout(constraints);
        if (size.width !== this.measureWidth) {
            this.measureWidth = size.width;
            // Новая ширина — новые высоты переносящихся строк, а с ними и верхи.
            if (this.autoRowCount > 0) this.invalidateProjection();
        }
        const rows = this.ensureProjection();
        this.scrollTop = this.snapScrollTop(requestedScrollTop, size.height);
        const [start, end] = this.windowIndices(this.scrollTop, size.height);
        const listFocused = this.isFocused;
        const hoveredIndex = this.hoveredRowIndex();
        for (let i = start; i < end; i++) {
            const row = rows[i];
            const y = this.rowTops[i] - this.scrollTop;
            row.host.contentX = this.rowContentX(row);
            // Состояния строк синхронизируются здесь: layout идёт в кадре ДО
            // резолва стилей. Вариант ДЛЯ layout — без markDirty, иначе кадр
            // оставлял бы корень грязным и следующий ввод рендерил бы пустой кадр.
            const isCursor = !this.cursorCleared && i === this.cursorIndex;
            row.host.setStyleStateDuringLayout("selected", isCursor || this.selectedIds.has(row.id));
            row.host.setStyleStateDuringLayout("hover", i === hoveredIndex);
            row.host.setStyleStateDuringLayout(LIST_ROW_ACTIVE_STATE, i === hoveredIndex || (isCursor && listFocused));
            // Строка выше вьюпорта (единственная в окне) режется по его высоте.
            const height = Math.min(row.height, size.height - y);
            this.layoutChild(row.host, 0, y, BoxConstraints.tight(new Size(size.width, height)));
        }
        this.invalidateRowsLeavingWindow(rows, start, end);
        this.lastLayoutScrollTop = this.scrollTop;
        this.lastLayoutViewportHeight = size.height;
        this.lastLayoutStartIndex = start;
        this.lastLayoutEndIndex = end;
        // Окно могло сместиться (скролл, пересборка проекции) — стилевой проход
        // этого же кадра обязан зайти в список и дорезолвить въехавшие строки,
        // остававшиеся style-dirty за кадром (смена темы/фокуса метит ВСЕ
        // строки, а резолвится только окно). Чистые строки отсеет ранний выход.
        this.markSubtreeStyleDirty();
        return size;
    }

    /**
     * Строки, которые были в окне прошлого layout и выпали из нынешнего, несут
     * устаревшую геометрию (прежняя ширина/позиция). Помечаем их
     * layout-грязными — тем же флагом, с которым живут ни разу не разложенные
     * строки: он и вернёт им честный layout при въезде в окно, и выведет их
     * из-под геометрических проверок `validateTree`.
     *
     * Окно умеет не только ехать, но и **сжиматься** — например, когда
     * `ScrollBarDecorator` спрашивает `contentWidth` у ещё не разложенного
     * списка: ленивый layout проходит по дефолтным 80×24, а следующий за ним
     * настоящий кладёт лишь пару видимых строк. Без этой уборки хвост остался
     * бы «чистым» с шириной 80 внутри 28-колоночного списка.
     *
     * Помним сами строки окна, а не индексы: между кадрами проекцию
     * пересобирают (добавили строки, сменилась ширина у строк `"auto"` —
     * скроллбар появился и сузил список), и прежние индексы уже о другом, а
     * строки те же. Цена — O(окна), а не O(N).
     */
    private invalidateRowsLeavingWindow(rows: readonly ListRow[], start: number, end: number): void {
        const window = new Set(rows.slice(start, end));
        for (const row of this.laidOutRows) {
            // Именно флаг, а не markDirty(): тот пошёл бы вверх и оставил
            // корень грязным после кадра (см. setStyleStateDuringLayout).
            if (!window.has(row)) row.host.isLayoutDirty = true;
        }
        this.laidOutRows = [...window];
    }

    /**
     * Стилевой проход виртуализирован, как layout/render/hitTest: резолвится
     * только видимое окно строк, O(вьюпорта) вместо O(N) на кадр. Офскрин-
     * строки остаются style-dirty до въезда в окно (см. performLayout).
     */
    protected override performChildrenStyleResolution(context: StyleResolutionContext): void {
        const rows = this.ensureProjection();
        const [start, end] = this.windowIndices(this.scrollTop, this.layoutSize.height);
        for (let i = start; i < end; i++) {
            rows[i].host.performStyleResolution(context);
        }
    }

    public override inspectState(): Record<string, unknown> {
        const rows = this.ensureProjection();
        return {
            cursorId: this.cursorCleared ? null : this.rowIdAt(this.cursorIndex),
            selectedIds: [...this.selectedIds].sort(),
            collapsedIds: [...this.collapsedIds].sort(),
            visibleCount: rows.length,
            totalCount: this.rowById.size,
            scrollTop: this.scrollTop,
        };
    }

    protected override performDefaultAction(event: TUIEventBase): void {
        if (event.type === "keypress") {
            this.handleKeypress(event as TUIKeyboardEvent);
        } else if (event.type === "click") {
            this.handleClick(event as TUIMouseEvent);
        } else if (event.type === "contextmenu") {
            this.handleContextMenu(event as TUIContextMenuEvent);
        } else if (event.type === "dblclick") {
            this.handleDblClick(event as TUIMouseEvent);
        } else if (event.type === "wheel") {
            this.handleWheel(event as TUIMouseEvent);
        } else if (event.type === "mousemove") {
            this.handleMouseMove(event as TUIMouseEvent);
        } else if (event.type === "mouseleave") {
            this.handleMouseLeave();
        } else {
            super.performDefaultAction(event);
        }
    }

    /**
     * Единый вход контекстного меню: от мыши — строка под кликом (мультивыбор по
     * выбранной строке не сбрасывается), от клавиатуры — строка курсора с якорем
     * на её глобальной позиции; строки нет — {@link onEmptyAreaContextMenu}.
     * Виджет только сигналит — сборка и показ меню на стороне владельца.
     */
    private handleContextMenu(event: TUIContextMenuEvent): void {
        const rows = this.ensureProjection();
        if (event.trigger === "mouse") {
            const index = this.rowIndexAtLocalY(event.localY);
            if (index === null) {
                this.onEmptyAreaContextMenu?.(event.screenX, event.screenY);
                return;
            }
            const row = rows[index];
            // Не сбрасываем множественный выбор, если кликнули по уже выбранной строке.
            if (!this.selectedIds.has(row.id)) {
                this.setSelectedIndex(index);
            } else {
                this.cursorIndex = index;
                this.applyCursor(index);
            }
            this.onContextMenu?.(row.element, event.screenX, event.screenY);
            return;
        }
        const row = this.cursorCleared ? undefined : rows.at(this.cursorIndex);
        if (row === undefined) {
            this.onEmptyAreaContextMenu?.(this.globalPosition.x, this.globalPosition.y);
            return;
        }
        this.onContextMenu?.(
            row.element,
            this.globalPosition.x,
            this.globalPosition.y + (this.rowTops[this.cursorIndex] - this.scrollTop),
        );
    }

    // ─── Render ───

    protected override renderViewport(context: RenderContext, viewport: ScrollViewportInfo): void {
        const rows = this.ensureProjection();
        const { scrollTop, viewportWidth, viewportHeight } = viewport;
        const resolved = this.resolvedStyle;

        // Границы клипа в локальных строках вьюпорта: строки вне клипа не льём
        // и не рендерим — при частичном damage-кадре список платит только за
        // пересечение со своим rect'ом.
        const clipTopY = Math.max(0, context.clipRect.y - context.offset.dy);
        const clipBottomY = Math.min(viewportHeight, context.clipRect.bottom - context.offset.dy);

        // 1. Заливка фоном списка (гуттер, разделители и область за строками).
        for (let screenY = clipTopY; screenY < clipBottomY; screenY++) {
            for (let x = 0; x < viewportWidth; x++) {
                context.setCell(x, screenY, { char: " ", fg: resolved.fg, bg: resolved.bg, width: 1 });
            }
        }

        const [start, end] = this.windowIndices(scrollTop, viewportHeight);
        const separatorFg = this.rowSeparatorColor === null ? null : this.resolveColor(this.rowSeparatorColor);
        // Лениво: палитра без этого токена не должна ронять список, где линий групп нет.
        let groupSeparatorFg: number | null = null;
        // Только строки, чьи слоты пересекают клип: частичный damage-кадр не платит за остальные.
        const first = Math.max(start, this.slotIndexAtLine(scrollTop + clipTopY));
        for (let rowIndex = first; rowIndex < end && this.rowTops[rowIndex] - scrollTop < clipBottomY; rowIndex++) {
            const row = rows[rowIndex];
            const topY = this.rowTops[rowIndex] - scrollTop;
            const bottomY = topY + row.height;

            // 2. Строка-обёртка: её when-состояния (hover/selected) уже
            // отрезолвлены каскадом — фон льёт база, дети наследуют результат.
            // Клип строки пересекается с клипом кадра: вне него ничего не ляжет.
            const host = row.host;
            const hostOffset = new Offset(host.localPosition.dx, host.localPosition.dy);
            const hostClip = new Rect(host.globalPosition, host.layoutSize);
            host.render(context.withOffset(hostOffset).withClip(hostClip));

            // 3. Шеврон сворачиваемой строки — поверх, на фоне строки, в её первой строке экрана.
            if (topY >= clipTopY && this.hasCollapsibleRows && this.rowHasChildren(row.id)) {
                const icon = this.collapsedIds.has(row.id) ? this.glyph("tree.collapsed") : this.glyph("tree.expanded");
                context.setCell(row.depth * this.indentSize, topY, {
                    char: icon,
                    fg: this.styleVar("list.deemphasizedForeground"),
                    bg: host.resolvedStyle.bg,
                    width: 1,
                });
            }

            // 4. Разделитель под строкой — на фоне списка, вне подсветки строки:
            // общий после каждой строки или граница группы над следующей.
            const lineFg =
                separatorFg ??
                (rows.at(rowIndex + 1)?.separatorBefore === true
                    ? (groupSeparatorFg ??= this.resolveColor(this.groupSeparatorColor))
                    : null);
            if (lineFg !== null && bottomY >= clipTopY && bottomY < clipBottomY) {
                for (let x = 0; x < viewportWidth; x++) {
                    context.setCell(x, bottomY, {
                        char: ROW_SEPARATOR_CHAR,
                        fg: lineFg,
                        bg: resolved.bg,
                        width: 1,
                    });
                }
            }
        }
    }

    // ─── Private: geometry ───

    /** Строки экрана строки списка вместе с общим разделителем под ней. */
    private slotHeight(row: ListRow): number {
        return row.height + (this.rowSeparatorColor === null ? 0 : 1);
    }

    /**
     * Линия границы группы над строкой, которая встаёт в проекцию следом за
     * `previousCount` строками: над первой её нет, а общий разделитель уже
     * провёл линию под предыдущей. Линия входит в слот предыдущей строки.
     */
    private groupLineBefore(row: ListRow, previousCount: number): number {
        return row.separatorBefore && previousCount > 0 && this.rowSeparatorColor === null ? 1 : 0;
    }

    /**
     * Индекс строки, чей слот (строка + разделитель) накрывает линию контента.
     * Линия за концом контента — последняя строка. Проекция обязана быть материализована.
     */
    private slotIndexAtLine(line: number): number {
        const tops = this.rowTops;
        let lo = 0;
        let hi = tops.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (tops[mid] <= line) lo = mid;
            else hi = mid - 1;
        }
        return lo;
    }

    /** Строка под линией вьюпорта; `null` — за контентом или на разделителе. */
    private rowIndexAtLocalY(localY: number): number | null {
        const rows = this.ensureProjection();
        const line = this.scrollTop + localY;
        if (rows.length === 0 || line < 0 || line >= this.contentLines) return null;
        const index = this.slotIndexAtLine(line);
        if (line >= this.rowTops[index] + rows[index].height) return null; // разделитель
        // Строка, срезанная низом вьюпорта, нарисована своими первыми строками (см. windowIndices).
        return index;
    }

    /**
     * Индексы строк [start, end), видимых в окне линий [scrollTop, scrollTop + height):
     * строка, не влезшая снизу, и строка выше вьюпорта режутся по нему.
     */
    private windowIndices(scrollTop: number, height: number): [number, number] {
        const rows = this.ensureProjection();
        if (rows.length === 0 || height <= 0 || scrollTop >= this.contentLines) return [0, 0];
        const start = this.slotIndexAtLine(Math.max(0, scrollTop));
        let end = start;
        const bottom = scrollTop + height;
        // Строка, начавшаяся до низа вьюпорта, в окне, даже если влезла не целиком: performLayout режет её по
        // вьюпорту (видны первые её строки, как у списка эталона), а не оставляет пустые строки под предыдущей.
        while (end < rows.length && this.rowTops[end] < bottom) end++;
        return [start, end];
    }

    /** Наибольшее смещение: верх первой строки, с которой хвост списка влезает целиком. */
    private maxRowScrollTop(viewportHeight: number): number {
        const rows = this.ensureProjection();
        const lowest = this.contentLines - viewportHeight;
        if (rows.length === 0 || lowest <= 0) return 0;
        let index = this.slotIndexAtLine(lowest);
        if (this.rowTops[index] < lowest && index + 1 < rows.length) index++;
        return this.rowTops[index];
    }

    /** Линия контента → верх накрывающей её строки, в пределах [0, {@link maxRowScrollTop}]. */
    private snapScrollTop(line: number, viewportHeight: number): number {
        const rows = this.ensureProjection();
        if (rows.length === 0) return 0;
        const max = this.maxRowScrollTop(viewportHeight);
        if (line >= max) return max;
        return line <= 0 ? 0 : this.rowTops[this.slotIndexAtLine(line)];
    }

    // ─── Private: projection ───

    private ensureProjection(): ListRow[] {
        if (this.visibleRows !== null) return this.visibleRows;

        const out: ListRow[] = [];
        this.visibleIndexById.clear();
        let hasCollapsible = false;
        const walk = (parentId: string | null): void => {
            const ids = this.childIds.get(parentId);
            if (!ids) return;
            for (const id of ids) {
                /* v8 ignore next -- defensive: childIds and rowById are mutated in lock-step */
                const row = this.rowById.get(id);
                if (!row || row.hidden) continue;
                if (this.rowHasChildren(id)) hasCollapsible = true;
                this.visibleIndexById.set(id, out.length);
                out.push(row);
                if (!this.collapsedIds.has(id)) walk(id);
            }
        };
        walk(null);
        // Высоты — после обхода: ширина строки зависит от гуттера шевронов, а он — от всей проекции.
        this.hasCollapsibleRows = hasCollapsible;
        const tops: number[] = [];
        let lines = 0;
        for (const row of out) {
            this.measureRow(row);
            lines += this.groupLineBefore(row, tops.length);
            tops.push(lines);
            lines += this.slotHeight(row);
        }
        this.visibleRows = out;
        this.rowTops = tops;
        this.contentLines = lines;

        // Курсор возвращается на прежнюю строку по id; если она пропала (скрыта,
        // свёрнута под родителя) — на ближайший оставшийся индекс, не прыгая наверх.
        const pendingIndex =
            this.pendingCursorId !== null ? this.visibleIndexById.get(this.pendingCursorId) : undefined;
        if (pendingIndex !== undefined) {
            this.cursorIndex = pendingIndex;
        } else if (out.length === 0) {
            this.cursorIndex = 0;
        } else {
            this.cursorIndex = Math.min(Math.max(this.pendingCursorIndex, 0), out.length - 1);
        }
        this.anchorIndex = this.cursorIndex;
        this.pendingCursorId = null;
        return out;
    }

    /**
     * Инкрементальное дополнение живой проекции при appendRow: стрим результатов
     * (SearchPerformance.md, случай 6) не платит полную пересборку O(N) на кадр.
     * Быстрые случаи: строка под невидимым/свёрнутым родителем — проекция не
     * меняется вовсе; строка в хвосте проекции (последний топ-левел или новый
     * последний ребёнок раскрытой группы, чьё поддерево замыкает проекцию) —
     * push в конец: индексы существующих строк стабильны, курсор, выделение и
     * якорь Shift-диапазона не трогаются (полная пересборка якорь сбрасывает —
     * инкрементальный append его сохраняет). Остальное (вставка в середину) —
     * фоллбек на полную инвалидацию.
     */
    private appendToProjection(row: ListRow): void {
        const rows = this.visibleRows;
        if (rows === null) {
            // Проекция уже грязная — пересборка и так предстоит.
            this.invalidateProjection();
            return;
        }
        if (row.parentId !== null) {
            if (!this.visibleIndexById.has(row.parentId)) {
                // Родитель сам не виден (скрыт или под свёрнутым предком) — строка
                // невидима, проекция не меняется. Порядок при последующем раскрытии
                // обеспечит пересборка из setCollapsed/setRowHidden.
                return;
            }
            // Видимый родитель теперь точно с детьми — шеврон обязан появиться
            // (существенно для первого ребёнка: пересборки, которая выставила бы
            // hasCollapsibleRows, при инкрементальном пути не будет).
            if (!this.hasCollapsibleRows && this.autoRowCount > 0) {
                // Гуттер шевронов сужает все строки: переносящиеся перемеряются.
                this.invalidateProjection();
                return;
            }
            this.hasCollapsibleRows = true;
            if (this.collapsedIds.has(row.parentId)) return; // строка невидима
            if (!this.isProjectionTail(row.parentId)) {
                // Вставка в середину проекции — редкий для стрима случай.
                this.invalidateProjection();
                return;
            }
        }
        this.measureRow(row);
        const top = this.contentLines + this.groupLineBefore(row, rows.length);
        this.visibleIndexById.set(row.id, rows.length);
        rows.push(row);
        this.rowTops.push(top);
        this.contentLines = top + this.slotHeight(row);
        // Строка попала в разложенное окно (контент короче вьюпорта), но сама ещё
        // не разложена — делегация кликов не должна доверять её ленивой позиции.
        // Append за окном делегацию не трогает: гард по концу окна отсеет индекс.
        if (top < this.lastLayoutScrollTop + this.lastLayoutViewportHeight) {
            this.lastLayoutScrollTop = -1;
        }
    }

    /**
     * Замыкает ли поддерево строки текущую проекцию: последняя видимая строка —
     * она сама или её потомок (walk по цепочке родителей, O(глубины)). Именно
     * тогда новый последний ребёнок строки встаёт в самый хвост проекции.
     */
    private isProjectionTail(id: string): boolean {
        // Вызывается при видимом родителе — проекция материализована и непуста,
        // так что ensureProjection здесь просто отдаёт готовый массив.
        const rows = this.ensureProjection();
        let cursor: ListRow | undefined = rows[rows.length - 1];
        while (cursor) {
            if (cursor.id === id) return true;
            cursor = cursor.parentId !== null ? this.rowById.get(cursor.parentId) : undefined;
        }
        return false;
    }

    /** Высота строки `"auto"` по ширине, которая ей достаётся в последнем layout. */
    private measureRow(row: ListRow): void {
        if (!row.autoHeight || this.measureWidth === 0) return;
        const width = Math.max(1, this.measureWidth - this.rowContentX(row));
        row.height = Math.max(1, row.element.getMinIntrinsicHeight(width));
    }

    private invalidateProjection(): void {
        this.lastLayoutScrollTop = -1;
        if (this.visibleRows !== null) {
            this.pendingCursorId = this.rowIdAt(this.cursorIndex);
            this.pendingCursorIndex = this.cursorIndex;
            this.visibleRows = null;
        }
    }

    private rowIdAt(index: number): string | null {
        if (this.visibleRows !== null && index >= 0 && index < this.visibleRows.length) {
            return this.visibleRows[index].id;
        }
        return null;
    }

    private requireRow(id: string): ListRow {
        const row = this.rowById.get(id);
        if (!row) {
            throw new Error(`ListViewElement: unknown row id "${id}"`);
        }
        return row;
    }

    private rowHasChildren(id: string): boolean {
        const ids = this.childIds.get(id);
        return ids !== undefined && ids.length > 0;
    }

    private rowContentX(row: ListRow): number {
        // Гуттер под шевроны резервируется, только если в списке вообще есть что сворачивать.
        return row.depth * this.indentSize + (this.hasCollapsibleRows ? 2 : 0);
    }

    // ─── Private: selection ───

    private setSelectedIndex(index: number): void {
        const rows = this.ensureProjection();
        if (index < 0) index = 0;
        if (index >= rows.length) index = rows.length - 1;
        if (index < 0) return;

        this.cursorCleared = false;
        this.cursorIndex = index;
        this.anchorIndex = index;
        this.selectedIds.clear();
        this.applyCursor(index);
    }

    /** Двигает курсор и расширяет множественный выбор диапазоном от якоря (Shift+стрелки). */
    private extendSelectionTo(index: number): void {
        const rows = this.ensureProjection();
        if (index < 0) index = 0;
        if (index >= rows.length) index = rows.length - 1;
        if (index < 0) return;

        this.cursorCleared = false;
        this.cursorIndex = index;
        this.selectRange(this.anchorIndex, index);
        this.applyCursor(index);
    }

    private selectRange(anchor: number, cursor: number): void {
        const rows = this.ensureProjection();
        const lo = Math.min(anchor, cursor);
        const hi = Math.max(anchor, cursor);
        this.selectedIds.clear();
        for (let i = lo; i <= hi; i++) {
            this.selectedIds.add(rows[i].id);
        }
    }

    /** Переключает выбор одной строки (Ctrl/Cmd+клик), не сбрасывая остальное. */
    private toggleSelectionAt(index: number): void {
        const rows = this.ensureProjection();
        /* v8 ignore start -- defensive: the mouse handler bounds-checks the row before calling */
        if (index < 0 || index >= rows.length) return;
        /* v8 ignore stop */
        // Первый Ctrl+клик: включаем в набор текущий курсор, чтобы он не потерялся.
        if (this.selectedIds.size === 0 && this.cursorIndex < rows.length) {
            this.selectedIds.add(rows[this.cursorIndex].id);
        }
        const id = rows[index].id;
        if (this.selectedIds.has(id)) {
            this.selectedIds.delete(id);
        } else {
            this.selectedIds.add(id);
        }
        this.cursorCleared = false;
        this.cursorIndex = index;
        this.anchorIndex = index;
        this.applyCursor(index);
    }

    private applyCursor(index: number): void {
        this.ensureVisible(index);
        const rows = this.ensureProjection();
        this.onSelect?.(rows[index].element);
        this.markDirty();
    }

    /** Проматывает к строке целиком; строка выше вьюпорта прижимается верхом. */
    private ensureVisible(index: number): void {
        const rows = this.ensureProjection();
        const viewportHeight = this.layoutSize.height;
        const top = this.rowTops[index];
        const bottom = top + rows[index].height;
        if (top < this.scrollTop) {
            this.scrollTo(this.scrollLeft, top);
        } else if (bottom > this.scrollTop + viewportHeight) {
            // Наименьший верх строки, при котором строка влезает целиком (не выше её самой).
            const lowest = bottom - viewportHeight;
            let first = this.slotIndexAtLine(lowest);
            if (this.rowTops[first] < lowest) first++;
            this.scrollTo(this.scrollLeft, Math.min(top, this.rowTops[first]));
        }
    }

    // ─── Private: input handlers ───

    private handleKeypress(event: TUIKeyboardEvent): void {
        // Из снятого курсора стрелки не шагают от прежнего места, а встают на
        // край списка — как у списков эталона без фокусной строки.
        if (this.cursorCleared && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            if (event.key === "ArrowDown") this.focusFirst();
            else this.focusLast();
            return;
        }
        switch (event.key) {
            case "ArrowUp":
                if (event.shiftKey) {
                    this.extendSelectionTo(this.cursorIndex - 1);
                } else {
                    this.setSelectedIndex(this.cursorIndex - 1);
                }
                break;
            case "ArrowDown":
                if (event.shiftKey) {
                    this.extendSelectionTo(this.cursorIndex + 1);
                } else {
                    this.setSelectedIndex(this.cursorIndex + 1);
                }
                break;
            case "ArrowRight":
                this.handleExpandOrMoveToChild();
                break;
            case "ArrowLeft":
                this.handleCollapseOrMoveToParent();
                break;
            case "Enter":
                this.activateCursorRow();
                break;
            case " ":
                this.toggleCursorRow();
                break;
            // Page/Home/End дублируются здесь при живых глобальных командах list.*:
            // в workbench команда съедает keydown, а диспатчер гасит парный keypress,
            // так что сюда клавиша не доходит; standalone-использование контейнера
            // вне workbench не должно терять навигацию.
            case "PageDown":
                this.focusPageDown();
                break;
            case "PageUp":
                this.focusPageUp();
                break;
            case "Home":
                this.focusFirst();
                break;
            case "End":
                this.focusLast();
                break;
            default:
                this.handleTypeahead(event);
                return;
        }
    }

    // ─── Private: type-ahead поиск ───

    /**
     * Быстрый поиск по набору: печатаешь символы — курсор перепрыгивает к первой строке,
     * чей label начинается с набранной последовательности. Повтор одного и того же
     * символа циклически перебирает совпадения; набор из разных символов уточняет
     * префикс, начиная с текущей строки. Буфер копится, пока не выйдет тайм-аут.
     */
    private handleTypeahead(event: TUIKeyboardEvent): void {
        if (!this.typeaheadEnabled) return;
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const ch = event.key;
        // Только одиночные печатные символы: имена клавиш ("Enter", "F1"), управляющие
        // символы и пробел (уже занят сворачиванием) в поиск не идут.
        if (ch.length !== 1 || ch === " " || ch.charCodeAt(0) < 0x20) return;

        this.typeaheadBuffer += ch;
        this.restartTypeaheadTimer();
        this.jumpToTypeaheadMatch();
    }

    private restartTypeaheadTimer(): void {
        if (this.typeaheadTimer !== null) {
            clearTimeout(this.typeaheadTimer);
        }
        this.typeaheadTimer = setTimeout(() => {
            this.typeaheadTimer = null;
            this.typeaheadBuffer = "";
        }, TYPEAHEAD_TIMEOUT_MS);
        // Незавершённый таймер поиска не должен удерживать процесс от выхода.
        this.typeaheadTimer.unref();
    }

    private jumpToTypeaheadMatch(): void {
        const rows = this.ensureProjection();
        const count = rows.length;
        if (count === 0) return;

        const buffer = this.typeaheadBuffer.toLowerCase();
        // Повтор одного символа ("aa", "aaa") трактуем как перебор совпадений по одной
        // букве, а не как буквальный префикс — так работает быстрый поиск в проводниках.
        const allSameChar = Array.from(buffer).every((c) => c === buffer[0]);
        const prefix = allSameChar ? buffer[0] : buffer;
        const cycling = buffer.length >= 2 && allSameChar;
        const start = cycling ? this.cursorIndex + 1 : this.cursorIndex;

        for (let i = 0; i < count; i++) {
            const idx = (start + i) % count;
            const label = rows[idx].label;
            if (label?.toLowerCase().startsWith(prefix) === true) {
                this.setSelectedIndex(idx);
                return;
            }
        }
    }

    private handleExpandOrMoveToChild(): void {
        const rows = this.ensureProjection();
        const row = this.cursorCleared ? undefined : rows.at(this.cursorIndex);
        if (!row || !this.rowHasChildren(row.id)) return;

        if (this.collapsedIds.has(row.id)) {
            this.setCollapsed(row.id, false);
        } else if (this.cursorIndex + 1 < rows.length && rows[this.cursorIndex + 1].depth > row.depth) {
            // Уже раскрыта — перейти на первого ребёнка.
            this.setSelectedIndex(this.cursorIndex + 1);
        }
    }

    private handleCollapseOrMoveToParent(): void {
        const rows = this.ensureProjection();
        const row = this.cursorCleared ? undefined : rows.at(this.cursorIndex);
        if (!row) return;

        if (this.rowHasChildren(row.id) && !this.collapsedIds.has(row.id)) {
            this.setCollapsed(row.id, true);
        } else if (row.parentId !== null) {
            const parentIndex = this.visibleIndexById.get(row.parentId);
            /* v8 ignore start -- defensive: a visible child's parent is always visible too */
            if (parentIndex !== undefined) {
                this.setSelectedIndex(parentIndex);
            }
            /* v8 ignore stop */
        }
    }

    private activateCursorRow(): void {
        const rows = this.ensureProjection();
        const row = this.cursorCleared ? undefined : rows.at(this.cursorIndex);
        if (!row) return;
        this.onActivate?.(row.element);
    }

    private toggleCursorRow(): void {
        const rows = this.ensureProjection();
        const row = this.cursorCleared ? undefined : rows.at(this.cursorIndex);
        if (!row || !this.rowHasChildren(row.id)) return;
        this.toggleCollapsed(row.id);
    }

    /**
     * Ре-диспатчит click/dblclick в поддерево видимой строки; true = ребёнок
     * потребил событие (какой-то listener вызвал `preventDefault()`).
     *
     * Хит-тест идёт от элемента строки, так что результат по построению лежит в её
     * поддереве. Доверять позициям детей можно только строкам, разложенным последним
     * performLayout на своих местах: скролл или пересборка проекции между кадрами
     * инвалидируют окно, и делегация отключается до следующего кадра — иначе
     * незалейаученная строка с ленивыми (0,0)/80×24 поймала бы чужой клик.
     */
    private delegateToRowChild(index: number, row: ListRow, event: TUIMouseEvent): boolean {
        if (this.scrollTop !== this.lastLayoutScrollTop) return false;
        if (index < this.lastLayoutStartIndex || index >= this.lastLayoutEndIndex) return false;
        const hit = row.element.elementFromPoint(new Point(event.screenX, event.screenY));
        if (hit === null || hit === row.element) return false;
        const synthetic = new TUIMouseEvent(event.type as TUIMouseEventType, {
            button: event.button,
            screenX: event.screenX,
            screenY: event.screenY,
            localX: event.screenX - hit.globalPosition.x,
            localY: event.screenY - hit.globalPosition.y,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
        });
        return !hit.dispatchEvent(synthetic);
    }

    private handleClick(event: TUIMouseEvent): void {
        const rows = this.ensureProjection();
        const index = this.rowIndexAtLocalY(event.localY);
        if (index === null) return;
        const row = rows[index];

        if (event.button !== "left") return; // правый клик несёт событие contextmenu

        if (event.ctrlKey) {
            this.toggleSelectionAt(index);
            return;
        }

        if (event.shiftKey) {
            this.cursorIndex = index;
            this.selectRange(this.anchorIndex, index);
            this.applyCursor(index);
            return;
        }

        if (this.delegateToRowChild(index, row, event)) return;

        this.setSelectedIndex(index);

        // Клик по колонке шеврона (первая строка экрана строки) сворачивает/раскрывает.
        const onFirstLine = this.scrollTop + event.localY === this.rowTops[index];
        if (onFirstLine && this.hasCollapsibleRows && this.rowHasChildren(row.id)) {
            const chevronX = row.depth * this.indentSize;
            if (event.localX >= chevronX && event.localX <= chevronX + 1) {
                this.toggleCollapsed(row.id);
            }
        }

        // Второй клик двойного тоже открывает — повтор того же открытия безвреден (как у дерева).
        if (!this.rowHasChildren(row.id) && this.opensOnSingleClick()) {
            this.onActivate?.(row.element);
        }
    }

    private opensOnSingleClick(): boolean {
        const single = this.openOnSingleClick;
        return typeof single === "function" ? single() : single;
    }

    private handleDblClick(event: TUIMouseEvent): void {
        const rows = this.ensureProjection();
        const index = this.rowIndexAtLocalY(event.localY);
        if (index === null) return;

        const row = rows[index];
        if (this.delegateToRowChild(index, row, event)) return;
        if (this.rowHasChildren(row.id)) {
            this.toggleCollapsed(row.id);
        } else {
            this.onActivate?.(row.element);
        }
    }

    private handleMouseMove(event: TUIMouseEvent): void {
        this.setHoveredLine(event.localY);
    }

    private handleMouseLeave(): void {
        this.setHoveredLine(null);
    }

    private setHoveredLine(line: number | null): void {
        const previous = this.hoveredRowIndex();
        this.hoveredLine = line;
        if (this.hoveredRowIndex() !== previous) this.markDirty();
    }

    private hoveredRowIndex(): number | null {
        return this.hoveredLine === null ? null : this.rowIndexAtLocalY(this.hoveredLine);
    }

    /** Три линии, но не меньше одной строки: прокрутка привязана к верху строки. */
    private handleWheel(event: TUIMouseEvent): void {
        if (event.wheelDirection === "up") {
            this.scrollBy(0, -3);
        } else if (event.wheelDirection === "down") {
            const rows = this.ensureProjection();
            if (rows.length === 0) return;
            let index = this.slotIndexAtLine(this.scrollTop + 3);
            if (this.rowTops[index] <= this.scrollTop && index + 1 < rows.length) index++;
            this.scrollTo(this.scrollLeft, this.rowTops[index]);
        }
    }
}
