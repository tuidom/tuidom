import { BoxConstraints, Offset, Size } from "@tuidom/core/common/geometryPromitives";
import { TUIMouseEvent } from "@tuidom/core/dom/events/tuiMouseEvent";
import { describe, expect, it, vi } from "vitest";

import { TreeViewElement } from "./treeViewElement.ts";

const ROWS = Array.from({ length: 10 }, (_, i) => `row${String(i)}`);
const HEIGHT = 4;

async function setup(initial: readonly string[] = ROWS): Promise<{
    tree: TreeViewElement<string>;
    hovered: (string | null)[];
    setRows: (rows: readonly string[]) => Promise<void>;
}> {
    let rows = initial;
    const tree = new TreeViewElement<string>({
        getTreeItem: (label) => ({ label, collapsible: false }),
        getChildren: () => [...rows],
        getKey: (label) => label,
    });
    tree.setAsRoot();
    tree.localPosition = new Offset(0, 0);
    tree.layout(BoxConstraints.tight(new Size(20, HEIGHT)));
    await tree.refresh();
    const hovered: (string | null)[] = [];
    tree.onHover = (element) => hovered.push(element);
    return {
        tree,
        hovered,
        setRows: (next) => {
            rows = next;
            return tree.refresh();
        },
    };
}

function mouse(tree: TreeViewElement<string>, type: "mousemove" | "mouseleave", y = 0, x = 3): void {
    tree.dispatchEvent(new TUIMouseEvent(type, { button: "none", screenX: x, screenY: y, localX: x, localY: y }));
}

function wheel(tree: TreeViewElement<string>, wheelDirection: "up" | "down"): void {
    tree.dispatchEvent(
        new TUIMouseEvent("wheel", { button: "none", screenX: 3, screenY: 1, localX: 3, localY: 1, wheelDirection }),
    );
}

describe("TreeViewElement — onHover", () => {
    it("reports a row once per entering it, and null when the mouse leaves the tree", async () => {
        const { tree, hovered } = await setup();

        mouse(tree, "mousemove", 1);
        mouse(tree, "mousemove", 1, 7);
        mouse(tree, "mousemove", 2);
        mouse(tree, "mouseleave");
        mouse(tree, "mouseleave");

        expect(hovered).toEqual(["row1", "row2", null]);
    });

    it("reports null below the last row", async () => {
        const { tree, hovered } = await setup(["a", "b"]);

        mouse(tree, "mousemove", 1);
        mouse(tree, "mousemove", 3);

        expect(hovered).toEqual(["b", null]);
    });

    it("scrolling reports null; the row now under the mouse waits for a move", async () => {
        const { tree, hovered } = await setup();

        mouse(tree, "mousemove", 1);
        wheel(tree, "down");
        expect(hovered).toEqual(["row1", null]);

        mouse(tree, "mousemove", 1);
        expect(hovered).toEqual(["row1", null, "row4"]);
    });

    it("a wheel that has nowhere to scroll keeps the row", async () => {
        const { tree, hovered } = await setup();

        mouse(tree, "mousemove", 1);
        wheel(tree, "up");

        expect(hovered).toEqual(["row1"]);
    });

    it("a rebuild reports null only when another row came under the mouse, or none", async () => {
        const { tree, hovered, setRows } = await setup(["a", "b", "c"]);

        mouse(tree, "mousemove", 1);
        await setRows(["a", "b"]);
        tree.rerender();
        expect(hovered).toEqual(["b"]);

        await setRows(["new", "a", "b"]);
        expect(hovered).toEqual(["b", null]);

        mouse(tree, "mousemove", 2);
        await setRows(["a"]);
        expect(hovered).toEqual(["b", null, "b", null]);

        await setRows([]);
        expect(hovered).toHaveLength(4);
    });

    it("a rebuild without the mouse over the tree reports nothing", async () => {
        const { tree, setRows } = await setup();
        const onHover = vi.fn();
        tree.onHover = onHover;

        await setRows(["a"]);

        expect(onHover).not.toHaveBeenCalled();
    });

    it("without a handler hovering works as before", async () => {
        const { tree } = await setup();
        tree.onHover = null;

        expect(() => {
            mouse(tree, "mousemove", 1);
        }).not.toThrow();
    });
});
