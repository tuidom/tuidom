import { DisplayLine } from "@tuidom/core/common/displayLine";
import { BoxConstraints, Size } from "@tuidom/core/common/geometryPromitives";
import { StyleFlags } from "@tuidom/core/common/styleFlags";
import { truncateEnd } from "@tuidom/core/common/textTruncation";
import { BORDER_THICKNESS } from "@tuidom/core/dom/borderStyle";
import type { TUIMouseEvent } from "@tuidom/core/dom/events/tuiMouseEvent";
import { RenderContext, TUIElement } from "@tuidom/core/dom/tuiElement";

import { kindGlyphToken } from "./completionItemKindIcon.ts";

// ─── Styles ──────────────────────────────────────────────────────────────────

// ─── Layout ───────────────────────────────────────────────────────────────────
// [│(0)][pad(1)][icon(2)][gap(3,4)][label…][…][pad(w-2)][│(w-1)]
const LABEL_X = 5;
const RIGHT_PAD = 1;
const MIN_WIDTH = 16;
/** Сколько пунктов участвует в измерении ширины (ответы LSP — тысячи пунктов). */
const WIDTH_SAMPLE_LIMIT = 200;
/** Квадратик пункта-цвета — тот же глиф, что у цветового декоратора в редакторе Diode. */
const COLOR_SWATCH = "\u25A0";

/**
 * Элемент списка автодополнения (payload `data` непрозрачен для TUIDom — там
 * хранится core-item). `kind` — числовой `CompletionItemKind` для иконки.
 */
export interface CompletionListItem {
    readonly label: string;
    readonly detail?: string;
    /** Сигнатура сразу за лейблом (`(a: string): void`), приглушённая. */
    readonly labelDetail?: string;
    readonly kind?: number;
    /**
     * Упакованный цвет (`packRgba`) пункта-цвета: вместо иконки вида рисуется квадратик
     * этого цвета, как `colorspan` в suggest widget VS Code. Цвет из текста пункта
     * извлекает хост.
     */
    readonly color?: number;
    /**
     * Текст, по которому пункт фильтруется, если он отличается от лейбла.
     * Не косметика: tsserver отдаёт после точки dot-accessor-пункты
     * (`label: "getTime"`, `filterText: ".getTime"`), и фильтрация по лейблу
     * не нашла бы ни одного при префиксе `.`.
     */
    readonly filterText?: string;
    /**
     * Ключ сортировки источника (у LSP — `sortText`), сравнивается без учёта регистра
     * и только если он есть у обоих пунктов (`defaultComparator` в VS Code `suggest.ts`).
     */
    readonly sortText?: string;
    /**
     * Группа сортировки, сравнивается раньше счёта совпадения: меньшая — выше
     * (по умолчанию 0). Так хост ставит сниппеты над или под остальными пунктами,
     * как `editor.snippetSuggestions: top|bottom` в VS Code.
     */
    readonly sortGroup?: number;
    /** Устаревший пункт (`CompletionItemTag.Deprecated`): лейбл зачёркнут, как в suggest widget VS Code. */
    readonly deprecated?: boolean;
    /**
     * Пункт просит выбор при открытии и после каждой пере-фильтрации — как `preselect`
     * в VS Code (`suggestMemory.ts` `Memory.select`): берётся первый такой пункт среди
     * пунктов со счётом первого, ниже них выбор не тянется.
     */
    readonly preselect?: boolean;
    readonly data?: unknown;
}

/** Диапазон `[start, end)` подсветки — индексы строки `label` (code units), не ячейки. */
export interface CompletionHighlight {
    readonly start: number;
    readonly end: number;
}

/**
 * Совпадение пункта со счётом и подсветкой совпавших символов лейбла — как
 * `createMatches(score)` в suggest widget VS Code.
 */
export interface CompletionMatch {
    readonly score: number;
    readonly highlights: readonly CompletionHighlight[];
}

/**
 * Матчер списка: по набранному слову и числу кандидатов текущего прохода
 * возвращает функцию счёта пункта — `number` (больше — выше), {@link CompletionMatch}
 * (счёт плюс подсветка лейбла) или `null` («отсеять»).
 * Хост ставит свой (Diode — `fuzzyScore` VS Code); функция счёта читает только
 * `label`/`filterText`: остальные поля пункта могут быть ленивыми геттерами хоста.
 */
export type CompletionMatcher = (
    word: string,
    candidateCount: number,
) => (item: CompletionListItem) => number | CompletionMatch | null;

