import { BoxConstraints, Offset, Point, Rect, Size } from "@tuidom/core/common/geometryPromitives";
import { StyleFlags } from "@tuidom/core/common/styleFlags";
import { ROOT_STYLE_CONTEXT } from "@tuidom/core/dom/styles/tuiStyle";
import { RenderContext } from "@tuidom/core/dom/tuiElement";
import { TerminalScreen } from "@tuidom/core/rendering/terminalScreen";
import { describe, expect, it } from "vitest";

import type { CompletionHighlight, CompletionListItem, CompletionMatcher } from "./completionListElement.ts";
import { CompletionListElement } from "./completionListElement.ts";

const HIGHLIGHT = 0x112233;
const FOCUS_HIGHLIGHT = 0x445566;
const FOREGROUND = 0x778899;
const SELECTED_FOREGROUND = 0xaabbcc;
const SELECTED_BACKGROUND = 0x010203;

// [│(0)][pad(1)][icon(2)][gap(3,4)][label…]
const LABEL_X = 5;

/** Highlights per label, score 1 for every listed item; other items are dropped. */
function fixedMatcher(
    highlights: Readonly<Partial<Record<string, readonly CompletionHighlight[]>>>,
): CompletionMatcher {
    return () => (item) => {
        const ranges = highlights[item.label];
        return ranges === undefined ? null : { score: 1, highlights: ranges };
    };
}

function render(
    items: CompletionListItem[],
    options: { matcher?: CompletionMatcher; word?: string; width?: number; select?: number } = {},
): TerminalScreen {
    const w = new CompletionListElement();
    if (options.matcher !== undefined) w.matcher = options.matcher;
    if (options.width !== undefined) w.preferredWidth = options.width;
    w.setStyleVars({
        "editorSuggestWidget.highlightForeground": HIGHLIGHT,
        "editorSuggestWidget.focusHighlightForeground": FOCUS_HIGHLIGHT,
        "editorSuggestWidget.foreground": FOREGROUND,
        "editorSuggestWidget.selectedForeground": SELECTED_FOREGROUND,
        "editorSuggestWidget.selectedBackground": SELECTED_BACKGROUND,
    });
    w.setItems(items);
    w.setFilter(options.word ?? "x");
    for (let i = 0; i < (options.select ?? 0); i++) w.selectNext();
    const size = new Size(w.getMaxIntrinsicWidth(0), w.getMaxIntrinsicHeight(0));
    w.localPosition = new Offset(0, 0);
    w.layout(BoxConstraints.tight(size));
    w.performStyleResolution(ROOT_STYLE_CONTEXT);
    const screen = new TerminalScreen(size);
    w.render(new RenderContext(screen, new Offset(0, 0), new Rect(new Point(0, 0), size)));
    return screen;
}

/** Per label cell: `H` highlighted (bold), `.` plain — with the highlight colour checked against `fg`. */
function marks(screen: TerminalScreen, y: number, cells: number, fg: number): string {
    let out = "";
    for (let x = LABEL_X; x < LABEL_X + cells; x++) {
        const cell = screen.getCell(new Point(x, y));
        const bold = (cell.style & StyleFlags.Bold) !== 0;
        out += bold && cell.fg === fg ? "H" : bold ? "?" : ".";
    }
    return out;
}

function text(screen: TerminalScreen, y: number, cells: number): string {
    let out = "";
    for (let x = LABEL_X; x < LABEL_X + cells; x++) out += screen.getCell(new Point(x, y)).char;
    return out;
}

const GEBI: readonly CompletionHighlight[] = [
    { start: 0, end: 2 },
    { start: 10, end: 11 },
    { start: 12, end: 13 },
];

describe("CompletionListElement — match highlights", () => {
    it("draws the matched label characters bold in the highlight colour on a plain row", () => {
        const matcher = fixedMatcher({ aaa: [], getElementById: GEBI });
        const screen = render([{ label: "aaa", sortText: "0" }, { label: "getElementById" }], { matcher, select: 0 });
        expect(marks(screen, 2, 14, HIGHLIGHT)).toBe("HH........H.H.");
        // The rest of the label keeps the row foreground.
        expect(screen.getCell(new Point(LABEL_X + 2, 2)).fg).toBe(FOREGROUND);
    });

    it("uses the focus highlight colour on the selected row and keeps the selection background", () => {
        const screen = render([{ label: "getElementById" }], { matcher: fixedMatcher({ getElementById: GEBI }) });
        expect(marks(screen, 1, 14, FOCUS_HIGHLIGHT)).toBe("HH........H.H.");
        expect(screen.getCell(new Point(LABEL_X, 1)).bg).toBe(SELECTED_BACKGROUND);
        expect(screen.getCell(new Point(LABEL_X + 2, 1)).fg).toBe(SELECTED_FOREGROUND);
    });

    it("maps string indices onto cells for wide characters", () => {
        // 日本 take two cells each; the highlight is on 本 (index 1) and x (index 2).
        const screen = render([{ label: "日本x" }], {
            matcher: fixedMatcher({ 日本x: [{ start: 1, end: 3 }] }),
        });
        expect(marks(screen, 1, 5, FOCUS_HIGHLIGHT)).toBe("..HHH");
    });

    it("highlights only the visible part of a truncated label, never the ellipsis", () => {
        const label = "abcdefghijklmnopqrstuvwxyz";
        const screen = render([{ label }], {
            matcher: fixedMatcher({
                [label]: [
                    { start: 0, end: 1 },
                    { start: 8, end: 26 },
                ],
            }),
            width: 16,
        });
        // 16 wide: label area is 16 - 5 - 1 - 1 = 9 cells, 8 letters and the ellipsis.
        expect(text(screen, 1, 9)).toBe("abcdefgh…");
        expect(marks(screen, 1, 9, FOCUS_HIGHLIGHT)).toBe("H........");
    });

    it("does not highlight a deprecated item", () => {
        const screen = render([{ label: "getElementById", deprecated: true }], {
            matcher: fixedMatcher({ getElementById: GEBI }),
        });
        expect(marks(screen, 1, 14, FOCUS_HIGHLIGHT)).toBe(".".repeat(14));
        expect(screen.getCell(new Point(LABEL_X, 1)).style).toBe(StyleFlags.Strikethrough);
    });

    it("draws no highlight for a number score, the default matcher or an empty word", () => {
        const numberMatcher: CompletionMatcher = () => () => 1;
        const byNumber = render([{ label: "xyz" }], { matcher: numberMatcher });
        expect(marks(byNumber, 1, 3, FOCUS_HIGHLIGHT)).toBe("...");
        const byDefault = render([{ label: "xyz" }]);
        expect(marks(byDefault, 1, 3, FOCUS_HIGHLIGHT)).toBe("...");
        const emptyWord = render([{ label: "xyz" }], {
            matcher: fixedMatcher({ xyz: [{ start: 0, end: 3 }] }),
            word: "",
        });
        expect(marks(emptyWord, 1, 3, FOCUS_HIGHLIGHT)).toBe("...");
    });

    it("keeps each item's highlights after sorting", () => {
        const matcher: CompletionMatcher = () => (item) =>
            item.label === "bb"
                ? { score: 2, highlights: [{ start: 1, end: 2 }] }
                : { score: 1, highlights: [{ start: 0, end: 1 }] };
        const screen = render([{ label: "aa" }, { label: "bb" }], { matcher });
        expect(text(screen, 1, 2)).toBe("bb");
        expect(marks(screen, 1, 2, FOCUS_HIGHLIGHT)).toBe(".H");
        expect(marks(screen, 2, 2, HIGHLIGHT)).toBe("H.");
    });
});
