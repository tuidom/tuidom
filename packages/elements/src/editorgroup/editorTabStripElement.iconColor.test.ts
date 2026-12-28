import { packRgb } from "@tuidom/core/common/colorUtils";
import { Point } from "@tuidom/core/common/geometryPromitives";
import { DARK_PLUS_STYLE_VARS } from "@tuidom/testing/darkPlusStyleVars";
import { renderElement } from "@tuidom/testing/renderElement";
import { describe, expect, it } from "vitest";

import { TAB_HEIGHT } from "./editorTabItemElement.ts";
import type { TabInfo } from "./editorTabStripElement.ts";
import { EditorTabStripElement } from "./editorTabStripElement.ts";

const BLUE = packRgb(80, 160, 220);
/** `│ I a × ││ I b × │`: the icon cells of the two tabs. */
const ACTIVE_ICON = new Point(2, 1);
const INACTIVE_ICON = new Point(11, 1);

function iconColors(strip: EditorTabStripElement): number[] {
    const backend = renderElement(strip, 40, TAB_HEIGHT, { themeVars: true });
    expect(backend.getTextAt(new Point(0, 1), 40).trimEnd()).toBe("│ I a × ││ I b × │");
    return [backend.getFgAt(ACTIVE_ICON), backend.getFgAt(INACTIVE_ICON)];
}

function setIconColor(strip: EditorTabStripElement, iconColor: TabInfo["iconColor"]): void {
    strip.setTabs(["a", "b"].map((label) => ({ label, icon: "I", iconColor, isModified: false, isReadOnly: false })));
    strip.activeIndex = 0;
}

describe("EditorTabStripElement — icon color", () => {
    it("is a number, a token resolved when drawn, or the tab's own text color", () => {
        const strip = new EditorTabStripElement();

        setIconColor(strip, BLUE);
        expect(iconColors(strip)).toEqual([BLUE, BLUE]);

        const error = DARK_PLUS_STYLE_VARS["list.errorForeground"];
        setIconColor(strip, "list.errorForeground");
        expect(iconColors(strip)).toEqual([error, error]);

        setIconColor(strip, undefined);
        expect(iconColors(strip)).toEqual([
            DARK_PLUS_STYLE_VARS["tab.activeForeground"],
            DARK_PLUS_STYLE_VARS["tab.inactiveForeground"],
        ]);
    });
});