const NO_HIGHLIGHTS: readonly CompletionHighlight[] = [];
const ELLIPSIS = "…";

/**
 * Матчер по умолчанию: подстрока без учёта регистра в `filterText ?? label`,
 * совпадение с начала выше совпадения внутри.
 */
export const substringMatcher: CompletionMatcher = (word) => {
    const needle = word.toLowerCase();
    return (item) => {
        const text = matchText(item).toLowerCase();
        if (text.startsWith(needle)) return 1;
        return text.includes(needle) ? 0 : null;
    };
};

interface ScoredItem {
    readonly item: CompletionListItem;
    readonly score: number;
    readonly highlights: readonly CompletionHighlight[];
    readonly index: number;
}

/**
 * Компактный дропдаун автодополнения в стиле NvChad: рамка (углы `╭╮╰╯` —
 * единый стиль с остальными оверлеями), выбранный ряд подсвечивается фоном (без
 * указателей), 1-ячейка паддинга от рамки, колонка codicon-иконки типа.
 * Собственной строки ввода нет — фильтр внутренний (набор символов сужает
 * список, не трогая буфер редактора).
 *
 * Как в VS Code suggest widget попап **не забирает фокус** (`focusable = false`):
 * навигацией/принятием/скрытием управляет {@link import("../../../src/vs/workbench/contrib/suggest/browser/completionService.ts").CompletionService} через
 * публичные методы (клавиши приходят командами по `suggestWidgetVisible`), а
 * фильтрация идёт от префикса под кареткой редактора. Мышью: наведение
 * подсвечивает ряд, клик принимает пункт.
 */
export class CompletionListElement extends TUIElement {
    public maxVisibleItems = 10;
    public preferredWidth = 40;

    /**
     * Отбор и счёт пунктов при непустом слове фильтра; ставится до `setItems`.
     * Пустое слово матчер не зовёт: проходят все пункты с равным счётом.
     */
    public matcher: CompletionMatcher = substringMatcher;

    public onAccept: ((item: CompletionListItem) => void) | null = null;
    /**
     * Сменился выбранный пункт (клавиатурой, мышью или пере-фильтрацией).
     * По нему владелец догружает описание для панели — у LSP-источников оно
     * приходит отдельным запросом на конкретный пункт.
     */
    public onSelectionChanged: ((item: CompletionListItem | null) => void) | null = null;

    private allItems: readonly CompletionListItem[] = [];
    private filteredItems: readonly CompletionListItem[] = [];
    /** Подсветка лейблов, параллельно {@link filteredItems}. */
    private filteredHighlights: readonly (readonly CompletionHighlight[])[] = [];
    private filterValue = "";
    /**
     * Совпадения прошлого прохода и его слово — источник инкрементального прохода
     * (`Refilter.Incr` в VS Code `completionModel.ts`); `null` — после `setItems`.
     */
    private lastPass: { readonly word: string; readonly matched: readonly CompletionListItem[] } | null = null;
    private selectedIndexValue = 0;
    private scrollOffset = 0;
    /** Кэш {@link contentWidth}; сбрасывается сменой отфильтрованного списка. */
    private contentWidthCache: number | null = null;

    public constructor() {
        super();
        // Не фокусируемся: редактор сохраняет фокус и каретку (см. класс-док).
        this.focusable = false;
        this.addEventListener("mousemove", (event) => {
            this.handleMouseMove(event);
        });
        this.addEventListener("click", (event) => {
            this.handleClick(event);
        });
    }

    // ─── Public API ──────────────────────────────────────────────────────────

    /** Задаёт полный набор элементов; переприменяет текущий фильтр (fresh). */
    public setItems(items: readonly CompletionListItem[]): void {
        this.allItems = items;
        this.lastPass = null;
        this.applyFilter(false);
    }

    /** Задаёт фильтр «начисто» (пустой результат сворачивает список). */
    public setFilter(value: string): void {
        this.filterValue = value;
        this.applyFilter(false);
    }

    /**
     * Инкрементальное сужение по мере набора: если новый префикс не совпал ни с
     * чем — **оставляем последний непустой список** (как в VS Code), а не
     * сворачиваем попап.
     */
    public refineFilter(value: string): void {
        this.filterValue = value;
        this.applyFilter(true);
    }

    /** Видимые (отфильтрованные) элементы. */
    public get items(): readonly CompletionListItem[] {
        return this.filteredItems;
    }

