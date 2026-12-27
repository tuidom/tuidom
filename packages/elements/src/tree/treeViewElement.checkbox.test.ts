import { packRgb } from "@tuidom/core/common/colorUtils";
import { BoxConstraints, Offset, Point, Rect, Size } from "@tuidom/core/common/geometryPromitives";
import { TUIKeyboardEvent } from "@tuidom/core/dom/events/tuiKeyboardEvent";
import { TUIMouseEvent, type TUIMouseEventType } from "@tuidom/core/dom/events/tuiMouseEvent";
import { ROOT_STYLE_CONTEXT } from "@tuidom/core/dom/styles/tuiStyle";
import { RenderContext } from "@tuidom/core/dom/tuiElement";
import { TerminalScreen } from "@tuidom/core/rendering/terminalScreen";
import { describe, expect, it, vi } from "vitest";

import type { ITreeItem } from "./iTreeDataProvider.ts";
import { TreeViewElement } from "./treeViewElement.ts";

const FG = packRgb(204, 204, 204);
const BG = packRgb(24, 24, 24);
const ICON_FG = packRgb(1, 2, 3);
const BOX_BG = packRgb(10, 0, 0);
const BOX_FG = packRgb(20, 0, 0);
const BOX_BORDER = packRgb(30, 0, 0);
const BOX_SELECT_BG = packRgb(40, 0, 0);
const BOX_SELECT_BORDER = packRgb(50, 0, 0);
const CHEVRON = "\uF105";

type Row = Omit<Partial<ITreeItem>, "checked"> & {
    readonly label: string;
    checked?: boolean;
    readonly children?: Row[];
};

async function createTree(rows: Row[], width = 20) {
    const getChildren = vi.fn((row?: Row) => (row === undefined ? rows : (row.children ?? [])));
    const tree = new TreeViewElement<Row>({
        getTreeItem: ({ children, ...item }) => ({ ...item, collapsible: children !== undefined }),
        getChildren,
        getKey: (row) => row.label,
    });
    tree.setStyleVars({
        "checkbox.background": BOX_BG,
        "checkbox.foreground": BOX_FG,
        "checkbox.border": BOX_BORDER,
        "checkbox.selectBackground": BOX_SELECT_BG,
        "checkbox.selectBorder": BOX_SELECT_BORDER,
    });
    tree.style = { fg: FG, bg: BG };
    tree.localPosition = new Offset(0, 0);
    tree.layout(BoxConstraints.tight(new Size(width, 5)));
    await tree.refresh();
    const onToggle = vi.fn((row: Row) => {
        row.checked = row.checked !== true;
        tree.rerender();
    });
    tree.onToggleCheckbox = onToggle;
    return { tree, onToggle, getChildren };
}

function render(tree: TreeViewElement<Row>): TerminalScreen {
    const size = tree.layoutSize;
    const screen = new TerminalScreen(size);
    tree.performStyleResolution(ROOT_STYLE_CONTEXT);
    tree.render(new RenderContext(screen, new Offset(0, 0), new Rect(new Point(0, 0), size)));
    return screen;
}

function line(tree: TreeViewElement<Row>, y: number): string {
    const screen = render(tree);
    return Array.from({ length: screen.width }, (_, x) => screen.getCell(new Point(x, y)).char)
        .join("")
        .trimEnd();
}

function mouse(tree: TreeViewElement<Row>, type: TUIMouseEventType, x: number, y: number, init = {}): void {
    tree.dispatchEvent(
        new TUIMouseEvent(type, { button: "left", screenX: x, screenY: y, localX: x, localY: y, ...init }),
    );
}

function press(tree: TreeViewElement<Row>, key: string): void {
    tree.dispatchEvent(new TUIKeyboardEvent("keypress", { key }));
}

const top = (): Row => ({ label: "top" });

