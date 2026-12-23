import { packRgb } from "@tuidom/core/common/colorUtils";
import { Point } from "@tuidom/core/common/geometryPromitives";
import { TUIMouseEvent } from "@tuidom/core/dom/events/tuiMouseEvent";
import { DARK_PLUS_STYLE_VARS } from "@tuidom/testing/darkPlusStyleVars";
import type { MockTerminalBackend } from "@tuidom/testing/mockTerminalBackend";
import { renderElement } from "@tuidom/testing/renderElement";
import { describe, expect, it, vi } from "vitest";

import { TAB_HEIGHT } from "./editorTabItemElement.ts";
import type { TabInfo } from "./editorTabStripElement.ts";
import { EditorTabStripElement } from "./editorTabStripElement.ts";

const YELLOW = packRgb(226, 192, 141);
const LABEL_ROW = 1;

function tab(label: string, over: Partial<TabInfo> = {}): TabInfo {
    return { label, icon: "", iconColor: 0, isModified: false, isReadOnly: false, ...over };
}

function render(strip: EditorTabStripElement, width = 40): { backend: MockTerminalBackend; row: string } {
    const backend = renderElement(strip, width, TAB_HEIGHT, { themeVars: true });
    return { backend, row: backend.getTextAt(new Point(0, LABEL_ROW), width) };
}

function stripOf(...tabs: TabInfo[]): EditorTabStripElement {
    const strip = new EditorTabStripElement();
    strip.setTabs(tabs);
    strip.activeIndex = 0;
    return strip;
}

function fgAt(backend: MockTerminalBackend, x: number): number {
    return backend.getFgAt(new Point(x, LABEL_ROW));
}

describe("EditorTabStripElement — file decorations", () => {
    it("draws the badge between the name and the trailing slot, both in the decoration's color", () => {
        const { backend, row } = render(
            stripOf(tab("a.ts", { labelColor: YELLOW, badge: "M" }), tab("b.ts", { labelColor: YELLOW, badge: "M" })),
        );

        expect(row.trimEnd()).toBe("│ a.ts M × ││ b.ts M × │");
        // The active tab and an inactive one alike.
        for (const start of [2, 14]) {
            expect(fgAt(backend, start)).toBe(YELLOW);
            expect(fgAt(backend, start + 3)).toBe(YELLOW);
            expect(fgAt(backend, start + 5)).toBe(YELLOW);
        }
        // The cross is the tab's own.
        expect(fgAt(backend, 9)).toBe(DARK_PLUS_STYLE_VARS["tab.activeForeground"]);
        expect(fgAt(backend, 21)).toBe(DARK_PLUS_STYLE_VARS["tab.inactiveForeground"]);
    });

    it("a badge without a color takes the tab's, a color without a badge adds no cells", () => {
        const { backend, row } = render(stripOf(tab("a.ts", { badge: "M" }), tab("b.ts", { labelColor: YELLOW })));

        expect(row.trimEnd()).toBe("│ a.ts M × ││ b.ts × │");
        expect(fgAt(backend, 2)).toBe(DARK_PLUS_STYLE_VARS["tab.activeForeground"]);
        expect(fgAt(backend, 7)).toBe(DARK_PLUS_STYLE_VARS["tab.activeForeground"]);
        expect(fgAt(backend, 14)).toBe(YELLOW);
    });

    it("a token color is resolved when drawn", () => {
        const { backend } = render(stripOf(tab("a.ts", { labelColor: "list.errorForeground" })));

        expect(fgAt(backend, 2)).toBe(DARK_PLUS_STYLE_VARS["list.errorForeground"]);
    });

    it("a deleted file stays in list.errorForeground, its badge too", () => {
        const { backend } = render(stripOf(tab("a.ts", { labelColor: YELLOW, badge: "M", isDeleted: true })));

        expect(fgAt(backend, 2)).toBe(DARK_PLUS_STYLE_VARS["list.errorForeground"]);
        expect(fgAt(backend, 7)).toBe(DARK_PLUS_STYLE_VARS["list.errorForeground"]);
    });

    it("setTabs changes and removes the decoration of a reused tab", () => {
        const strip = stripOf(tab("a.ts"));
        strip.setTabs([tab("a.ts", { labelColor: YELLOW, badge: "M" })]);
        const decorated = render(strip);
        expect(decorated.row.trimEnd()).toBe("│ a.ts M × │");
        expect(fgAt(decorated.backend, 2)).toBe(YELLOW);

        strip.setTabs([tab("a.ts")]);
        const plain = render(strip);
        expect(plain.row.trimEnd()).toBe("│ a.ts × │");
        expect(fgAt(plain.backend, 2)).toBe(DARK_PLUS_STYLE_VARS["tab.activeForeground"]);
    });

    it("the same decoration again does not dirty the tab, a new color or badge does", () => {
        const strip = stripOf(tab("a.ts", { labelColor: YELLOW, badge: "M" }));
        const [item] = strip.getItemElements();
        const changes: (() => void)[] = [
            () => {
                item.setDecoration(YELLOW, "U");
            },
            () => {
                item.setDecoration(undefined, "U");
            },
        ];
        render(strip);
        item.setDecoration(YELLOW, "M");
        expect(item.isLayoutDirty).toBe(false);
        for (const change of changes) {
            render(strip);
            change();
            expect(item.isLayoutDirty).toBe(true);
        }
        expect(item.getLabelColor()).toBeUndefined();
        expect(item.getBadge()).toBe("U");
    });

    it("a tab too narrow cuts the name and keeps the badge", () => {
        const strip = stripOf(tab("longname.ts", { badge: "M" }));

        expect(render(strip, 12).row).toBe("│ longnam M│");
        expect(render(strip, 5).row).toBe("│  M│");
        // No room for the badge itself: nothing over the side line.
        expect(render(strip, 4).row).toBe("│  │");
    });

    it("a wide badge takes its two cells", () => {
        const { row } = render(stripOf(tab("a.ts", { badge: "🔥" }), tab("b.ts")));

        expect(row).toContain("││ b.ts × │");
        expect(row.indexOf("×")).toBeGreaterThan(row.indexOf("🔥"));
    });

    it("the cross is clicked where it is drawn, past the badge", () => {
        const strip = stripOf(tab("a.ts", { badge: "M" }));
        const [item] = strip.getItemElements();
        const onClose = vi.fn();
        const onActivate = vi.fn();
        strip.onTabClose = onClose;
        strip.onTabActivate = onActivate;
        const click = (localX: number): void => {
            item.dispatchEvent(
                new TUIMouseEvent("click", { button: "left", screenX: localX, screenY: 1, localX, localY: 1 }),
            );
        };
        const { row } = render(strip);

        click(row.indexOf("M"));
        expect(onActivate).toHaveBeenCalledWith(0);
        expect(onClose).not.toHaveBeenCalled();
        click(row.indexOf("×"));
        expect(onClose).toHaveBeenCalledWith(0);
    });
});