    public get selectedIndex(): number {
        return this.selectedIndexValue;
    }

    public getSelectedItem(): CompletionListItem | null {
        return this.filteredItems[this.selectedIndexValue] ?? null;
    }

    // ─── Filtering ───────────────────────────────────────────────────────────

    private applyFilter(keepLastNonEmpty: boolean): void {
        const word = this.filterValue;
        // Слово выросло — совпасть могут только прошлые совпадения, остальных не смотрим.
        const source =
            this.lastPass !== null && word.length > this.lastPass.word.length && word.startsWith(this.lastPass.word)
                ? this.lastPass.matched
                : this.allItems;
        const scored: ScoredItem[] = [];
        if (word === "") {
            source.forEach((item, index) => scored.push({ item, score: 0, highlights: NO_HIGHLIGHTS, index }));
        } else {
            const score = this.matcher(word, source.length);
            source.forEach((item, index) => {
                const value = score(item);
                if (value === null) return;
                if (typeof value === "number") scored.push({ item, score: value, highlights: NO_HIGHLIGHTS, index });
                else scored.push({ item, score: value.score, highlights: value.highlights, index });
            });
        }
        this.lastPass = { word, matched: scored.map((entry) => entry.item) };
        // «Последний непустой»: при доборе не сворачиваем список до нуля.
        if (keepLastNonEmpty && scored.length === 0 && this.filteredItems.length > 0) return;

        // Порядок VS Code (`CompletionModel` поверх `defaultComparator`): группа хоста
        // (`sortGroup`), счёт по убыванию, `sortText` без учёта регистра, label, kind,
        // исходный порядок.
        scored.sort(compareScored);
        this.filteredItems = scored.map((entry) => entry.item);
        this.filteredHighlights = scored.map((entry) => entry.highlights);
        this.contentWidthCache = null;
        this.selectedIndexValue = preselectIndex(scored);
        this.scrollOffset = 0;
        this.ensureVisible(this.selectedIndexValue);
        this.markDirty();
        this.fireSelectionChanged();
    }

    // ─── Sizing ──────────────────────────────────────────────────────────────

    private get visibleItemCount(): number {
        return Math.min(this.filteredItems.length, this.maxVisibleItems);
    }

    /**
     * Ширина содержимого. Считается один раз на смену списка и кэшируется:
     * layout зовут на каждый кадр, а список от language server'а — это сотни
     * и тысячи пунктов. По той же причине меряем только первые
     * {@link WIDTH_SAMPLE_LIMIT} — попап всё равно упирается в `preferredWidth`.
     */
    private get contentWidth(): number {
        if (this.contentWidthCache !== null) return this.contentWidthCache;
        let max = 0;
        const sample = Math.min(this.filteredItems.length, WIDTH_SAMPLE_LIMIT);
        for (let i = 0; i < sample; i++) {
            const item = this.filteredItems[i];
            const labelW = new DisplayLine(item.label).displayWidth;
            const labelDetailW =
                item.labelDetail !== undefined && item.labelDetail !== ""
                    ? 1 + new DisplayLine(item.labelDetail).displayWidth
                    : 0;
            const detailW =
                item.detail !== undefined && item.detail !== "" ? 2 + new DisplayLine(item.detail).displayWidth : 0;
            max = Math.max(max, labelW + labelDetailW + detailW);
        }
        this.contentWidthCache = max;
        return max;
    }

    private get boxWidth(): number {
        // Левая рамка сидит внутри LABEL_X (см. схему колонок выше).
        const natural = LABEL_X + this.contentWidth + RIGHT_PAD + BORDER_THICKNESS;
        return Math.max(MIN_WIDTH, Math.min(this.preferredWidth, natural));
    }

    private get boxHeight(): number {
        return this.visibleItemCount + BORDER_THICKNESS * 2; // рамка сверху/снизу
    }

    public override getMinIntrinsicWidth(_height: number): number {
        return this.boxWidth;
    }

    public override getMaxIntrinsicWidth(_height: number): number {
        return this.boxWidth;
    }

    public override getMinIntrinsicHeight(_width: number): number {
        return this.boxHeight;
    }

    public override getMaxIntrinsicHeight(_width: number): number {
        return this.boxHeight;
    }

    protected override performLayout(constraints: BoxConstraints): Size {
        const size = constraints.constrain(new Size(this.boxWidth, this.boxHeight));
        super.performLayout(BoxConstraints.tight(size));
        return size;
    }