describe("TreeViewElement - checkbox", () => {
    it("draws the box between the chevron and the icon; a row without it reserves no column", async () => {
        const { tree } = await createTree([
            { label: "dir", checked: true, icon: "I", children: [] },
            { label: "off", checked: false },
            { label: "plain" },
        ]);
        expect(line(tree, 0)).toBe(`${CHEVRON} [\u2713] I dir`);
        expect(line(tree, 1)).toBe("  [ ] off");
        expect(line(tree, 2)).toBe("  plain");
    });

    it("colors the box with checkbox.*, its select* ones on the cursor row; the icon and the label keep theirs", async () => {
        const row = { checked: true, icon: "I", iconColor: ICON_FG };
        const { tree } = await createTree([
            { label: "a", ...row },
            { label: "b", ...row },
        ]);
        const screen = render(tree);
        const cells = (y: number) => [2, 3, 4].map((x) => screen.getCell(new Point(x, y)));
        expect(cells(0).map((cell) => cell.fg)).toEqual([BOX_SELECT_BORDER, BOX_FG, BOX_SELECT_BORDER]);
        expect(cells(0).map((cell) => cell.bg)).toEqual([BOX_SELECT_BG, BOX_SELECT_BG, BOX_SELECT_BG]);
        expect(cells(1).map((cell) => cell.fg)).toEqual([BOX_BORDER, BOX_FG, BOX_BORDER]);
        expect(cells(1).map((cell) => cell.bg)).toEqual([BOX_BG, BOX_BG, BOX_BG]);
        expect(screen.getCell(new Point(1, 1)).bg).toBe(BG);
        expect(screen.getCell(new Point(5, 1)).bg).toBe(BG);
        expect(screen.getCell(new Point(6, 1)).fg).toBe(ICON_FG);
        expect(screen.getCell(new Point(8, 1)).fg).toBe(FG);
    });

    it("counts in the row width: the end of the label is reachable by scrolling", async () => {
        const { tree } = await createTree([{ label: "abcdef", checked: true }], 5);
        expect(tree.contentWidth).toBe(2 + 4 + 6);
        tree.scrollLeft = 7;
        expect(line(tree, 0)).toBe("bcdef");
    });

    it("a click on the box only toggles: the cursor stays, the row neither opens nor expands", async () => {
        const { tree, onToggle } = await createTree([top(), { label: "dir", checked: false, children: [] }]);
        tree.openOnSingleClick = true;
        tree.expandOnlyOnTwistieClick = false;
        tree.onSelect = vi.fn();
        tree.onActivate = vi.fn();
        tree.onExpandedChanged = vi.fn();
        mouse(tree, "click", 2, 1);
        expect(line(tree, 1)).toBe(`${CHEVRON} [\u2713] dir`);
        mouse(tree, "click", 4, 1, { ctrlKey: true });
        expect(line(tree, 1)).toBe(`${CHEVRON} [ ] dir`);
        mouse(tree, "dblclick", 3, 1);
        expect(onToggle).toHaveBeenCalledTimes(2);
        expect(tree.getSelectedNodes()).toEqual([top()]);
        expect(tree.onSelect).not.toHaveBeenCalled();
        expect(tree.onActivate).not.toHaveBeenCalled();
        expect(tree.onExpandedChanged).not.toHaveBeenCalled();
    });

    it("a click beside the box, on a row without one or with another button is a click on the row", async () => {
        const { tree, onToggle } = await createTree([top(), { label: "a", checked: false }, { label: "plain" }]);
        mouse(tree, "click", 5, 1);
        expect(tree.getSelectedNode()?.label).toBe("a");
        mouse(tree, "click", 1, 1);
        mouse(tree, "click", 3, 2);
        mouse(tree, "click", 3, 1, { button: "middle" });
        expect(tree.getSelectedNode()?.label).toBe("plain");
        expect(onToggle).not.toHaveBeenCalled();
    });

    it("the box is hit where it is drawn when the tree is scrolled", async () => {
        const { tree, onToggle } = await createTree([{ label: "abcdef", checked: false }], 5);
        tree.scrollLeft = 3;
        mouse(tree, "click", 1, 0);
        expect(onToggle).toHaveBeenCalledTimes(1);
        mouse(tree, "click", 2, 0);
        expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it("Space toggles the cursor row's box instead of expanding it; without a box it expands", async () => {
        const { tree, onToggle } = await createTree([
            { label: "dir", checked: true, children: [] },
            { label: "plain", children: [] },
        ]);
        const onExpandedChanged = vi.fn();
        tree.onExpandedChanged = onExpandedChanged;
        press(tree, " ");
        expect(line(tree, 0)).toBe(`${CHEVRON} [ ] dir`);
        expect(onExpandedChanged).not.toHaveBeenCalled();
        press(tree, "ArrowDown");
        press(tree, " ");
        await vi.waitFor(() => {
            expect(onExpandedChanged).toHaveBeenCalledTimes(1);
        });
        expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it("a compact row's segment is hit after the box", async () => {
        const { tree } = await createTree([{ label: "x/yy", labelSegments: ["x", "yy"], checked: true }]);
        mouse(tree, "click", 6, 0);
        expect(tree.getSegmentIndex(tree.getSelectedNode()!)).toBe(0);
    });

    it("rerender rereads the rows and asks for no children", async () => {
        const rows = [top(), { label: "a", checked: false }];
        const { tree, getChildren } = await createTree(rows);
        getChildren.mockClear();
        rows[1].checked = true;
        expect(line(tree, 1)).toBe("  [ ] a");
        tree.rerender();
        expect(line(tree, 1)).toBe("  [\u2713] a");
        expect(getChildren).not.toHaveBeenCalled();
    });
});
