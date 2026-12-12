import { describe, expect, it } from "vitest";

import type { CompletionListItem, CompletionMatcher } from "./completionListElement.ts";
import { CompletionListElement } from "./completionListElement.ts";

/** Score = position of the word in the label from the end (earlier is better); no occurrence drops the item. */
const positionMatcher: CompletionMatcher = (word) => (item) => {
    const at = item.label.indexOf(word);
    return at < 0 ? null : 100 - at;
};

interface MatcherCall {
    readonly word: string;
    readonly candidateCount: number;
    readonly scored: string[];
}

function spyMatcher(inner: CompletionMatcher): { matcher: CompletionMatcher; calls: MatcherCall[] } {
    const calls: MatcherCall[] = [];
    const matcher: CompletionMatcher = (word, candidateCount) => {
        const call: MatcherCall = { word, candidateCount, scored: [] };
        calls.push(call);
        const score = inner(word, candidateCount);
        return (item) => {
            call.scored.push(item.label);
            return score(item);
        };
    };
    return { matcher, calls };
}

function makeWidget(matcher: CompletionMatcher, items: CompletionListItem[]): CompletionListElement {
    const w = new CompletionListElement();
    w.matcher = matcher;
    w.setItems(items);
    return w;
}

const labels = (w: CompletionListElement): string[] => w.items.map((i) => i.label);

describe("CompletionListElement — host matcher", () => {
    it("orders by the matcher's score, best first, and drops items scored null", () => {
        const w = makeWidget(positionMatcher, [{ label: "xxab" }, { label: "ab" }, { label: "zz" }, { label: "xab" }]);
        w.setFilter("ab");
        expect(labels(w)).toEqual(["ab", "xab", "xxab"]);
    });

    it("the score outranks sortText; equal scores fall back to sortText", () => {
        const w = makeWidget(positionMatcher, [
            { label: "xab", sortText: "0" },
            { label: "abz", sortText: "2" },
            { label: "aby", sortText: "1" },
        ]);
        w.setFilter("ab");
        expect(labels(w)).toEqual(["aby", "abz", "xab"]);
    });

    it("passes the word and the candidate count; an empty word does not call the matcher", () => {
        const { matcher, calls } = spyMatcher(positionMatcher);
        const w = makeWidget(matcher, [{ label: "a" }, { label: "b" }, { label: "c" }]);
        expect(calls).toEqual([]);
        expect(labels(w)).toEqual(["a", "b", "c"]);
        w.setFilter("b");
        expect(calls).toEqual([{ word: "b", candidateCount: 3, scored: ["a", "b", "c"] }]);
    });

    it("a grown word scores only the previous matches", () => {
        const { matcher, calls } = spyMatcher(positionMatcher);
        const w = makeWidget(matcher, [
            { label: "path" },
            { label: "pardir" },
            { label: "other" },
            { label: "pathsep" },
        ]);
        w.refineFilter("pa");
        w.refineFilter("pat");
        w.refineFilter("path");
        expect(calls.map((c) => [c.word, c.candidateCount, c.scored])).toEqual([
            ["pa", 4, ["path", "pardir", "other", "pathsep"]],
            ["pat", 3, ["path", "pardir", "pathsep"]],
            ["path", 2, ["path", "pathsep"]],
        ]);
        expect(labels(w)).toEqual(["path", "pathsep"]);
    });

    it("after refineFilter kept the old list for a word with no matches, a longer word scores nothing", () => {
        const { matcher, calls } = spyMatcher(positionMatcher);
        const w = makeWidget(matcher, [{ label: "path" }, { label: "pardir" }]);
        w.refineFilter("pa");
        w.refineFilter("paz");
        expect(labels(w)).toEqual(["pardir", "path"]);
        w.refineFilter("pazz");
        expect(calls.at(-1)).toEqual({ word: "pazz", candidateCount: 0, scored: [] });
        expect(labels(w)).toEqual(["pardir", "path"]);
    });

    it("a shorter or different word, and new items, rescan every item", () => {
        const { matcher, calls } = spyMatcher(positionMatcher);
        const w = makeWidget(matcher, [{ label: "path" }, { label: "pardir" }]);
        w.setFilter("pat");
        w.setFilter("pa");
        w.setFilter("pb");
        expect(calls.map((c) => c.candidateCount)).toEqual([2, 2, 2]);
        w.setFilter("pa");
        w.setItems([{ label: "path" }, { label: "pardir" }, { label: "pathsep" }]);
        w.setFilter("pat");
        expect(calls.map((c) => c.candidateCount)).toEqual([2, 2, 2, 2, 3, 3]);
    });

    it("keeps the provider order among equal items in an incremental pass", () => {
        const w = makeWidget(positionMatcher, [
            { label: "ab", data: 1 },
            { label: "ab", data: 2 },
            { label: "ab", data: 3 },
        ]);
        w.setFilter("a");
        w.setFilter("ab");
        expect(w.items.map((i) => i.data)).toEqual([1, 2, 3]);
    });

    it("preselect is taken among the items with the first item's score", () => {
        const w = makeWidget(positionMatcher, [
            { label: "ab" },
            { label: "abc", preselect: true },
            { label: "xab", preselect: true },
        ]);
        w.setFilter("ab");
        expect(w.getSelectedItem()?.label).toBe("abc");
        w.setItems([{ label: "ab" }, { label: "xab", preselect: true }]);
        expect(w.selectedIndex).toBe(0);
    });

    it("the default matcher reads only label and filterText", () => {
        const item: CompletionListItem = {
            label: "red",
            get color(): number {
                throw new Error("lazy color read by the filter");
            },
        };
        const w = new CompletionListElement();
        w.setItems([item, { label: "rest", filterText: "zzz" }]);
        w.setFilter("re");
        expect(labels(w)).toEqual(["red"]);
    });
});