    // ─── Render ──────────────────────────────────────────────────────────────

    public override render(context: RenderContext): void {
        const w = this.layoutSize.width;
        const h = this.boxHeight;

        // Фон + рамка (единый стиль углов с остальными оверлеями). Рамку рисуем
        // только здесь; ряды заливают лишь внутреннюю область, чтобы фон
        // выделения не залезал на боковые рамки.
        context.drawBox(0, 0, w, h, {
            fg: this.styleVar("editorSuggestWidget.border"),
            bg: this.styleVar("editorSuggestWidget.background"),
            fill: true,
        });

        // Ряды
        for (let i = 0; i < this.visibleItemCount; i++) {
            this.renderRow(context, w, BORDER_THICKNESS + i, this.scrollOffset + i);
        }
    }

    private renderRow(context: RenderContext, w: number, rowY: number, itemIndex: number): void {
        const item = this.filteredItems[itemIndex];
        const isSelected = itemIndex === this.selectedIndexValue;
        const rowBg = isSelected
            ? this.styleVar("editorSuggestWidget.selectedBackground")
            : this.styleVar("editorSuggestWidget.background");
        const rowFg = isSelected
            ? this.styleVar("editorSuggestWidget.selectedForeground")
            : this.styleVar("editorSuggestWidget.foreground");

        // Фон ряда только во внутренней области [1, w-1) — боковые рамки (их
        // нарисовал drawBox) не трогаем, иначе фон выделения залезает на рамку.
        for (let x = 1; x < w - 1; x++) context.setCell(x, rowY, { char: " ", fg: rowFg, bg: rowBg });

        // Иконка типа; у пункта-цвета — квадратик его цвета, и на выбранном ряду тоже.
        if (item.color !== undefined) {
            context.drawText(2, rowY, COLOR_SWATCH, { fg: item.color, bg: rowBg });
        } else {
            context.drawText(2, rowY, this.glyph(kindGlyphToken(item.kind)), {
                fg: isSelected ? rowFg : this.styleVar("editorSuggestWidget.iconForeground"),
                bg: rowBg,
            });
        }

        // Правый блок: detail (dim, right-aligned)
        const contentRight = w - 1 - RIGHT_PAD; // exclusive
        let rightWidth = 0;
        if (item.detail !== undefined && item.detail !== "") {
            const detailText = "  " + item.detail;
            const detailW = new DisplayLine(detailText).displayWidth;
            if (LABEL_X + 1 + detailW <= contentRight) {
                context.drawText(contentRight - detailW, rowY, detailText, {
                    fg: isSelected ? rowFg : this.styleVar("editorSuggestWidget.detailForeground"),
                    bg: rowBg,
                });
                rightWidth = detailW;
            }
        }

        // Label (приоритет, усечение по остатку)
        const labelAvail = Math.max(0, contentRight - rightWidth - LABEL_X);
        const labelNatural = new DisplayLine(item.label).displayWidth;
        const labelText = labelNatural <= labelAvail ? item.label : truncateEnd(item.label, labelAvail, ELLIPSIS);
        // У усечённого лейбла префикс сохраняет индексы исходной строки, `…` за ним не подсвечиваем.
        const keptLength = labelText === item.label ? labelText.length : labelText.length - ELLIPSIS.length;
        // У устаревшего пункта подсветки нет — как `matches = []` в VS Code `renderElement`.
        const highlights = item.deprecated === true ? NO_HIGHLIGHTS : this.filteredHighlights[itemIndex];
        const highlightStyle = {
            fg: this.styleVar(
                isSelected ? "editorSuggestWidget.focusHighlightForeground" : "editorSuggestWidget.highlightForeground",
            ),
            style: StyleFlags.Bold,
        };
        context.drawText(
            LABEL_X,
            rowY,
            labelText,
            { fg: rowFg, bg: rowBg, style: item.deprecated === true ? StyleFlags.Strikethrough : StyleFlags.None },
            {
                // Не шире текста: добивка пробелами за лейблом понесла бы зачёркивание.
                maxWidth: Math.min(labelNatural, labelAvail),
                getStyle: (offset) =>
                    offset < keptLength && isHighlighted(highlights, offset) ? highlightStyle : undefined,
            },
        );

        // Сигнатура вплотную за лейблом (labelDetails.detail у LSP) — приглушённо
        // и только если влезает целиком: обрезанная сигнатура вводит в заблуждение.
        if (item.labelDetail !== undefined && item.labelDetail !== "" && labelNatural <= labelAvail) {
            const detailX = LABEL_X + labelNatural + 1;
            const available = contentRight - rightWidth - detailX;
            if (available > 0) {
                context.drawText(
                    detailX,
                    rowY,
                    item.labelDetail,
                    {
                        fg: isSelected ? rowFg : this.styleVar("editorSuggestWidget.detailForeground"),
                        bg: rowBg,
                    },
                    { maxWidth: available },
                );
            }
        }
    }

