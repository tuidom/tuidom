import { compositeOver, packRgb, packRgba } from "@tuidom/core/common/colorUtils";
import { BoxConstraints, Offset, Point, Rect, Size } from "@tuidom/core/common/geometryPromitives";
import { ROOT_STYLE_CONTEXT } from "@tuidom/core/dom/styles/tuiStyle";
import { RenderContext } from "@tuidom/core/dom/tuiElement";
import { TerminalScreen } from "@tuidom/core/rendering/terminalScreen";
import { describe, expect, it } from "vitest";

import type { ITreeItem } from "./iTreeDataProvider.ts";
import { TreeViewElement } from "./treeViewElement.ts";

const FG = packRgb(204, 204, 204);
const BG = packRgb(24, 24, 24);
const LABEL_COLOR = packRgb(115, 201, 145);
const DESCRIPTION_FG = packRgb(171, 171, 171);
const SELECTION_BG = packRgb(55, 55, 61);
const MATCH = packRgba(234, 92, 0, 0x55);
const MATCH_ON_ROW = compositeOver(MATCH, BG);
const MATCH_ON_SELECTION = compositeOver(MATCH, SELECTION_BG);

type Row = Partial<ITreeItem> & { readonly label: string };

const TOP: Row = { label: "top" };

/** The cursor is on the first row. */
async function renderRows(rows: Row[], width = 30, scrollLeft = 0): Promise<TerminalScreen> {
    const tree = new TreeViewElement<Row>({
        getTreeItem: (row) => ({ collapsible: false, ...row }),
        getChildren: (row) => (row === undefined ? rows : []),
        getKey: (row) => String(rows.indexOf(row)),
    });
    tree.setStyleVars({
        descriptionForeground: DESCRIPTION_FG,
        "list.filterMatchBackground": MATCH,
        "list.inactiveSelectionBackground": SELECTION_BG,
    });
    tree.style = { fg: FG, bg: BG };
    tree.localPosition = new Offset(0, 0);
    tree.layout(BoxConstraints.tight(new Size(width, 4)));
    await tree.refresh();
    tree.scrollLeft = scrollLeft;
    const size = tree.layoutSize;
    const screen = new TerminalScreen(size);
    tree.performStyleResolution(ROOT_STYLE_CONTEXT);
    tree.render(new RenderContext(screen, new Offset(0, 0), new Rect(new Point(0, 0), size)));
    return screen;
}

/** Columns of row `y` whose background is `bg`. */
function columns(screen: TerminalScreen, y: number, bg: number): number[] {
    return Array.from({ length: screen.width }, (_, x) => x).filter((x) => screen.getCell(new Point(x, y)).bg === bg);
}

/** What the highlighted cells of row `y` say. */
function matched(screen: TerminalScreen, y: number, bg = MATCH_ON_ROW): string {
    return columns(screen, y, bg)
        .map((x) => screen.getCell(new Point(x, y)).char)
        .join("");
}

describe("TreeViewElement - label highlights", () => {
    it("paints each [start, end) range with list.filterMatchBackground over the row, keeping the text color", async () => {
        const screen = await renderRows([
            TOP,
            {
                label: "foo matched bar",
                labelColor: LABEL_COLOR,
                labelHighlights: [
                    { start: 0, end: 1 },
                    { start: 4, end: 11 },
                ],
            },
        ]);
        expect(columns(screen, 1, MATCH_ON_ROW)).toEqual([2, 6, 7, 8, 9, 10, 11, 12]);
        expect(matched(screen, 1)).toBe("fmatched");
        expect(columns(screen, 1, BG)).toHaveLength(30 - 8);
        expect(screen.getCell(new Point(6, 1)).fg).toBe(LABEL_COLOR);
    });

    it("stays visible on the cursor row, blended with its background", async () => {
        const screen = await renderRows([{ label: "foo matched bar", labelHighlights: [{ start: 4, end: 11 }] }]);
        expect(MATCH_ON_SELECTION).not.toBe(SELECTION_BG);
        expect(matched(screen, 0, MATCH_ON_SELECTION)).toBe("matched");
        expect(columns(screen, 0, SELECTION_BG)).toHaveLength(30 - 7);
    });

    it("counts from the label start after the indent, the chevron and an icon", async () => {
        const screen = await renderRows([
            TOP,
            { label: "abc", icon: "\u{F0214}", collapsible: true, labelHighlights: [{ start: 1, end: 2 }] },
        ]);
        expect(columns(screen, 1, MATCH_ON_ROW)).toEqual([5]);
        expect(matched(screen, 1)).toBe("b");
    });

    it("takes string offsets: wide characters and surrogate pairs don't shift the cells", async () => {
        const label = "版本 😀 abc";
        const screen = await renderRows([
            TOP,
            {
                label,
                labelHighlights: [
                    { start: 1, end: 2 },
                    { start: 3, end: 5 },
                    { start: 6, end: 7 },
                ],
            },
        ]);
        // 版 2-3, 本 4-5, 😀 7-8, a 10.
        expect(columns(screen, 1, MATCH_ON_ROW)).toEqual([4, 5, 7, 8, 10]);
        expect(matched(screen, 1)).toBe("本😀a");
    });

    it("doesn't leave the label: neither the prefix nor the description is painted", async () => {
        const screen = await renderRows([
            TOP,
            { label: "abc", description: "desc", labelHighlights: [{ start: -5, end: 50 }] },
        ]);
        expect(columns(screen, 1, MATCH_ON_ROW)).toEqual([2, 3, 4]);
    });

    it("is clipped with the label and scrolls with it", async () => {
        const row: Row = { label: "foo matched bar", labelHighlights: [{ start: 4, end: 11 }] };
        expect(matched(await renderRows([TOP, row], 9), 1)).toBe("mat");
        const scrolled = await renderRows([TOP, row], 9, 8);
        expect(matched(scrolled, 1)).toBe("tched");
        expect(columns(scrolled, 1, MATCH_ON_ROW)).toEqual([0, 1, 2, 3, 4]);
    });

    it("highlights the placeholder of a wide character cut by the edge", async () => {
        const row: Row = { label: "a版", labelHighlights: [{ start: 1, end: 2 }] };
        const screen = await renderRows([TOP, row], 4);
        expect(columns(screen, 1, MATCH_ON_ROW)).toEqual([3]);
    });

    it("a tab in the label: the highlight, the color and the description keep to the label's text", async () => {
        const screen = await renderRows([
            TOP,
            {
                label: "a\tb match",
                description: "desc",
                labelColor: LABEL_COLOR,
                labelHighlights: [{ start: 4, end: 9 }],
            },
        ]);
        expect(matched(screen, 1)).toBe("match");
        const last = columns(screen, 1, MATCH_ON_ROW).at(-1)!;
        expect(screen.getCell(new Point(last, 1)).fg).toBe(LABEL_COLOR);
        expect(screen.getCell(new Point(last + 2, 1)).char).toBe("d");
        expect(screen.getCell(new Point(last + 2, 1)).fg).toBe(DESCRIPTION_FG);
    });

    it("an empty range and no ranges paint nothing", async () => {
        const screen = await renderRows([
            TOP,
            { label: "abc", labelHighlights: [{ start: 1, end: 1 }] },
            { label: "abc", labelHighlights: [] },
            { label: "abc" },
        ]);
        for (const y of [1, 2, 3]) expect(columns(screen, y, BG)).toHaveLength(30);
    });
});