    // ─── Navigation (driven by CompletionService via commands) ─────────────

    public selectNext(): void {
        this.moveSelection(1);
    }

    public selectPrevious(): void {
        this.moveSelection(-1);
    }

    public selectNextPage(): void {
        this.moveSelection(Math.max(1, this.visibleItemCount));
    }

    public selectPreviousPage(): void {
        this.moveSelection(-Math.max(1, this.visibleItemCount));
    }

    // ─── Mouse ────────────────────────────────────────────────────────────────

    /**
     * Индекс пункта под локальной Y, или `null`, если это рамка/за пределами
     * видимых строк. `visibleItemCount` + `scrollOffset` гарантируют, что
     * возвращённый индекс всегда в пределах `filteredItems`.
     */
    private rowAt(localY: number): number | null {
        const row = localY - BORDER_THICKNESS; // строка 0 — верхняя рамка
        if (row < 0 || row >= this.visibleItemCount) return null;
        return this.scrollOffset + row;
    }

    private handleMouseMove(event: TUIMouseEvent): void {
        const index = this.rowAt(event.localY);
        if (index === null || index === this.selectedIndexValue) return;
        this.selectedIndexValue = index;
        this.markDirty();
        this.fireSelectionChanged();
    }

    private handleClick(event: TUIMouseEvent): void {
        const index = this.rowAt(event.localY);
        if (index === null) return;
        this.selectedIndexValue = index;
        this.markDirty();
        this.onAccept?.(this.filteredItems[index]);
    }

    private moveSelection(delta: number): void {
        if (this.filteredItems.length === 0) return;
        const next = Math.max(0, Math.min(this.filteredItems.length - 1, this.selectedIndexValue + delta));
        if (next === this.selectedIndexValue) return;
        this.selectedIndexValue = next;
        this.ensureVisible(next);
        this.markDirty();
        this.fireSelectionChanged();
    }

    private fireSelectionChanged(): void {
        this.onSelectionChanged?.(this.getSelectedItem());
    }

    private ensureVisible(index: number): void {
        if (index < this.scrollOffset) {
            this.scrollOffset = index;
        } else if (index >= this.scrollOffset + this.visibleItemCount) {
            this.scrollOffset = index - this.visibleItemCount + 1;
        }
    }
}

/**
 * Текст, по которому фильтруем: `filterText` источника, иначе label (правый
 * `detail` в фильтрации не участвует).
 */
function matchText(item: CompletionListItem): string {
    return item.filterText ?? item.label;
}

function isHighlighted(highlights: readonly CompletionHighlight[], offset: number): boolean {
    return highlights.some((range) => offset >= range.start && offset < range.end);
}

/**
 * Индекс первого `preselect`-пункта среди пунктов со счётом первого (список уже
 * отсортирован), иначе 0.
 */
function preselectIndex(items: readonly ScoredItem[]): number {
    for (let i = 0; i < items.length; i++) {
        if (items[i].score !== items[0].score) break;
        if (items[i].item.preselect === true) return i;
    }
    return 0;
}

function compareScored(a: ScoredItem, b: ScoredItem): number {
    const group = (a.item.sortGroup ?? 0) - (b.item.sortGroup ?? 0);
    if (group !== 0) return group;
    if (a.score !== b.score) return b.score - a.score;
    const order = compareItems(a.item, b.item);
    return order !== 0 ? order : a.index - b.index;
}

/** `defaultComparator` VS Code (`suggest.ts`): `sortText` без регистра, если он у обоих, затем label, kind. */
function compareItems(a: CompletionListItem, b: CompletionListItem): number {
    if (a.sortText !== undefined && b.sortText !== undefined) {
        const order = compareStrings(a.sortText.toLowerCase(), b.sortText.toLowerCase());
        if (order !== 0) return order;
    }
    const order = compareStrings(a.label, b.label);
    return order !== 0 ? order : (a.kind ?? 0) - (b.kind ?? 0);
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}
