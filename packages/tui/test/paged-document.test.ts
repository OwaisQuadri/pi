import assert from "node:assert/strict";
import { it } from "node:test";
import { AltScreenSearchIndex } from "../src/alt-screen-search.ts";
import { Box } from "../src/components/box.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Input } from "../src/components/input.ts";
import { Markdown } from "../src/components/markdown.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { PagedDocument, ScrollPage } from "../src/components/paged-document.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { LAYOUT_NODE, type LayoutComponent } from "../src/layout-node.ts";
import {
	type Component,
	Container,
	PRESERVES_CHILD_LAYOUT,
	recordHostOutput,
	SELECTION_ROWS,
	type TuiMouseEvent,
} from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function transcript(groups: string[][], primary = true, estimate = 17) {
	const body = new Container();
	const created: number[] = [];
	const mounted = new Set<ScrollPage>();
	let peak = 0;
	class TrackedPage extends ScrollPage {
		override mount(): Container {
			const content = super.mount();
			mounted.add(this);
			peak = Math.max(peak, mounted.size);
			return content;
		}

		override unmount(): void {
			mounted.delete(this);
			super.unmount();
		}
	}
	for (const [index, lines] of groups.entries()) {
		const page = new TrackedPage(estimate, () => {
			created.push(index);
			const content = new Container();
			if (lines.length) content.addChild(new Text(lines.join("\n"), 0, 0));
			return content;
		});
		body.addChild(page);
	}
	const document = new PagedDocument([], body);
	const view = new ScrollView(document, { follow: "end", primary });
	return { body, document, view, created, mounted, peak: () => peak };
}

it("container_unchangedFramedRow_rendersAgainWithoutReadingItsText", () => {
	let reads = 0;
	const inner = new Container();
	inner.addChild(new Text("first\nsecond", 0, 0));
	const framed = (hasTitle: boolean): Component => {
		let source: readonly string[] | undefined;
		let output: string[] = [];
		return {
			render: (width) => {
				const lines = inner.render(width);
				if (lines === source) return output;
				source = lines;
				output = new Proxy(hasTitle ? ["", ...lines] : lines.map((line) => line.toUpperCase()), {
					get(target, key) {
						if (typeof key === "string" && /^\d+$/.test(key)) reads++;
						return Reflect.get(target, key);
					},
				});
				return output;
			},
			invalidate: () => {},
		};
	};
	for (const hasTitle of [true, false]) {
		const root = new Container();
		root.addChild(framed(hasTitle));
		root.render(20);
		reads = 0;
		root.render(20);
		assert.equal(reads, 0);
	}
});

it("container_uncachedWrapper_readsItsPrivateControlOncePerFrame", () => {
	let reads = 0;
	const lines = new Proxy(["first", "second"], {
		get(target, key) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key);
		},
	});
	const control: Component = { render: () => recordHostOutput(control, lines), invalidate: () => {} };
	const root = new Container();
	root.addChild({
		render: (width) => {
			control.render(width);
			return ["| first", "| second"];
		},
		invalidate: () => {},
	});
	root.render(20);
	reads = 0;
	root.render(20);
	assert.equal(reads, lines.length);
});

it("pagedDocument_fixedStretchRow_readsOnlyTheTailAndItsNeighbor", () => {
	const groups = Array.from({ length: 30 }, (_, i) => [`page ${i}`, "b", "c"]);
	const { view, created, mounted, peak } = transcript(groups);
	const root = new HStack([{ component: view, basis: 30 }]);
	const frame = renderLayoutFrame(root, 30, 3, () => {});
	assert.match(frame.lines[0], /page 29/);
	assert.deepEqual(created, [29, 28]);
	assert.equal(mounted.size, 2);
	assert.equal(peak(), 2);
});

it("pagedDocument_intrinsicStacksAndShutdown_onlyMountOneColdPageAtATime", async () => {
	const { view, mounted, peak } = transcript(Array.from({ length: 30 }, (_, i) => [`page ${i}`, "b", "c"]));
	for (const root of [new VStack([view]), new HStack([view])]) {
		const frame = renderLayoutFrame(root, 30, 3, () => {});
		assert.match(frame.lines[0], /page 29/);
		assert.equal(mounted.size, 2);
		assert.ok(peak() <= 3);
	}
	const terminal = new VirtualTerminal(30, 3);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
	} finally {
		tui.stop();
	}
	await terminal.flush();
	assert.deepEqual(
		terminal
			.getScrollBuffer()
			.map((line) => line.trimEnd())
			.filter((line) => line.startsWith("page ")),
		Array.from({ length: 30 }, (_, i) => `page ${i}`),
	);
	assert.equal(mounted.size, 2);
	assert.ok(peak() <= 3);
});

it("pagedDocument_emptyRuns_evictImmediatelyDuringBackwardAndForwardFill", () => {
	const empty = Array.from({ length: 40 }, () => []);
	const { view, peak, mounted } = transcript([["first"], ...empty, ["second"], ...empty]);
	const end = renderLayoutFrame(view, 12, 2, () => {});
	assert.deepEqual(
		end.lines.map((line) => line.trimEnd()),
		["first", "second"],
	);
	view.scrollTo(0, { disableFollow: true });
	const start = renderLayoutFrame(view, 12, 2, () => {});
	assert.deepEqual(start.lines, end.lines);
	assert.equal(mounted.size, 2);
	assert.ok(peak() <= 3);
});

it("pagedDocument_directionChanges_clampEachRunAtTheMeasuredBoundary", () => {
	const { view } = transcript([["0", "1", "2", "3", "4", "5", "6"]]);
	let frame = renderLayoutFrame(view, 12, 3, () => {});
	view.scrollTo(1);
	view.scrollBy(-3);
	view.scrollBy(1);
	frame = renderLayoutFrame(view, 12, 3, () => {}, frame.renderCache);
	assert.equal(view.scrollTop, 1);
	assert.equal(frame.lines[0].trimEnd(), "1");
	view.scrollBy(10);
	view.scrollBy(-1);
	frame = renderLayoutFrame(view, 12, 3, () => {}, frame.renderCache);
	assert.equal(view.scrollTop, 3);
	assert.equal(frame.lines[0].trimEnd(), "3");
	assert.equal(view.isFollowingEnd, false);
});

it("pagedDocument_relativeMovement_pastAnUnderestimateDoesNotSkipToEnd", () => {
	const groups = Array.from({ length: 10 }, (_, page) =>
		Array.from({ length: 40 }, (_, row) => `row ${40 * page + row}`),
	);
	const { view } = transcript(groups);
	renderLayoutFrame(view, 16, 4, () => {});
	view.scrollToStart();
	const first = renderLayoutFrame(view, 16, 4, () => {});
	view.scrollBy(300);
	const moved = renderLayoutFrame(view, 16, 4, () => {}, first.renderCache);
	assert.equal(moved.lines[0].trimEnd(), "row 300");
	assert.equal(view.isFollowingEnd, false);
});

it("pagedDocument_relativeMovementBeforeAppend_followsOnlyTheMeasuredEnd", () => {
	const groups = Array.from({ length: 10 }, (_, page) =>
		Array.from({ length: 40 }, (_, row) => `row ${40 * page + row}`),
	);
	const { body, view, mounted, created } = transcript(groups);
	renderLayoutFrame(view, 16, 4, () => {});
	view.scrollToStart();
	renderLayoutFrame(view, 16, 4, () => {});
	assert.equal(view.scrollBy(300), 0);
	assert.equal(view.scrollTop, 300);
	assert.equal(view.isFollowingEnd, false);
	assert.ok(mounted.size <= 3);
	body.addChild(new Text("live", 0, 0));
	const frame = renderLayoutFrame(view, 16, 4, () => {});
	assert.equal(frame.lines[0].trimEnd(), "row 300");
	assert.equal(view.isFollowingEnd, false);
	assert.equal(created.filter((page) => page === 9).length, 1);
});

it("pagedDocument_explicitEndWithoutFollow_measuresTheColdTailOnce", () => {
	const { body, document, created } = transcript(
		Array.from({ length: 3 }, (_, page) => Array.from({ length: 40 }, (_, row) => `row ${40 * page + row}`)),
	);
	const view = new ScrollView(document);
	const first = renderLayoutFrame(view, 16, 4, () => {});
	assert.deepEqual(created, [0, 1]);
	view.scrollToEnd();
	const end = renderLayoutFrame(view, 16, 4, () => {}, first.renderCache);
	assert.equal(view.scrollTop, 116);
	assert.equal(end.lines[3].trimEnd(), "row 119");
	assert.equal(view.isFollowingEnd, false);
	view.scrollToEnd();
	body.addChild(new Text("live", 0, 0));
	const appended = renderLayoutFrame(view, 16, 4, () => {});
	assert.deepEqual(appended.lines, end.lines);
	assert.deepEqual(created, [0, 1, 2]);
});

function assertMeasuredEndBeforeAppend(move: "pending" | "painted") {
	const rows = ["0", "1", "2", "3", "4", "5", "6"];
	const { document, body } = transcript([rows]);
	const ordinary = new Container();
	ordinary.addChild(new Text(rows.join("\n"), 0, 0));
	for (const source of [ordinary, document]) {
		const content = source === ordinary ? ordinary : body;
		const view = new ScrollView(source, { follow: "none" });
		const paint = () => renderLayoutFrame(view, 12, 3, () => {}).lines.map((line) => line.trimEnd());
		assert.deepEqual(paint(), ["0", "1", "2"]);
		view.scrollBy(4);
		if (move === "painted") assert.deepEqual(paint(), ["4", "5", "6"]);
		view.scrollToEnd();
		content.addChild(new Text("live", 0, 0));
		assert.deepEqual(paint(), ["4", "5", "6"]);
		assert.equal(view.scrollTop, 4);
		assert.equal(view.isFollowingEnd, false);
	}
}

it("pagedDocument_endAfterPendingMeasuredMove_staysPutOnAppend", () => {
	assertMeasuredEndBeforeAppend("pending");
});

it("pagedDocument_endAfterPaintedMeasuredMove_staysPutOnAppend", () => {
	assertMeasuredEndBeforeAppend("painted");
});

function assertExplicitEnd(reset: "none" | "beforeEnd" | "beforePaint") {
	const { document } = transcript(
		Array.from({ length: 3 }, (_, page) => Array.from({ length: 40 }, (_, row) => `row ${40 * page + row}`)),
	);
	const view = new ScrollView(document);
	renderLayoutFrame(view, 16, 4, () => {});
	if (reset !== "beforePaint") view.scrollBy(93);
	if (reset === "beforeEnd") document.resetLayout();
	view.scrollToEnd();
	if (reset === "beforePaint") document.resetLayout();
	const end = renderLayoutFrame(view, 16, 4, () => {});
	assert.equal(view.scrollTop, 116);
	assert.equal(end.lines[3].trimEnd(), "row 119");
	assert.equal(view.isFollowingEnd, false);
}

it("pagedDocument_pendingEstimatedMaximum_honorsExplicitEndWithoutFollowing", () => {
	assertExplicitEnd("none");
});

it("pagedDocument_resetAtEstimatedMaximum_honorsExplicitEndWithoutFollowing", () => {
	assertExplicitEnd("beforeEnd");
});

it("pagedDocument_resetBeforePaint_honorsExplicitEndWithoutFollowing", () => {
	assertExplicitEnd("beforePaint");
});

it("pagedDocument_endThenResetBeforePaint_movesUpFromEnd", () => {
	const { document } = transcript([["0", "1", "2", "3", "4", "5", "6"]]);
	const view = new ScrollView(document);
	renderLayoutFrame(view, 12, 3, () => {});
	view.scrollToEnd();
	document.resetLayout();
	assert.equal(view.scrollBy(-1), 0);
	assert.equal(view.scrollTop, 3);
	const frame = renderLayoutFrame(view, 12, 3, () => {});
	assert.equal(frame.lines[0].trimEnd(), "3");
	assert.equal(view.scrollTop, 3);
});

it("pagedDocument_endAfterPendingPrompt_matchesOrdinaryScrollOnAppend", () => {
	for (const follow of ["none", "end"] as const) {
		const groups = [
			["prompt", "b", "c"],
			["d", "e", "f"],
		];
		const { document, body } = transcript(groups);
		const ordinary = new Container();
		ordinary.addChild(new Text(groups.flat().join("\n"), 0, 0));
		const render = (view: ScrollView, content: Container) => {
			renderLayoutFrame(view, 12, 2, () => {});
			view.scrollToEnd();
			renderLayoutFrame(view, 12, 2, () => {});
			if (content === ordinary) view.scrollTo(0);
			else view.scrollToMatchingPageRow(-1, /prompt/);
			view.scrollToEnd();
			content.addChild(new Text("live", 0, 0));
			return renderLayoutFrame(view, 12, 2, () => {}).lines;
		};
		assert.deepEqual(
			render(new ScrollView(document, { follow }), body),
			render(new ScrollView(ordinary, { follow }), ordinary),
		);
	}
});

it("pagedDocument_nextPromptAtEndThenAppendBeforePaint_keepsFollowing", () => {
	const { body, view } = transcript([["a", "b", "prompt"]]);
	const paint = () => renderLayoutFrame(view, 12, 2, () => {}).lines.map((line) => line.trimEnd());
	assert.deepEqual(paint(), ["b", "prompt"]);
	view.scrollToMatchingPageRow(1, /prompt/);
	body.addChild(new Text("x\ny", 0, 0));
	assert.deepEqual(paint(), ["x", "y"]);
	assert.equal(view.isFollowingEnd, true);
});

it("pagedDocument_scrollbarBottom_reachesTheMeasuredEndWithoutFollowing", () => {
	const { document, created } = transcript(
		Array.from({ length: 3 }, (_, page) => Array.from({ length: 40 }, (_, row) => `row ${40 * page + row}`)),
	);
	const view = new ScrollView(document, { scrollbar: "always" });
	const terminal = new VirtualTerminal(16, 4);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		assert.deepEqual(created, [0, 1]);
		terminal.sendInput("\x1b[<0;16;1M");
		terminal.sendInput("\x1b[<32;16;2M");
		assert.equal(view.scrollTop, 47);
		terminal.sendInput("\x1b[<32;16;4M");
		terminal.sendInput("\x1b[<0;16;4m");
		tui.renderNow();
		assert.equal(view.scrollTop, 116);
		assert.match(tui.getScreenLines()[3], /row 119/);
		assert.equal(view.isFollowingEnd, false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_scrollDuringResize_anchorsTheDestinationOnTheReturnResize", () => {
	const { view } = transcript([Array.from({ length: 10 }, (_, row) => `row ${row}`)]);
	renderLayoutFrame(view, 16, 3, () => {});
	view.scrollBy(-2);
	for (const width of [12, 16]) {
		const frame = renderLayoutFrame(view, width, 3, () => {});
		assert.equal(frame.lines[0].trimEnd(), "row 5");
		assert.equal(view.isFollowingEnd, false);
	}
});

for (const scenario of ["repeatedColdPrompts", "resetBetweenColdPrompts"]) {
	it(`pagedDocument_${scenario}_reflowOnlyTheFinalDestinationAtLayout`, () => {
		const { document, view, mounted, peak } = transcript(
			Array.from({ length: 12 }, (_, i) => ["abcdefghi jklmnopqr stuvwxyza", `prompt ${i}`, "after"]),
		);
		const end = renderLayoutFrame(view, 10, 2, () => {});
		assert.equal(end.lines[0].trimEnd(), "prompt 11");
		for (let i = 0; i < 9; i++) {
			if (scenario === "resetBetweenColdPrompts" && i > 0) document.resetLayout();
			view.scrollToMatchingPageRow(-1, /prompt/);
		}
		assert.ok(peak() <= 3, `peak before paint: ${peak()}`);
		assert.equal(mounted.size, 2);
		const wide = renderLayoutFrame(view, 40, 2, () => {}, end.renderCache);
		assert.equal(wide.lines[0].trimEnd(), "prompt 2");
		assert.equal(mounted.size, 3);
		assert.ok(peak() <= 5);
	});
}

for (const timing of ["pending", "painted"]) {
	it(`pagedDocument_${timing}NextThenPreviousPrompt_startsAtClampedTail`, () => {
		const { document } = transcript([["prompt A", "b", "prompt B", "c", "prompt C"]]);
		const view = new ScrollView(document);
		const top = () => renderLayoutFrame(view, 16, 3, () => {}).lines[0].trimEnd();
		assert.equal(top(), "prompt A");
		view.scrollTo(2);
		assert.equal(top(), "prompt B");
		view.scrollToMatchingPageRow(1, /prompt/);
		if (timing === "painted") assert.equal(top(), "prompt B");
		view.scrollToMatchingPageRow(-1, /prompt/);
		assert.equal(top(), "prompt A");
		assert.equal(view.scrollTop, 0);
	});

	for (const { move, direction, expected } of [
		{ move: "Absolute", direction: -1, expected: "prompt 2" },
		{ move: "Absolute", direction: 1, expected: "prompt 4" },
		{ move: "End", direction: -1, expected: "prompt 2" },
		{ move: "End", direction: 1, expected: "middle 4" },
	] as const) {
		const jump = direction < 0 ? "Previous" : "Next";
		it(`pagedDocument_${timing}${move}Then${jump}Prompt_startsAtMeasuredRow`, () => {
			const groups = Array.from({ length: 5 }, (_, i) => [`page ${i}`, `middle ${i}`, `end ${i}`]);
			groups[0][0] = "prompt 0";
			groups[2][0] = "prompt 2";
			if (direction > 0) {
				groups[3][0] = "prompt 3";
				groups[4][0] = "prompt 4";
			}
			const { document, created, mounted } = transcript(groups);
			const view = new ScrollView(document);
			const top = () => renderLayoutFrame(view, 16, 2, () => {}).lines[0].trimEnd();
			assert.equal(top(), "prompt 0");
			assert.deepEqual(created, [0, 1]);
			if (move === "Absolute") view.scrollTo(10);
			else view.scrollToEnd();
			if (timing === "painted") assert.equal(top(), move === "Absolute" ? "middle 3" : "middle 4");
			view.scrollToMatchingPageRow(direction, /prompt/);
			assert.equal(top(), expected);
			if (move === "Absolute") assert.equal(view.scrollTop, direction < 0 ? 6 : 12);
			assert.ok(mounted.size <= 3);
		});
	}
}

it("pagedDocument_absoluteThen6ColdPrompts_boundsMountsBeforePaint", () => {
	const { document, mounted, peak } = transcript(Array.from({ length: 12 }, (_, i) => [`prompt ${i}`, "b", "c"]));
	const view = new ScrollView(document);
	renderLayoutFrame(view, 16, 2, () => {});
	view.scrollTo(10);
	for (let i = 0; i < 6; i++) view.scrollToMatchingPageRow(1, /prompt/);
	assert.ok(peak() <= 5, `peak before paint: ${peak()}`);
	assert.ok(mounted.size <= 4);
	assert.equal(renderLayoutFrame(view, 16, 2, () => {}).lines[0].trimEnd(), "prompt 9");
	assert.ok(mounted.size <= 3);
});

it("pagedDocument_promptThenLineBeforeLayout_movesFromThePromptInBothDirections", () => {
	const { view } = transcript([
		["first", "before"],
		["prompt", "after"],
		["last", "end"],
	]);
	const end = renderLayoutFrame(view, 16, 2, () => {});
	view.scrollToMatchingPageRow(-1, /prompt/);
	assert.equal(view.scrollBy(1), 0);
	const after = renderLayoutFrame(view, 16, 2, () => {}, end.renderCache);
	assert.equal(after.lines[0].trimEnd(), "after");
	assert.equal(view.isFollowingEnd, false);
	view.scrollToStart();
	const first = renderLayoutFrame(view, 16, 2, () => {}, after.renderCache);
	view.scrollToMatchingPageRow(1, /prompt/);
	assert.equal(view.scrollBy(-1), 0);
	const before = renderLayoutFrame(view, 16, 2, () => {}, first.renderCache);
	assert.equal(before.lines[0].trimEnd(), "before");
});

it("pagedDocument_chainedWheel_consumesEachLineOnceDespiteInaccurateEstimates", () => {
	for (const estimate of [1, 100]) {
		const groups = Array.from({ length: 4 }, (_, page) =>
			Array.from({ length: 10 }, (_, row) => `row ${10 * page + row}`),
		);
		const { document } = transcript(groups, false, estimate);
		const secondary = new ScrollView(document);
		const primary = new ScrollView(new Text(groups.flat().join("\n"), 0, 0), { primary: true });
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, false, undefined, { wheelScrollLines: estimate === 1 ? 20 : 40 });
		tui.setLayoutRoot(
			new VStack([
				{ component: primary, basis: 3 },
				{ component: secondary, basis: 3 },
			]),
		);
		tui.start();
		try {
			tui.renderNow();
			if (estimate === 1) {
				terminal.sendInput("\x1b[<65;1;4M");
				assert.equal(primary.scrollTop, 0);
				tui.renderNow();
				assert.equal(secondary.scrollTop, 20);
			}
			terminal.sendInput("\x1b[<65;1;4M");
			assert.equal(primary.scrollTop, 3);
			assert.equal(secondary.scrollTop, 37);
			tui.renderNow();
			assert.equal(secondary.scrollTop, 37);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	}
});

it("pagedDocument_firstPageAppend_preservesTheExistingOrdinaryRowAndSelection", async () => {
	const { body, view, terminal, tui, copied } = selectionTranscript([], 16);
	body.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
	terminal.resize(16, 2);
	tui.start();
	try {
		tui.renderNow();
		view.scrollBy(-1);
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;3;1m");
		tui.renderNow();
		const before = tui.getScreenLines();
		body.addChild(new ScrollPage(2, () => new VStack([new Text("five\nsix", 0, 0)])));
		tui.renderNow();
		assert.equal(view.scrollTop, 1);
		assert.deepEqual(tui.getScreenLines(), before);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "two");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_ordinaryPrefixBecomesPage_keepsSelectionOnSurvivingSource", async () => {
	const { body, terminal, tui, copied } = selectionTranscript([["history"]]);
	body.addChild(new Text("one", 0, 0));
	body.addChild(new Text("two", 0, 0));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<0;3;3m");
		tui.renderNow();
		const before = tui.getScreenLines();
		body.children[1] = new ScrollPage(1, () => new VStack([new Text("one", 0, 0)]));
		tui.renderNow();
		assert.deepEqual(tui.getScreenLines(), before);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "two");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_firstPrefixPagedDuringResize_keepsTheOrdinaryTopRow", () => {
	const { body, view } = transcript([]);
	const prefix = new Text("abcdefghi jklmnopqr stuvwxyza", 0, 0);
	body.addChild(prefix);
	body.addChild(new Text("two\nthree\nfour\nfive", 0, 0));
	renderLayoutFrame(view, 10, 2, () => {});
	view.scrollTo(3);
	const narrow = renderLayoutFrame(view, 10, 2, () => {});
	assert.equal(narrow.lines[0].trimEnd(), "two");
	body.children[0] = new ScrollPage(3, () => new VStack([prefix]));
	const wide = renderLayoutFrame(view, 40, 2, () => {});
	assert.equal(wide.lines[0].trimEnd(), "two");
});

for (const scenario of ["pendingPrompt", "stationaryViewport"]) {
	it(`pagedDocument_${scenario}AfterLastPageRemoval_keepsTheOrdinaryRow`, () => {
		const { body, view } = transcript([["history"]]);
		body.addChild(new Text("prompt\nb\nc\nd\ne", 0, 0));
		const end = renderLayoutFrame(view, 12, 2, () => {});
		assert.equal(end.lines[0].trimEnd(), "d");
		if (scenario === "pendingPrompt") {
			view.scrollToMatchingPageRow(-1, /prompt/);
		} else {
			view.scrollTo(2);
			const before = renderLayoutFrame(view, 12, 2, () => {});
			assert.equal(before.lines[0].trimEnd(), "b");
		}
		body.removeChild(body.children[0]);
		const after = renderLayoutFrame(view, 12, 2, () => {});
		assert.equal(after.lines[0].trimEnd(), scenario === "pendingPrompt" ? "prompt" : "b");
	});
}

it("pagedDocument_fractionalAndNonfiniteEstimates_keepRowsIntegral", () => {
	for (const estimate of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
		const groups = Array.from({ length: 3 }, (_, page) => [`page ${page}`, "a", "b", "c"]);
		const { view, created } = transcript(groups, true, estimate);
		const frame = renderLayoutFrame(view, 16, 3, () => {});
		assert.deepEqual(created, [2, 1]);
		assert.equal(view.scrollTop, 6);
		assert.deepEqual(
			frame.lines.map((line) => line.trimEnd()),
			["a", "b", "c"],
		);
	}
});

it("pagedDocument_reachingEndBeforeAppend_followsNewOutput", () => {
	const { body, view } = transcript([["a", "b", "c", "d"]]);
	renderLayoutFrame(view, 12, 3, () => {});
	view.scrollBy(-1);
	renderLayoutFrame(view, 12, 3, () => {});
	view.scrollBy(1);
	for (const line of ["live", "next"]) {
		body.addChild(new Text(line, 0, 0));
		const frame = renderLayoutFrame(view, 12, 3, () => {});
		assert.equal(frame.lines[2].trimEnd(), line);
		assert.equal(view.isFollowingEnd, true);
	}
});

it("pagedDocument_nonFollowingHeaderAndEmptyEstimate_beginAtTheFirstRow", () => {
	const body = new Container();
	body.addChild(new ScrollPage(0, () => new VStack([new Text("history", 0, 0)])));
	body.addChild(new Text("tail", 0, 0));
	const view = new ScrollView(new PagedDocument([new Text("header", 0, 0)], body));
	const frame = renderLayoutFrame(view, 12, 2, () => {});
	assert.deepEqual(
		frame.lines.map((line) => line.trimEnd()),
		["header", "history"],
	);
	assert.equal(view.scrollTop, 0);
});

it("pagedDocument_reflowRemeasuresEvictedEmptyPages_duringReuse", () => {
	const body = new Container();
	body.addChild(
		new ScrollPage(0, () => new VStack([{ render: (width) => (width > 10 ? ["wide"] : []), invalidate() {} }])),
	);
	for (let i = 0; i < 6; i++) body.addChild(new ScrollPage(1, () => new VStack([new Text(`row ${i}`, 0, 0)])));
	const view = new ScrollView(new PagedDocument([], body), { follow: "end" });
	renderLayoutFrame(view, 10, 2, () => {});
	view.scrollToStart();
	renderLayoutFrame(view, 10, 2, () => {});
	view.scrollToEnd();
	renderLayoutFrame(view, 10, 2, () => {});
	const wide = renderLayoutFrame(view, 20, 2, () => {});
	view.scrollToStart();
	const start = renderLayoutFrame(view, 20, 2, () => {}, wide.renderCache);
	assert.equal(start.lines[0], "wide");
});

for (const timing of ["pending", "painted"]) {
	for (const { move, navigate } of [
		{ move: "LineScroll", navigate: (view: ScrollView) => view.scrollBy(1) },
		{ move: "NextPrompt", navigate: (view: ScrollView) => view.scrollToMatchingPageRow(1, /row/) },
	]) {
		it(`pagedDocument_${timing}StartThen${move}AfterEmptyPageFills_startsAtFilledPage`, () => {
			const rows = Array.from({ length: 6 }, (_, i) => [`row ${i}`]);
			const { body, view } = transcript(rows, true, 1);
			const first = { render: (width: number) => (width > 10 ? ["wide"] : []), invalidate() {} };
			body.children.unshift(new ScrollPage(1, () => new VStack([first])));
			const top = (width: number) => renderLayoutFrame(view, width, 2, () => {}).lines[0].trimEnd();
			assert.equal(top(10), "row 4");
			view.scrollToStart();
			assert.equal(top(10), "row 0");
			view.scrollToEnd();
			assert.equal(top(10), "row 4");
			assert.equal(top(20), "row 4");
			view.scrollToStart();
			if (timing === "painted") assert.equal(top(20), "wide");
			navigate(view);
			assert.equal(top(20), "row 0");
			assert.equal(view.scrollTop, 1);
		});
	}
}

it("pagedDocument_pendingPrompt_survivesAnAppendButNotAnAbsoluteScroll", () => {
	const groups = Array.from({ length: 8 }, (_, i) => [`page ${i}`, "b", "c"]);
	groups[2][0] = "\x1b]133;A\x07older prompt";
	const { body, view } = transcript(groups);
	const terminal = new VirtualTerminal(30, 3);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[1;6A");
		body.addChild(new Text("live", 0, 0));
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /older prompt/);
		for (const navigate of [() => view.scrollToStart(), () => view.scrollTo(0)]) {
			tui.scrollToBottom();
			tui.renderNow();
			terminal.sendInput("\x1b[1;6A");
			navigate();
			tui.renderNow();
			assert.match(tui.getScreenLines()[0], /page 0/);
		}
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

function keyedItem(key: string) {
	const item = new Container();
	item.addChild(new Text(`${key.startsWith("prompt") ? "same prompt" : "message"}\n${key}`, 0, 0));
	return item;
}

function keyedPage(keys: string[], created: string[], createRoot = () => new Container()) {
	class KeyedPage extends ScrollPage {
		override getItemKey(childIndex: number): string | undefined {
			return this.isMounted ? keys[childIndex] : undefined;
		}

		override mayContainItemKey(key: string): boolean {
			return keys.includes(key);
		}
	}
	return new KeyedPage(keys.length * 2, () => {
		created.push(keys[0]);
		const content = createRoot();
		for (const key of keys) content.addChild(keyedItem(key));
		return content;
	});
}

function addPromptPage(body: Container, document: PagedDocument, ordinaryKey: string) {
	body.addChild(keyedPage(["prompt 1"], []));
	body.addChild(new Text("b\nc\nd\ne", 0, 0));
	const prompt = keyedItem("prompt 1");
	document.getItemKey = (child) => (child === prompt ? ordinaryKey : undefined);
	return () => {
		body.children[0] = prompt;
	};
}

function assertJumpAfterPageRemoval(key: string, expectedTop: string) {
	const { body, document, view } = transcript([]);
	const replacePage = addPromptPage(body, document, key);
	const top = () => renderLayoutFrame(view, 20, 3, () => {}).lines[0].trimEnd();
	assert.equal(top(), "c");
	view.scrollToMatchingPageRow(-1, /same prompt/);
	replacePage();
	assert.equal(top(), expectedTop);
}

it("pagedDocument_promptBecomesOrdinary_keepsPendingJump", () => {
	assertJumpAfterPageRemoval("prompt 1", "same prompt");
});

it("pagedDocument_ordinaryPromptWithDifferentKey_cancelsPendingJump", () => {
	assertJumpAfterPageRemoval("prompt 2", "c");
});

function separatePromptRows() {
	const { body, view } = transcript([]);
	const rows = ["prefix", "prompt", "after", "b", "c", "d", "e"].map((row) => new Text(row, 0, 0));
	const page = new ScrollPage(rows.length, () => {
		const root = new Container();
		root.children = rows;
		return root;
	});
	body.addChild(page);
	const top = (width = 12, height = 2) => renderLayoutFrame(view, width, height, () => {}).lines[0].trimEnd();
	assert.equal(top(), "d");
	return { page, rows, view, top };
}

it("pagedDocument_promptRemovedBeforeExplicitUnmount_cancelsPendingJump", () => {
	const { page, rows, view, top } = separatePromptRows();
	view.scrollToMatchingPageRow(-1, /prompt/);
	assert.equal(view.isFollowingEnd, false);
	page.mount().removeChild(rows[1]);
	page.unmount();
	page.mount();
	assert.equal(top(), "d");
});

it("pagedDocument_predecessorRemovedBeforeExplicitUnmount_keepsStationaryReadingPosition", () => {
	const { page, rows, view, top } = separatePromptRows();
	view.scrollTo(1);
	assert.equal(top(), "prompt");
	page.mount().removeChild(rows[0]);
	page.unmount();
	page.mount();
	assert.equal(top(), "prompt");
	assert.equal(view.scrollTop, 0);
});

it("pagedDocument_predecessorRemovedWhileClamped_restoresSurvivingRowAfterRemount", () => {
	const { page, rows, view, top } = separatePromptRows();
	view.scrollTo(2);
	assert.equal(top(), "after");
	assert.equal(top(20, 7), "prefix");
	page.mount().removeChild(rows[1]);
	page.unmount();
	page.mount();
	assert.equal(top(), "after");
	assert.equal(view.scrollTop, 1);
});

it("pagedDocument_promptLineRemovedFromSurvivingText_cancelsPendingJump", () => {
	const { body, view } = transcript([["prefix", "prompt", "after", "b", "c", "d", "e"]]);
	const top = () => renderLayoutFrame(view, 12, 2, () => {}).lines[0].trimEnd();
	assert.equal(top(), "d");
	const page = body.children[0];
	assert.ok(page instanceof ScrollPage);
	const text = page.children[0];
	assert.ok(text instanceof Text);
	view.scrollToMatchingPageRow(-1, /prompt/);
	assert.equal(view.isFollowingEnd, false);
	text.setText("prefix\nafter\nb\nc\nd\ne");
	assert.equal(top(), "d");
});

async function assertSelectionAfterPageRemoval(key: string, expected: string) {
	const { body, document, view, terminal, tui, copied } = selectionTranscript([]);
	const replacePage = addPromptPage(body, document, key);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;11;1m");
		tui.renderNow();
		assert.ok(tui.getScreenLines()[0].includes("\x1b[7msame prompt\x1b[27m"));
		replacePage();
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), expected !== "");
		assert.equal(copied(), expected);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_promptBecomesOrdinary_keepsSelection", () => {
	return assertSelectionAfterPageRemoval("prompt 1", "same prompt");
});

it("pagedDocument_ordinaryPromptWithDifferentKey_cancelsSelection", () => {
	return assertSelectionAfterPageRemoval("prompt 2", "");
});

it("pagedDocument_stackRoot_rejectsOnlyKeyedPages", () => {
	const keyed = keyedPage(["prompt 1"], [], () => new VStack());
	assert.throws(() => keyed.mount(), /Container/);
	const unkeyed = new ScrollPage(1, () => new VStack([new Text("one", 0, 0)]));
	assert.equal(unkeyed.render(12)[0].trimEnd(), "one");
});

it("pagedDocument_pendingColdJumpAfterRegrouping_findsOnlyTheSurvivingPrompt", () => {
	for (const change of ["regroup", "withoutLookupHint", "reset", "remove"]) {
		const { body, view, document } = transcript([]);
		const created: string[] = [];
		const tail = Array.from({ length: 20 }, (_, i) => `tail ${i}`);
		for (const key of ["prompt 1", "prompt 2", ...tail]) body.addChild(keyedPage([key], created));
		renderLayoutFrame(view, 16, 2, () => {});
		view.scrollToMatchingPageRow(-1, /same prompt/);
		created.length = 0;
		if (change === "reset" || change === "remove") {
			for (const page of body.children) if (page instanceof ScrollPage) page.unmount();
			document.resetLayout();
		}
		body.clear();
		const isRemoved = change === "remove";
		const pair: ScrollPage = keyedPage(["before", "prompt 1", isRemoved ? "prompt 3" : "prompt 2"], created);
		if (change === "withoutLookupHint") pair.mayContainItemKey = undefined;
		body.addChild(pair);
		for (const key of tail) body.addChild(keyedPage([key], created));
		body.addChild(new Text("live", 0, 0));
		const frame = renderLayoutFrame(view, 16, 2, () => {});
		assert.equal(frame.lines[1].trimEnd(), isRemoved ? "tail 19" : "prompt 2");
		assert.equal(pair.isMounted, !isRemoved);
		assert.ok(created.length <= 3);
	}
});

it("pagedDocument_customContainerGaps_renderTheSameWhenCopiedCold", () => {
	const body = new Container();
	const first = new ScrollPage(3, () => new VStack([new Text("a", 0, 0), new Text("b", 0, 0)], { gap: 1 }));
	body.addChild(first);
	for (let i = 0; i < 5; i++) body.addChild(new ScrollPage(3, () => new VStack([new Text("x\ny\nz", 0, 0)])));
	const document = new PagedDocument([], body);
	const view = new ScrollView(document);
	const start = renderLayoutFrame(view, 20, 3, () => {});
	assert.deepEqual(
		start.lines.map((line) => line.trimEnd()),
		["a", "", "b"],
	);
	view.scrollToEnd();
	renderLayoutFrame(view, 20, 3, () => {});
	assert.equal(first.children.length, 0);
	const copied: string[] = [];
	document.visitRows(0, 2, (line) => copied.push(line));
	assert.deepEqual(copied, start.lines);
	assert.equal(first.children.length, 0);
});

for (const source of ["ordinary", "paged"]) {
	it(`pagedDocument_${source}NestedStacks_doNotRestoreClippedRows`, () => {
		const lines = new Container();
		lines.addChild(new Text("a\nb", 0, 0));
		const root = new Container();
		root.addChild(new VStack([{ component: new VStack([lines]), basis: 1 }, new Text("c", 0, 0)]));
		const { body, view } = transcript([]);
		body.addChild(new ScrollPage(2, () => root));
		const output = source === "ordinary" ? root.render(12) : renderLayoutFrame(view, 12, 2, () => {}).lines;
		assert.deepEqual(
			output.map((line) => line.trimEnd()),
			["a", "c"],
		);
	});
}

it("pagedDocument_nonpagedLayoutProtocol_doesNotRequirePageSupport", () => {
	const child = new Text("first\nsecond", 0, 0);
	const root: LayoutComponent = {
		render: (width) => child.render(width),
		invalidate: () => child.invalidate(),
		[LAYOUT_NODE]: () => ({
			type: "scroll",
			component: child,
			state: {
				scrollTop: 1,
				primary: true,
				overscroll: "chain",
				viewportHeight: 1,
				getContentWidth: (width) => width,
				updateLayout() {},
			},
		}),
	};
	const frame = renderLayoutFrame(root, 20, 1, () => {});
	assert.equal(frame.lines[0].trimEnd(), "second");
});

function selectionTranscript(
	groups = Array.from({ length: 4 }, (_, i) => [`page ${i}`, `middle ${i}`, `end ${i}`]),
	width = 20,
	estimate = 4,
) {
	const pages = transcript(groups, true, estimate);
	const terminal = new VirtualTerminal(width, 3);
	let copied = "";
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => {
			copied = text;
			return true;
		},
	});
	tui.setLayoutRoot(pages.view);
	return { ...pages, tui, terminal, copied: () => copied };
}

const reflowGroups = [
	["abcdefghi jklmnopqr stuvwxyza", "prompt 0", "after"],
	...Array.from({ length: 8 }, (_, i) => [`page ${i + 1}`, "middle", "last"]),
];

it("pagedDocument_appendAfterResizeClamp_keepsTheDisplayedTop", () => {
	const { view, body } = transcript([["a", "b", "c", reflowGroups[0][0]]]);
	const top = (width: number) => renderLayoutFrame(view, width, 4, () => {}).lines[0].trimEnd();
	top(10);
	view.scrollTo(1);
	assert.equal(top(10), "b");
	assert.equal(top(40), "a");
	assert.equal(top(10), "b");
	assert.equal(top(40), "a");
	body.addChild(new Text("live", 0, 0));
	assert.equal(top(40), "a");
	assert.equal(view.isFollowingEnd, false);
});

it("pagedDocument_resetThenResize_keepsThePromptAtTheTop", () => {
	const { document, view } = transcript(reflowGroups, true, 4);
	renderLayoutFrame(view, 10, 3, () => {});
	view.scrollTo(3);
	for (const width of [10, 40, 10]) {
		const frame = renderLayoutFrame(view, width, 3, () => {});
		assert.equal(frame.lines[0].trimEnd(), "prompt 0");
		document.resetLayout();
	}
});

it("pagedDocument_reflow_keepsSelectedTextAcrossEvictionAndAWidthRoundTrip", async () => {
	const { tui, terminal, view, copied, body, mounted, peak } = selectionTranscript(reflowGroups, 10);
	tui.start();
	try {
		tui.renderNow();
		view.scrollTo(3);
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /prompt 0/);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;8;1m");
		for (const width of [40, 10]) {
			terminal.resize(width, 3);
			tui.renderNow();
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "prompt 0");
			if (width === 40) {
				view.scrollToEnd();
				tui.renderNow();
				const first = body.children[0];
				assert.ok(first instanceof ScrollPage);
				assert.equal(first.isMounted, false);
			}
		}
		assert.equal(mounted.size, 2);
		assert.ok(peak() <= 5);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

for (const scenario of ["wrappedWord", "mergedRows", "evictedWord"]) {
	it(`pagedDocument_${scenario}_copiesTheReflowedSelection`, async () => {
		const { tui, terminal, view, copied, body } = selectionTranscript(reflowGroups, 10);
		tui.start();
		try {
			tui.renderNow();
			view.scrollToStart();
			tui.renderNow();
			const isMerged = scenario === "mergedRows";
			terminal.sendInput(isMerged ? "\x1b[<0;7;1M" : "\x1b[<0;1;2M");
			terminal.sendInput(isMerged ? "\x1b[<0;3;2m" : "\x1b[<0;9;2m");
			if (scenario === "evictedWord") {
				view.scrollToEnd();
				tui.renderNow();
			}
			terminal.resize(40, 3);
			tui.renderNow();
			const expected = isMerged ? "ghi jkl" : "jklmnopqr";
			if (scenario !== "evictedWord") assert.ok(tui.getScreenLines()[0].includes(`\x1b[7m${expected}\x1b[27m`));
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), expected);
			if (scenario === "evictedWord") {
				const first = body.children[0];
				assert.ok(first instanceof ScrollPage);
				assert.equal(first.isMounted, false);
			}
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

async function assertLiteralSelection(source: "ordinary" | "paged", selected: string) {
	const lines = [`abcde${selected}fghij`, "other"];
	const groups = source === "ordinary" ? [] : [lines, ...reflowGroups];
	const { tui, terminal, view, body, copied } = selectionTranscript(groups, 5);
	if (source === "ordinary") body.addChild(new Text(lines.join("\n"), 0, 0));
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[1]), selected);
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		terminal.resize(20, 3);
		tui.renderNow();
		assert.ok(tui.getScreenLines()[0].includes(`abcde\x1b[7m${selected}\x1b[27mfghij`));
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), selected);
		if (source === "ordinary") return;
		view.scrollToEnd();
		tui.renderNow();
		const first = body.children[0];
		assert.ok(first instanceof ScrollPage);
		assert.equal(first.isMounted, false);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), selected);
		assert.equal(first.isMounted, false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_ordinaryBlocksAfterWidening_selectsLiteralBlocks", () => {
	return assertLiteralSelection("ordinary", "█████");
});

it("pagedDocument_pagedBlocksAfterWidening_copiesLiteralBlocksEvenAfterEviction", () => {
	return assertLiteralSelection("paged", "█████");
});

it("pagedDocument_boxLineAfterWidening_copiesLiteralLineEvenAfterEviction", () => {
	return assertLiteralSelection("paged", "─────");
});

it("pagedDocument_selectionEndsInsideWideCharacter_copiesWholeCharacterAfterWidening", () => {
	return assertLiteralSelection("paged", "───界");
});

it("pagedDocument_literalRunExtended_keepsSelectionOnOriginalRow", async () => {
	for (const source of ["ordinary", "paged"]) {
		const { tui, terminal, body, copied } = selectionTranscript([], 5);
		const text = new Text("─────\n─────", 0, 0);
		body.addChild(source === "ordinary" ? text : new ScrollPage(2, () => new VStack([text])));
		tui.start();
		try {
			tui.renderNow();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<0;5;2m");
			tui.renderNow();
			text.setText("─────\n─────\n─ ─ ─");
			tui.renderNow();
			assertHighlight(tui.getScreenLines()[1], "─────");
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "─────", source);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	}
});

it("pagedDocument_literalMarkdownRunExtendedThenWidened_keepsOriginalSelection", async () => {
	const { tui, terminal, body, copied } = selectionTranscript([], 5);
	const paragraph = new Markdown("──────────", 0, 0, defaultMarkdownTheme);
	body.addChild(new ScrollPage(2, () => new VStack([paragraph])));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		tui.renderNow();
		assertHighlight(tui.getScreenLines()[1], "─────");
		paragraph.setText("────────── ─ ─ ─");
		terminal.resize(20, 3);
		tui.renderNow();
		assert.ok(tui.getScreenLines()[0].includes("─────\x1b[7m─────\x1b[27m ─ ─ ─"));
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "─────");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_ruleWidensAboveSelection_keepsTextBelowRule", async () => {
	const { tui, terminal, body, copied } = selectionTranscript([], 10);
	const content = new Container();
	content.addChild({ render: (width) => ["─".repeat(width), "first"], invalidate() {} });
	body.addChild(new ScrollPage(2, () => content));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		terminal.resize(20, 3);
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[0]), "─".repeat(20));
		assert.ok(tui.getScreenLines()[1].includes("\x1b[7mfirst\x1b[27m"));
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "first");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

async function assertWidenedSelection(
	state: "Mounted" | "Evicted",
	fixture: { width: number; row?: number; start: number; expected: string; suffix?: string; create: () => Component },
	wide = 20,
	drag?: { from: number; to: number; releaseAfterResize?: number; wideRow?: number },
) {
	const { width, row = 2, start, expected, create } = fixture;
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, width);
	tui.flash = () => {};
	const height = Math.max(3, drag?.releaseAfterResize === undefined ? row : row + 1);
	if (height > 3) terminal.resize(width, height);
	const page = new ScrollPage(row, () => {
		const content = new Container();
		content.addChild(create());
		return content;
	});
	body.children.unshift(page);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		assert.equal(
			stripTerminalSequences(tui.getScreenLines()[row - 1])
				.slice(start - 1)
				.trimEnd(),
			expected + (fixture.suffix ?? ""),
		);
		terminal.sendInput(`\x1b[<0;${drag?.from ?? start};${row}M`);
		if (drag) terminal.sendInput(`\x1b[<32;${drag.to};${row}M`);
		if (drag?.releaseAfterResize === undefined) {
			terminal.sendInput(`\x1b[<0;${drag?.to ?? start + expected.length - 1};${row}m`);
		}
		if (drag) {
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), expected);
			tui.renderNow();
			assertHighlight(tui.getScreenLines()[row - 1], expected);
		}
		if (state === "Evicted") {
			view.scrollToEnd();
			tui.renderNow();
		}
		assert.equal(page.isMounted, state === "Mounted");
		terminal.resize(wide, height);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), expected);
		assert.equal(page.isMounted, state === "Mounted");
		if (drag) {
			if (state === "Evicted") {
				view.scrollToStart();
				tui.renderNow();
			}
			assertHighlight(tui.getScreenLines()[(drag.wideRow ?? row) - 1], expected);
			if (drag.releaseAfterResize !== undefined) {
				terminal.sendInput(`\x1b[<0;${drag.releaseAfterResize};${row}m`);
				tui.renderNow();
				assertHighlight(tui.getScreenLines()[row - 1], expected);
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.equal(copied(), expected);
			}
		}
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

function createWrappedTwoColumnTable(wrapped: "Left" | "Right" = "Left") {
	const row = wrapped === "Left" ? "| alpha beta | XY |" : "| XY | alpha beta |";
	return new Markdown(`| A | B |\n| --- | --- |\n${row}\n\nafter`, 0, 0, defaultMarkdownTheme);
}

it("pagedDocument_clippedTableContinuation_copiesVisibleSecondColumn", async () => {
	const { tui, terminal, body, copied } = selectionTranscript([], 14);
	tui.flash = () => {};
	terminal.resize(14, 4);
	body.addChild(new ScrollPage(4, () => new VStack([{ component: createWrappedTwoColumnTable(), basis: 4 }])));
	tui.start();
	try {
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[3]), "│ alpha │ XY │");
		terminal.sendInput("\x1b[<0;11;4M");
		terminal.sendInput("\x1b[<0;12;4m");
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "XY");
		for (const width of [20, 14]) {
			terminal.resize(width, 4);
			tui.renderNow();
			const line = tui.getScreenLines()[3];
			const expected = width === 14 ? "│ alpha │ XY │" : "│ alpha beta │ XY │";
			assert.equal(stripTerminalSequences(line).trimEnd(), expected);
			assertHighlight(line, "XY");
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "XY");
		}
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

const wrappedQuote = {
	width: 7,
	start: 3,
	expected: "fghij",
	create: () => new Markdown("> abcde fghij", 0, 0, defaultMarkdownTheme),
};

it("pagedDocument_quoteMarginWidenedWhileMounted_selectsOnlyFollowingText", () => {
	return assertWidenedSelection("Mounted", wrappedQuote, 20, { from: 2, to: 7, wideRow: 1 });
});

it("pagedDocument_quoteMarginWidenedWhileEvicted_selectsOnlyFollowingText", () => {
	return assertWidenedSelection("Evicted", wrappedQuote, 20, { from: 2, to: 7, wideRow: 1 });
});

for (const fixture of [
	{
		scenario: "ruleAboveLiteral",
		width: 10,
		start: 1,
		expected: "───end",
		create: () => ({ render: (columns: number) => ["─".repeat(columns), "───end"], invalidate() {} }),
	},
	{ scenario: "wrappedQuote", ...wrappedQuote },
	{
		scenario: "literalQuoteBorder",
		width: 7,
		start: 1,
		expected: "│ fghij",
		create: () => new Text("│ abcde\n│ fghij", 0, 0),
	},
	{
		scenario: "wrappedTableSecondColumn",
		width: 14,
		row: 4,
		start: 11,
		expected: "XY",
		suffix: " │",
		create: createWrappedTwoColumnTable,
	},
	{
		scenario: "belowWrappedTwoColumnTable",
		width: 14,
		row: 8,
		start: 1,
		expected: "after",
		create: createWrappedTwoColumnTable,
	},
]) {
	for (const state of ["Mounted", "Evicted"] as const) {
		it(`pagedDocument_${fixture.scenario}WidenedWhile${state}_copiesOnlySelectedText`, () => {
			return assertWidenedSelection(state, fixture);
		});
	}
}

const listItemQuote = {
	width: 24,
	start: 5,
	expected: "delta epsilon zeta",
	create: () => new Markdown("- > alpha beta gamma delta epsilon zeta", 0, 0, defaultMarkdownTheme),
};

it("pagedDocument_listItemQuoteWidenedWhileMounted_copiesOnlySelectedText", () => {
	return assertWidenedSelection("Mounted", listItemQuote, 48);
});

it("pagedDocument_listItemQuoteWidenedWhileEvicted_copiesOnlySelectedText", () => {
	return assertWidenedSelection("Evicted", listItemQuote, 48);
});

const wrappedTable = {
	width: 9,
	row: 8,
	start: 1,
	expected: "after",
	create: () => new Markdown("| H |\n| --- |\n| alpha beta |\n\nafter", 0, 0, defaultMarkdownTheme),
};

it("pagedDocument_tableWidenedWhileMounted_keepsSelectionBelowTable", () => {
	return assertWidenedSelection("Mounted", wrappedTable);
});

it("pagedDocument_tableWidenedWhileEvicted_keepsSelectionBelowTable", () => {
	return assertWidenedSelection("Evicted", wrappedTable);
});

const boxedTable = {
	...wrappedTable,
	width: 13,
	start: 3,
	create: () => {
		const box = new Box(2, 0);
		box.addChild(wrappedTable.create());
		return box;
	},
};

const paddedCell = {
	width: 9,
	row: 4,
	start: 3,
	expected: "beta",
	suffix: "  │",
	create: () => new Markdown("| H |\n| --- |\n| beta alpha |\n\nafter", 0, 0, defaultMarkdownTheme),
};

for (const state of ["Mounted", "Evicted"] as const) {
	it(`pagedDocument_boxedTableWidenedWhile${state}_keepsSelectionBelowTable`, () => {
		return assertWidenedSelection(state, boxedTable, 24);
	});

	it(`pagedDocument_dragIntoCellPaddingWhile${state}_doesNotSelectUnwrappedWord`, () => {
		return assertWidenedSelection(state, paddedCell, 20, { from: 3, to: 8 });
	});

	it(`pagedDocument_dragFromCellPaddingWhile${state}_doesNotSelectUnwrappedWord`, () => {
		return assertWidenedSelection(state, paddedCell, 20, { from: 8, to: 3 });
	});
}

const nextCell = {
	width: 14,
	row: 4,
	start: 11,
	expected: "XY",
	suffix: " │",
	create: () => new Markdown("| A | B |\n| --- | --- |\n| beta alpha | XY |", 0, 0, defaultMarkdownTheme),
};

it("pagedDocument_cellPaddingToNextCell_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Mounted", nextCell, 20, { from: 8, to: 12 });
});

it("pagedDocument_nextCellToCellPadding_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Mounted", nextCell, 20, { from: 12, to: 8 });
});

it("pagedDocument_cellPaddingToNextCellAfterEviction_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Evicted", nextCell, 20, { from: 8, to: 12 });
});

it("pagedDocument_nextCellToCellPaddingAfterEviction_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Evicted", nextCell, 20, { from: 12, to: 8 });
});

it("pagedDocument_cellPaddingToNextCellHeldDuringResize_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Mounted", nextCell, 20, { from: 8, to: 12, releaseAfterResize: 17 });
});

it("pagedDocument_nextCellToCellPaddingHeldDuringResize_copiesOnlyNextCell", () => {
	return assertWidenedSelection("Mounted", nextCell, 20, { from: 12, to: 8, releaseAfterResize: 13 });
});

it("pagedDocument_dragFromTableSeparator_keepsDeliberatelySelectedBar", () => {
	const separator = { ...nextCell, start: 9, expected: "│ XY" };
	return assertWidenedSelection("Mounted", separator, 20, { from: 9, to: 12 });
});

it("tableSeparators_wideGlyphIn1CellColumn_tracksWrappedBorder", () => {
	const markdown = new Markdown("| H |\n| --- |\n| 界 |", 0, 0, defaultMarkdownTheme);
	const lines = markdown.render(5).map((line) => stripTerminalSequences(line).trimEnd());
	const row = lines.indexOf("│ 界");
	assert.ok(row >= 0);
	assert.equal(lines[row + 1], "│");
	assert.deepEqual(markdown[SELECTION_ROWS]?.get(row)?.generatedSeparatorColumns, [0]);
	assert.deepEqual(markdown[SELECTION_ROWS]?.get(row + 1)?.generatedSeparatorColumns, [0]);
});

it("tableSeparators_paddedQuotedTable_ignoresLiteralBarInsideCell", () => {
	const markdown = new Markdown("> | A | B |\n> | --- | --- |\n> | 界│ | x |", 1, 0, defaultMarkdownTheme);
	const lines = markdown.render(20).map((line) => stripTerminalSequences(line).trimEnd());
	const row = lines.indexOf(" │ │ 界│ │ x │");
	assert.ok(row >= 0);
	assert.deepEqual(markdown[SELECTION_ROWS]?.get(row)?.generatedSeparatorColumns, [3, 9, 13]);
});

function horizontalPair(gap = 0) {
	return new HStack(
		[
			{ component: new Text("alpha beta", 0, 0), basis: 0, grow: 1 },
			{ component: new Text("X", 0, 0), basis: 1 },
		],
		{ gap },
	);
}

async function assertAdjacentColumns(
	source: "Stack" | "Table",
	state: "Mounted" | "Evicted",
	drag: "forward" | "reverse",
) {
	const isTable = source === "Table";
	const width = isTable ? 20 : 9;
	const row = isTable ? 4 : 1;
	const height = Math.max(3, row + 1);
	const original = isTable ? "beta │ X" : "alpha   X";
	const selected = isTable ? /^beta[ \t\n]*│?[ \t\n]*X$/ : /^alpha[ \t\n]*X$/;
	const start = isTable ? 9 : 1;
	const end = start + original.length - 1;
	const [from, to] = drag === "forward" ? [start, end] : [end, start];
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, width);
	tui.flash = () => {};
	terminal.resize(width, height);
	const page = new ScrollPage(height, () =>
		isTable ? new VStack([createWrappedTwoColumnTable()]) : horizontalPair(),
	);
	body.children.unshift(page);
	const assertOriginal = async () => {
		assert.equal(highlightedSpans(tui.getScreenLines()[row - 1]).join(""), original);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), original);
	};
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		terminal.sendInput(`\x1b[<0;${from};${row}M`);
		terminal.sendInput(`\x1b[<32;${to};${row}M`);
		terminal.sendInput(`\x1b[<0;${to};${row}m`);
		tui.renderNow();
		await assertOriginal();
		if (state === "Evicted") {
			view.scrollToEnd();
			tui.renderNow();
		}
		assert.equal(page.isMounted, state === "Mounted");
		terminal.resize(isTable ? 14 : 21, height);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.match(copied(), selected);
		assert.equal(page.isMounted, state === "Mounted");
		if (state === "Evicted") {
			view.scrollToStart();
			tui.renderNow();
		}
		const lines = tui.getScreenLines();
		const first = highlightedSpans(lines[row - 1]).join("");
		if (isTable) {
			assert.equal(stripTerminalSequences(lines[row - 1]), "│ alpha │ XY │");
			assert.match(first, /X$/);
			assert.match(highlightedSpans(lines[row]).join("") + first, selected);
		} else {
			assert.match(stripTerminalSequences(lines[0]), /^alpha beta +X$/);
			assert.match(first, selected);
		}
		terminal.resize(width, height);
		tui.renderNow();
		await assertOriginal();
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

for (const source of ["Stack", "Table"] as const) {
	for (const state of ["Mounted", "Evicted"] as const) {
		for (const drag of ["forward", "reverse"] as const) {
			it(`pagedDocument_${drag}${source}DragAcrossColumnsWhile${state}_keepsSelectedPartsOnReflow`, () => {
				return assertAdjacentColumns(source, state, drag);
			});
		}
	}
}

async function assertStackBoundarySelection(
	outside: "Before" | "After",
	state: "Mounted" | "Evicted",
	drag: "forward" | "reverse",
	stack: "Stack" | "PaddedStack",
) {
	const padding = stack === "PaddedStack" ? 1 : 0;
	const margin = " ".repeat(padding);
	const width = 9 + 2 * padding;
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, width);
	tui.flash = () => {};
	const page = new ScrollPage(2, () => {
		if (!padding) return horizontalPair();
		const root = new Container();
		const box = new Box(padding, 0);
		box.addChild(horizontalPair());
		root.addChild(box);
		return root;
	});
	const entering = outside === "Before";
	if (entering) body.children.unshift(new Text("before", 0, 0), page);
	else body.children.unshift(page, new Text("after", 0, 0));
	const [start, end] = entering ? ["1;1", `${9 + padding};2`] : [`${9 + padding};1`, "5;3"];
	const [from, to] = drag === "forward" ? [start, end] : [end, start];
	const highlighted = () => tui.getScreenLines().map((line) => highlightedSpans(line).join("").trimEnd());
	const assertNarrow = async () => {
		const expected = entering ? ["before", `${margin}alpha   X`, ""] : ["X", `${margin}beta`, "after"];
		assert.deepEqual(highlighted(), expected);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), entering ? `before\n${margin}alpha   X` : `X\n${margin}beta\nafter`);
	};
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		terminal.sendInput(`\x1b[<0;${from}M`);
		terminal.sendInput(`\x1b[<32;${to}M`);
		terminal.sendInput(`\x1b[<0;${to}m`);
		tui.renderNow();
		await assertNarrow();
		if (state === "Evicted") {
			view.scrollToEnd();
			tui.renderNow();
		}
		assert.equal(page.isMounted, state === "Mounted");
		terminal.resize(21 + 2 * padding, 3);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		if (entering) assert.match(copied(), padding ? /^before\n alpha\s*X$/ : /^before\nalpha\s*X$/);
		else assert.match(copied(), /^X\s*beta\nafter$/);
		assert.equal(page.isMounted, state === "Mounted");
		if (state === "Evicted") {
			view.scrollToStart();
			tui.renderNow();
		}
		const lines = highlighted();
		const wide = stripTerminalSequences(tui.getScreenLines()[entering ? 1 : 0]);
		assert.match(wide, padding ? /^ alpha beta +X *$/ : /^alpha beta +X$/);
		const selected = lines[entering ? 1 : 0];
		assert.match(padding ? selected.trimStart() : selected, entering ? /^alpha *X$/ : /^beta *X$/);
		assert.equal(lines[entering ? 0 : 1], entering ? "before" : "after");
		assert.equal(lines[2], "");
		terminal.resize(width, 3);
		tui.renderNow();
		await assertNarrow();
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

for (const outside of ["Before", "After"] as const) {
	for (const state of ["Mounted", "Evicted"] as const) {
		for (const drag of ["forward", "reverse"] as const) {
			for (const stack of ["Stack", "PaddedStack"] as const) {
				it(`pagedDocument_${drag}DragAcrossRow${outside}${stack}While${state}_keepsSelectedPartsOnReflow`, () => {
					return assertStackBoundarySelection(outside, state, drag, stack);
				});
			}
		}
	}
}

for (const state of ["Mounted", "Evicted"] as const) {
	for (const drag of ["forward", "reverse"] as const) {
		it(`pagedDocument_${drag}ContinuationMarginDragWhile${state}_excludesPrecedingRowOnReflow`, async () => {
			const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, 11);
			tui.flash = () => {};
			const page = new ScrollPage(2, () => {
				const root = new Container();
				const box = new Box(1, 0);
				box.addChild(horizontalPair());
				root.addChild(box);
				return root;
			});
			body.children.unshift(page, new Text("after", 0, 0));
			const [from, to] = drag === "forward" ? ["1;2", "5;2"] : ["5;2", "1;2"];
			const highlighted = () => tui.getScreenLines().map((line) => highlightedSpans(line).join(""));
			const assertNarrow = async () => {
				const lines = tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
				assert.deepEqual(lines, [" alpha   X", " beta", "after"]);
				assert.deepEqual(highlighted(), ["", " beta", ""]);
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.equal(copied(), " beta");
			};
			tui.start();
			try {
				tui.renderNow();
				view.scrollToStart();
				tui.renderNow();
				terminal.sendInput(`\x1b[<0;${from}M`);
				terminal.sendInput(`\x1b[<32;${to}M`);
				terminal.sendInput(`\x1b[<0;${to}m`);
				tui.renderNow();
				await assertNarrow();
				if (state === "Evicted") {
					view.scrollToEnd();
					tui.renderNow();
				}
				assert.equal(page.isMounted, state === "Mounted");
				terminal.resize(23, 3);
				tui.renderNow();
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.equal(copied().trim(), "beta");
				assert.equal(page.isMounted, state === "Mounted");
				if (state === "Evicted") {
					view.scrollToStart();
					tui.renderNow();
				}
				assert.match(stripTerminalSequences(tui.getScreenLines()[0]), /^ alpha beta +X *$/);
				assert.deepEqual(
					highlighted().map((line) => line.trim()),
					["beta", "", ""],
				);
				terminal.resize(11, 3);
				tui.renderNow();
				await assertNarrow();
			} finally {
				tui.stop({ preserveScreen: true });
			}
		});
	}
}

for (const wrapped of ["Left", "Right"] as const) {
	for (const state of ["Mounted", "Evicted"] as const) {
		it(`pagedDocument_wrapped${wrapped}CellThroughAfterWhile${state}_keepsBothRowsOnReflow`, async () => {
			const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, 14);
			tui.flash = () => {};
			terminal.resize(14, 8);
			const page = new ScrollPage(8, () => new VStack([createWrappedTwoColumnTable(wrapped)]));
			body.children.unshift(page);
			const left = wrapped === "Left";
			const words = left ? ["alpha", "XY", "beta", "after"] : ["XY", "alpha", "beta", "after"];
			const highlightedWords = () =>
				tui
					.getScreenLines()
					.flatMap(highlightedSpans)
					.join(" ")
					.match(/[a-z]+/gi);
			tui.start();
			try {
				tui.renderNow();
				view.scrollToStart();
				tui.renderNow();
				const lines = tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
				assert.equal(lines[3], left ? "│ alpha │ XY │" : "│ XY │ alpha │");
				assert.equal(lines[4], left ? "│ beta  │    │" : "│    │ beta  │");
				assert.equal(lines[7], "after");
				terminal.sendInput("\x1b[<0;3;4M");
				terminal.sendInput("\x1b[<32;5;8M");
				terminal.sendInput("\x1b[<0;5;8m");
				tui.renderNow();
				assert.deepEqual(highlightedWords(), words);
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.deepEqual(copied().match(/[a-z]+/gi), words);
				if (state === "Evicted") {
					view.scrollToEnd();
					tui.renderNow();
				}
				assert.equal(page.isMounted, state === "Mounted");
				terminal.resize(20, 8);
				tui.renderNow();
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.deepEqual(copied().match(/[a-z]+/gi), words);
				assert.equal(page.isMounted, state === "Mounted");
				if (state === "Evicted") {
					view.scrollToStart();
					tui.renderNow();
				}
				const wide = stripTerminalSequences(tui.getScreenLines()[3]).trimEnd();
				assert.equal(wide, left ? "│ alpha beta │ XY │" : "│ XY │ alpha beta │");
				assert.deepEqual(highlightedWords(), left ? ["alpha", "beta", "XY", "after"] : words);
				terminal.resize(14, 8);
				tui.renderNow();
				assert.deepEqual(highlightedWords(), words);
				assert.equal(await tui.copyActiveSelectionToClipboard(), true);
				assert.deepEqual(copied().match(/[a-z]+/gi), words);
			} finally {
				tui.stop({ preserveScreen: true });
			}
		});
	}
}

function startSourceSelection(source: Component, width: number, height: number) {
	const transcript = selectionTranscript(reflowGroups, width);
	const { tui, terminal, view, body, copied } = transcript;
	tui.flash = () => {};
	terminal.resize(width, height);
	const page = new ScrollPage(height, () => {
		const content = new Container();
		content.addChild(source);
		return content;
	});
	body.children.unshift(page);
	tui.start();
	tui.renderNow();
	view.scrollToStart();
	tui.renderNow();
	return {
		...transcript,
		page,
		press: (cell: string) => terminal.sendInput(`\x1b[<0;${cell}M`),
		dragAndRelease: (cell: string) => {
			terminal.sendInput(`\x1b[<32;${cell}M`);
			terminal.sendInput(`\x1b[<0;${cell}m`);
			tui.renderNow();
		},
		copy: async () => {
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			return copied();
		},
		highlighted: () =>
			tui
				.getScreenLines()
				.map((line) => highlightedSpans(line).join("").trimEnd())
				.join("\n")
				.trim(),
	};
}

const wrappedTableText = "| A | B |\n| --- | --- |\n| alpha beta | XY |\n\nafter";
const besideX = (align: "start" | "center" | "end") => () =>
	new HStack(
		[
			{ component: new Text("X", 0, 0), basis: 3 },
			{ component: new Text("alpha beta gamma", 0, 0), basis: 0, grow: 1 },
		],
		{ align },
	);

for (const fixture of [
	{
		scenario: "continuationDividers",
		width: 14,
		resized: 20,
		height: 8,
		start: "3;4",
		end: "14;5",
		expected: "alpha │ XY │\n│ beta  │    │",
		reflowed: "alpha │ XY │\nbeta",
		reflowedHighlight: "alphabeta │ XY │",
		create: () => createWrappedTwoColumnTable(),
	},
	{
		scenario: "continuationLeftBorder",
		width: 14,
		resized: 20,
		height: 8,
		start: "3;4",
		end: "1;5",
		expected: "alpha │ XY │\n│",
		reflowed: "alpha │ XY │",
		create: () => createWrappedTwoColumnTable(),
	},
	{
		scenario: "fromQuoteBar",
		width: 7,
		resized: 20,
		height: 3,
		start: "1;2",
		end: "7;2",
		expected: "│ fghij",
		reflowed: "fghij",
		create: wrappedQuote.create,
	},
	{
		scenario: "toQuoteBar",
		width: 7,
		resized: 20,
		height: 3,
		start: "3;1",
		end: "1;2",
		expected: "abcde\n│",
		reflowed: "abcde",
		create: wrappedQuote.create,
	},
	{
		scenario: "narrowedRule",
		width: 20,
		resized: 10,
		height: 6,
		start: "1;1",
		end: "20;3",
		expected: `para\n\n${"─".repeat(20)}`,
		reflowed: `para\n\n${"─".repeat(10)}`,
		create: () => new Markdown("para\n\n---\n\nafter", 0, 0, defaultMarkdownTheme),
	},
	{
		scenario: "marginBelowStartAlignedColumn",
		width: 8,
		resized: 20,
		height: 3,
		start: "1;2",
		end: "7;2",
		expected: "   beta",
		reflowed: "beta",
		create: besideX("start"),
	},
	{
		scenario: "marginBelowCenteredColumn",
		width: 8,
		resized: 20,
		height: 3,
		start: "1;3",
		end: "8;3",
		expected: "   gamma",
		reflowed: "gamma",
		create: besideX("center"),
	},
	{
		scenario: "marginAboveEndAlignedColumn",
		width: 8,
		resized: 20,
		height: 3,
		start: "1;1",
		end: "8;1",
		expected: "   alpha",
		reflowed: "alpha",
		create: besideX("end"),
	},
]) {
	for (const state of ["Mounted", "Evicted"] as const) {
		for (const drag of ["forward", "reverse"] as const) {
			it(`pagedDocument_${drag}${fixture.scenario}ResizedWhile${state}_keepsSelectedSource`, async () => {
				const { width, resized, height, start, end, expected, reflowed, reflowedHighlight, create } = fixture;
				const { tui, terminal, view, page, press, dragAndRelease, copy, highlighted } = startSourceSelection(
					create(),
					width,
					height,
				);
				try {
					press(drag === "forward" ? start : end);
					dragAndRelease(drag === "forward" ? end : start);
					assert.equal(await copy(), expected);
					assert.equal(highlighted(), expected.trim());
					if (state === "Evicted") {
						view.scrollToEnd();
						tui.renderNow();
					}
					assert.equal(page.isMounted, state === "Mounted");
					terminal.resize(resized, height);
					tui.renderNow();
					assert.equal(await copy(), reflowed);
					assert.equal(page.isMounted, state === "Mounted");
					if (state === "Evicted") {
						view.scrollToStart();
						tui.renderNow();
					}
					assert.equal(highlighted(), reflowedHighlight ?? reflowed);
					terminal.resize(width, height);
					tui.renderNow();
					assert.equal(await copy(), expected);
					assert.equal(highlighted(), expected.trim());
				} finally {
					tui.stop({ preserveScreen: true });
				}
			});
		}
	}
}

for (const { drag, to, expected } of [
	{ drag: "Up", to: "3;4", expected: "alpha │ XY │\n│ beta  │    │" },
	{ drag: "Down", to: "5;8", expected: "│\n└───────┴────┘\n\nafter" },
]) {
	it(`pagedDocument_drag${drag}FromContinuationBorderAfterAppend_keepsPressedLine`, async () => {
		const markdown = new Markdown(wrappedTableText, 0, 0, defaultMarkdownTheme);
		const { tui, press, dragAndRelease, copy, highlighted } = startSourceSelection(markdown, 14, 8);
		try {
			press("14;5");
			markdown.setText(`${wrappedTableText}\n\nmore`);
			tui.renderNow();
			dragAndRelease(to);
			assert.equal(await copy(), expected);
			assert.equal(highlighted(), expected);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

it("pagedDocument_continuationTextRemoved_cancelsSelectionEndingOnBorder", async () => {
	const markdown = new Markdown(wrappedTableText, 0, 0, defaultMarkdownTheme);
	const { tui, press, dragAndRelease, copy } = startSourceSelection(markdown, 14, 8);
	try {
		press("3;4");
		dragAndRelease("14;5");
		assert.match(await copy(), /beta/);
		markdown.setText(wrappedTableText.replace(" beta", ""));
		tui.renderNow();
		assert.equal(tui.hasActiveSelection(), false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

for (const [drag, from, to] of [
	["forward", "5;4", "6;12"],
	["reverse", "6;12", "5;4"],
]) {
	it(`pagedDocument_${drag}DragFromWrappedQuotedTable_copiesHighlightedText`, async () => {
		const text = "> | H |\n> | --- |\n> | aa bb cc |\n>\n> > ok\n>\n> plain tail";
		const markdown = new Markdown(text, 0, 0, defaultMarkdownTheme);
		const { tui, press, dragAndRelease, copy, highlighted } = startSourceSelection(markdown, 8, 12);
		try {
			press(from);
			dragAndRelease(to);
			const copied = await copy();
			assert.deepEqual(copied.split("\n").slice(-4), ["ok", "", "plain", "tail"]);
			assert.equal(highlighted(), copied);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

it("pagedDocument_middleColumnReplaced_doesNotSelectItsReplacement", async () => {
	const { tui, terminal, body, copied } = selectionTranscript([]);
	const left = new Text("A", 0, 0);
	const right = new Text("C", 0, 0);
	const stack = new HStack();
	const setColumns = (middle: Text) => {
		stack.clear();
		for (const child of [left, middle, right]) stack.addChild(child, { basis: 1 });
	};
	setColumns(new Text("B", 0, 0));
	body.addChild(new ScrollPage(1, () => stack));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;3;1m");
		tui.renderNow();
		assert.equal(highlightedSpans(tui.getScreenLines()[0]).join(""), "ABC");
		setColumns(new Text("D", 0, 0));
		tui.renderNow();
		const line = tui.getScreenLines()[0];
		assert.equal(stripTerminalSequences(line).trimEnd(), "ADC");
		const selected = highlightedSpans(line).join("");
		assert.ok(selected === "" || selected === "AC");
		assert.equal(await tui.copyActiveSelectionToClipboard(), selected !== "");
		assert.equal(copied(), selected);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

const narrowedSelections = {
	stack: { row: 1, start: 1, end: 10, width: 9, line: "alpha   X", create: horizontalPair },
	table: {
		row: 4,
		start: 3,
		end: 12,
		width: 14,
		line: "│ alpha │ XY │",
		create: () => new VStack([createWrappedTwoColumnTable()]),
	},
	quote: { row: 1, start: 3, end: 13, width: 7, line: "│ abcde", create: () => new VStack([wrappedQuote.create()]) },
};

async function assertNarrowedSelection(
	source: keyof typeof narrowedSelections,
	state: "mounted" | "evicted",
	from = narrowedSelections[source].start,
) {
	const { row, end, width, line, create } = narrowedSelections[source];
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, source === "stack" ? 21 : 20);
	tui.flash = () => {};
	const height = Math.max(3, row + 1);
	if (height > 3) terminal.resize(20, height);
	const page = new ScrollPage(height, create);
	const [first, second] = source === "quote" ? ["abcde", "fghij"] : ["alpha", "beta"];
	const wide = `${first} ${second}`;
	body.children.unshift(page);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		terminal.sendInput(`\x1b[<0;${from};${row}M`);
		terminal.sendInput(`\x1b[<0;${end};${row}m`);
		tui.renderNow();
		assertHighlight(tui.getScreenLines()[row - 1], wide);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), wide);
		if (state === "evicted") {
			view.scrollToEnd();
			tui.renderNow();
		}
		assert.equal(page.isMounted, state === "mounted");
		terminal.resize(width, height);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), `${first}\n${second}`);
		assert.equal(page.isMounted, state === "mounted");
		if (state === "evicted") {
			view.scrollToStart();
			tui.renderNow();
		}
		const lines = tui.getScreenLines();
		assert.equal(stripTerminalSequences(lines[row - 1]), line);
		assertHighlight(lines[row - 1], first);
		assertHighlight(lines[row], second);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_narrowedHorizontalChild_excludesSiblingFromBothRows", () => {
	return assertNarrowedSelection("stack", "mounted");
});

it("pagedDocument_horizontalChildNarrowedWhileEvicted_excludesSiblingFromBothRows", () => {
	return assertNarrowedSelection("stack", "evicted");
});

it("pagedDocument_narrowedTableCell_excludesSeparatorsAndNeighbor", () => {
	return assertNarrowedSelection("table", "mounted");
});

it("pagedDocument_tableCellNarrowedWhileEvicted_excludesSeparatorsAndNeighbor", () => {
	return assertNarrowedSelection("table", "evicted");
});

it("pagedDocument_narrowedTableFromLeadingSpace_excludesSeparatorsAndNeighbor", () => {
	return assertNarrowedSelection("table", "mounted", 2);
});

it("pagedDocument_evictedTableFromLeadingSpace_excludesSeparatorsAndNeighbor", () => {
	return assertNarrowedSelection("table", "evicted", 2);
});

it("pagedDocument_narrowedQuote_excludesContinuationBorder", () => {
	return assertNarrowedSelection("quote", "mounted");
});

it("pagedDocument_quoteNarrowedWhileEvicted_excludesContinuationBorder", () => {
	return assertNarrowedSelection("quote", "evicted");
});

async function assertHorizontalPadding(
	state: "mounted" | "evicted" | "held",
	from: number,
	to: number,
	gap = 0,
	expected = "alpha",
) {
	const width = 9 + gap;
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, width);
	tui.flash = () => {};
	const page = new ScrollPage(2, () => horizontalPair(gap));
	body.children.unshift(page);
	const row = state === "held" ? 2 : 1;
	if (state === "held") body.children.unshift(new Text("above", 0, 0));
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[row - 1]), `alpha${" ".repeat(3 + gap)}X`);
		terminal.sendInput(`\x1b[<0;${from};${row}M`);
		terminal.sendInput(`\x1b[<32;${to};${row}M`);
		if (state !== "held") terminal.sendInput(`\x1b[<0;${to};${row}m`);
		assert.equal(await tui.copyActiveSelectionToClipboard(), expected !== "");
		const narrow = copied();
		if (state === "evicted") {
			view.scrollToEnd();
			tui.renderNow();
		}
		const extraColumns = 12;
		terminal.resize(width + extraColumns, 3);
		tui.renderNow();
		if (state === "held") terminal.sendInput(`\x1b[<0;${to + extraColumns};${row}m`);
		assert.equal(await tui.copyActiveSelectionToClipboard(), expected !== "");
		assert.deepEqual({ narrow, wide: copied() }, { narrow: expected, wide: expected });
		assert.equal(page.isMounted, state !== "evicted");
		view.scrollToStart();
		tui.renderNow();
		const line = tui.getScreenLines()[row - 1];
		assert.match(stripTerminalSequences(line), /^alpha beta/);
		if (expected) assertHighlight(line, expected);
		else assert.ok(!line.includes("\x1b[7m"));
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_dragIntoHorizontalChildPadding_doesNotSelectUnwrappedWord", () => {
	return assertHorizontalPadding("mounted", 1, 8);
});

it("pagedDocument_dragFromHorizontalChildPadding_doesNotSelectUnwrappedWordAfterEviction", () => {
	return assertHorizontalPadding("evicted", 8, 1);
});

it("pagedDocument_paddingToRightChild_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("mounted", 8, 9, 0, "X");
});

it("pagedDocument_rightChildToPadding_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("mounted", 9, 8, 0, "X");
});

it("pagedDocument_paddingToRightChildHeldDuringResize_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("held", 8, 9, 0, "X");
});

it("pagedDocument_rightChildToPaddingHeldDuringResize_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("held", 9, 8, 0, "X");
});

it("pagedDocument_paddingToRightChildAfterEviction_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("evicted", 8, 9, 0, "X");
});

it("pagedDocument_rightChildToPaddingAfterEviction_copiesOnlyRightChild", () => {
	return assertHorizontalPadding("evicted", 9, 8, 0, "X");
});

it("pagedDocument_dragWithinChildPadding_selectsNeitherChild", () => {
	return assertHorizontalPadding("mounted", 6, 8, 0, "");
});

it("pagedDocument_dragWithinChildPaddingAfterEviction_selectsNeitherChild", () => {
	return assertHorizontalPadding("evicted", 6, 8, 0, "");
});

for (const state of ["mounted", "evicted"] as const) {
	it(`pagedDocument_${state}DragIntoHorizontalGap_doesNotSelectUnwrappedWord`, () => {
		return assertHorizontalPadding(state, 1, 10, 2);
	});

	it(`pagedDocument_${state}DragFromHorizontalGap_doesNotSelectUnwrappedWord`, () => {
		return assertHorizontalPadding(state, 10, 1, 2);
	});

	it(`pagedDocument_${state}DragFromGapToRightChild_copiesOnlyRightChild`, () => {
		return assertHorizontalPadding(state, 10, 11, 2, "X");
	});

	it(`pagedDocument_${state}DragFromRightChildToGap_copiesOnlyRightChild`, () => {
		return assertHorizontalPadding(state, 11, 10, 2, "X");
	});

	it(`pagedDocument_${state}DragWithinHorizontalGap_selectsNeitherChild`, () => {
		return assertHorizontalPadding(state, 9, 10, 2, "");
	});
}

for (const scenario of ["paddedTripleClick", "dragIntoPadding"]) {
	it(`pagedDocument_${scenario}_keepsTheSameTextWhenWidenedCold`, async () => {
		const { tui, terminal, view, body, copied } = selectionTranscript([["an ox jumps"], ...reflowGroups], 8);
		tui.start();
		try {
			tui.renderNow();
			view.scrollToStart();
			tui.renderNow();
			if (scenario === "paddedTripleClick") {
				for (let i = 0; i < 3; i++) {
					terminal.sendInput("\x1b[<0;4;1M");
					terminal.sendInput("\x1b[<0;4;1m");
				}
			} else {
				terminal.sendInput("\x1b[<0;1;1M");
				terminal.sendInput("\x1b[<32;8;1M");
				terminal.sendInput("\x1b[<0;8;1m");
			}
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "an ox");
			view.scrollToEnd();
			tui.renderNow();
			terminal.resize(40, 3);
			tui.renderNow();
			const first = body.children[0];
			assert.ok(first instanceof ScrollPage);
			assert.equal(first.isMounted, false);
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "an ox");
			assert.equal(first.isMounted, false);
			view.scrollToStart();
			tui.renderNow();
			assert.ok(tui.getScreenLines()[0].includes("\x1b[7man ox\x1b[27m jumps"));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

for (const { scenario, drag, expected } of [
	{ scenario: "leftMarginTripleClick", expected: "fghij" },
	{ scenario: "dragFromLeftMargin", drag: { from: "1;2", to: "4;2" }, expected: "fgh" },
	{ scenario: "dragFromMarginToFirstCell", drag: { from: "1;2", to: "2;2" }, expected: "f" },
	{ scenario: "dragToNextLeftMargin", drag: { from: "4;1", to: "1;2" }, expected: "cde" },
]) {
	it(`pagedDocument_${scenario}_keepsExactSelectionAfterColdReflow`, async () => {
		const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, 7);
		const first = new ScrollPage(2, () => {
			const content = new Container();
			content.addChild(new Text("abcdefghij", 1, 0));
			return content;
		});
		body.children.unshift(first);
		tui.start();
		try {
			tui.renderNow();
			view.scrollToStart();
			tui.renderNow();
			assert.equal(stripTerminalSequences(tui.getScreenLines()[1]).trimEnd(), " fghij");
			if (drag) {
				terminal.sendInput(`\x1b[<0;${drag.from}M`);
				terminal.sendInput(`\x1b[<32;${drag.to}M`);
				terminal.sendInput(`\x1b[<0;${drag.to}m`);
			} else {
				for (let i = 0; i < 3; i++) {
					terminal.sendInput("\x1b[<0;4;2M");
					terminal.sendInput("\x1b[<0;4;2m");
				}
			}
			view.scrollToEnd();
			tui.renderNow();
			assert.equal(first.isMounted, false);
			terminal.resize(40, 3);
			tui.renderNow();
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), expected);
			assert.equal(first.isMounted, false);
			view.scrollToStart();
			tui.renderNow();
			const prefix = scenario === "dragToNextLeftMargin" ? " ab" : " abcde";
			assert.ok(tui.getScreenLines()[0].startsWith(`${prefix}\x1b[7m${expected}\x1b[27m`));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

for (const scenario of ["emptyOrdinarySource", "emptyPage", "removedMountedPageChild"]) {
	it(`pagedDocument_${scenario}_dropsSelectionInsteadOfCopyingItsSuccessor`, async () => {
		const { tui, terminal, body } = selectionTranscript([["history"]]);
		const content = scenario === "removedMountedPageChild" ? new Container() : body;
		if (content !== body) body.addChild(new ScrollPage(2, () => content));
		const first = new Text("first", 0, 0);
		for (const text of [first, new Text("other", 0, 0)]) {
			content.addChild(scenario === "emptyPage" ? new ScrollPage(1, () => new VStack([text])) : text);
		}
		tui.start();
		try {
			tui.renderNow();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<0;5;2m");
			tui.renderNow();
			assert.ok(tui.getScreenLines()[1].includes("\x1b[7mfirst\x1b[27m"));
			assert.equal(tui.hasActiveSelection(), true);
			if (scenario === "removedMountedPageChild") content.removeChild(first);
			else first.setText("");
			tui.renderNow();
			assert.match(tui.getScreenLines()[1], /other/);
			assert.ok(!tui.getScreenLines()[1].includes("\x1b[7m"));
			assert.equal(await tui.copyActiveSelectionToClipboard(), false);
			if (scenario === "removedMountedPageChild") content.children.unshift(first);
			first.setText("again");
			tui.renderNow();
			assert.match(tui.getScreenLines()[1], /again/);
			assert.equal(tui.hasActiveSelection(), false);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

function highlightedSpans(line: string) {
	return Array.from(line.matchAll(/\x1b\[7m(.*?)\x1b\[27m/g), (match) => stripTerminalSequences(match[1]));
}

function assertHighlight(line: string, expected: string) {
	assert.deepEqual(highlightedSpans(line), [expected]);
}

function selectFirstRow(terminal: VirtualTerminal, tui: TuiAltScreen) {
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<0;5;1m");
	tui.renderNow();
	assertHighlight(tui.getScreenLines()[0], "first");
}

async function assertSelectionAfterEviction(
	child: "removed" | "removedBeforeReset" | "unchanged" | "removedPredecessor" | "removedSuccessor" | "replacedLeaf",
) {
	const { tui, terminal, view, body, document, copied } = selectionTranscript();
	const isPredecessor = child === "removedPredecessor" || child === "replacedLeaf";
	const isNeighbor = isPredecessor || child === "removedSuccessor";
	const content = new Container();
	const first = new Text("first", 0, 0);
	content.addChild(first);
	content.addChild(new Text(isNeighbor ? "f i r s t" : "other", 0, 0));
	const page = new ScrollPage(2, () => {
		if (child === "replacedLeaf") return new HStack([content]);
		if (!isNeighbor && child !== "removedBeforeReset") return content;
		const root = new Container();
		for (const item of content.children) root.addChild(item);
		return root;
	});
	if (child === "removedSuccessor") {
		body.addChild(page);
		terminal.resize(20, 2);
	} else body.children.unshift(page);
	tui.start();
	try {
		tui.renderNow();
		if (child !== "removedSuccessor") view.scrollToStart();
		tui.renderNow();
		selectFirstRow(terminal, tui);
		if (isNeighbor) {
			view.scrollBy(isPredecessor ? 2 : -3);
			tui.renderNow();
			assert.match(tui.getScreenLines()[0], /page/);
			assert.equal(page.isMounted, true);
			assert.equal(tui.hasActiveSelection(), true);
		}
		if (child === "replacedLeaf") {
			content.children[0] = new Text("first", 0, 0);
		} else if (child !== "unchanged") {
			content.removeChild(first);
			if (isNeighbor || child === "removedBeforeReset") page.mount().removeChild(first);
		}
		if (child === "removedBeforeReset") document.resetLayout();
		if (isNeighbor) {
			view.scrollBy(isPredecessor ? 3 : -3);
			assert.equal(page.isMounted, false);
		} else view.scrollToEnd();
		tui.renderNow();
		assert.equal(page.isMounted, false);
		assert.equal(await tui.copyActiveSelectionToClipboard(), child === "unchanged");
		assert.equal(copied(), child === "unchanged" ? "first" : "");
		assert.equal(page.isMounted, false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_childRemovedBeforeEviction_doesNotCopySuccessor", () => {
	return assertSelectionAfterEviction("removed");
});

it("pagedDocument_childRemovedBeforeResetAndEviction_doesNotCopySuccessorFromFreshRoot", () => {
	return assertSelectionAfterEviction("removedBeforeReset");
});

it("pagedDocument_unchangedChildAfterEviction_copiesOriginalSelection", () => {
	return assertSelectionAfterEviction("unchanged");
});

it("pagedDocument_predecessorChildRemovedBeforeScroll_doesNotCopySpacedSuccessor", () => {
	return assertSelectionAfterEviction("removedPredecessor");
});

async function assertKeyedPredecessor(change: "removed" | "removedBeforeUnmount" | "unchanged" | "moved") {
	const { tui, terminal, view, body, copied } = selectionTranscript();
	function createPage() {
		const rows = [new Text("first", 0, 0), new Text("f i r s t", 0, 0)];
		const page = new ScrollPage(2, () => {
			const root = new Container();
			const item = new Container();
			item.children = rows;
			root.addChild(item);
			return root;
		});
		page.getItemKey = (index) => (page.children[index] ? "message" : undefined);
		return { page, rows };
	}
	const { page, rows } = createPage();
	body.children.unshift(page);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		selectFirstRow(terminal, tui);
		view.scrollBy(2);
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /page 0/);
		assert.equal(page.isMounted, true);
		const removed = change === "removed" || change === "removedBeforeUnmount";
		if (removed) rows.shift();
		if (change === "removedBeforeUnmount") page.unmount();
		const destination = change === "moved" ? createPage().page : undefined;
		if (destination) {
			tui.flash = () => {};
			page.mount().clear();
			body.removeChild(page);
			body.addChild(destination);
		}
		view.scrollBy(3);
		assert.equal(page.isMounted, false);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), !removed);
		assert.equal(copied(), removed ? "" : "first");
		assert.equal(page.isMounted, false);
		if (destination) {
			assert.equal(destination.isMounted, false);
			view.scrollToEnd();
			tui.renderNow();
			assert.equal(destination.isMounted, true);
			assertHighlight(tui.getScreenLines()[1], "first");
		}
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_keyedPredecessorChildRemovedBeforeScroll_doesNotCopySpacedSuccessor", () => {
	return assertKeyedPredecessor("removed");
});

it("pagedDocument_keyedPredecessorChildRemovedBeforeExplicitUnmount_doesNotCopySpacedSuccessor", () => {
	return assertKeyedPredecessor("removedBeforeUnmount");
});

it("pagedDocument_unchangedKeyedPredecessorAfterEviction_copiesOriginalChild", () => {
	return assertKeyedPredecessor("unchanged");
});

it("pagedDocument_keyedPredecessorMovedBeforeScroll_followsItemToNewPage", () => {
	return assertKeyedPredecessor("moved");
});

it("pagedDocument_horizontalPredecessorLeafReplacedBeforeScroll_doesNotCopyIdenticalText", () => {
	return assertSelectionAfterEviction("replacedLeaf");
});

it("pagedDocument_successorChildRemovedBeforeScroll_doesNotCopySpacedSuccessor", () => {
	return assertSelectionAfterEviction("removedSuccessor");
});

async function assertRebuiltRowSelection(
	source: "ordinary" | "keyedPage" | "unkeyedPage",
	state: "Mounted" | "Evicted",
	change: "removed" | "unchanged" | "extended",
) {
	const { tui, terminal, view, body, document, copied } = selectionTranscript(undefined, 10);
	let texts = ["first second", "f i r s t"];
	const createRow = () => {
		const row = new Container();
		for (const text of texts) row.addChild(new Text(text, 0, 0));
		return row;
	};
	const createSource = () => {
		if (source === "ordinary") return createRow();
		const page = new ScrollPage(3, () => {
			const root = new Container();
			root.addChild(createRow());
			return root;
		});
		if (source === "keyedPage") page.getItemKey = (index) => (index === 0 ? "row" : undefined);
		return page;
	};
	if (source === "ordinary") document.getItemKey = (child) => (child === body.children[0] ? "row" : undefined);
	const original = createSource();
	body.children.unshift(original);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		selectFirstRow(terminal, tui);
		if (state === "Evicted") {
			view.scrollToEnd();
			tui.renderNow();
			assert.ok(original instanceof ScrollPage);
			assert.equal(original.isMounted, false);
		}
		if (change === "removed") texts = ["f i r s t"];
		if (change === "extended") texts = ["first second third", "f i r s t"];
		if (state === "Mounted") body.children[0] = createSource();
		if (change !== "removed") terminal.resize(20, 3);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), change !== "removed");
		assert.equal(copied(), change === "removed" ? "" : "first");
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

for (const [source, state] of [
	["ordinary", "Mounted"],
	["keyedPage", "Mounted"],
	["keyedPage", "Evicted"],
	["unkeyedPage", "Evicted"],
] as const) {
	it(`pagedDocument_${source}RowLosesSelectedChildWhile${state}_doesNotCopySpacedSuccessor`, () => {
		return assertRebuiltRowSelection(source, state, "removed");
	});

	it(`pagedDocument_${source}RowRebuiltWiderWhile${state}_keepsSelection`, () => {
		return assertRebuiltRowSelection(source, state, "unchanged");
	});
}

it("pagedDocument_keyedPageRowExtendedWhileEvicted_keepsSelection", () => {
	return assertRebuiltRowSelection("keyedPage", "Evicted", "extended");
});

for (const host of ["box", "paddedBox", "mouseRegion"]) {
	it(`pagedDocument_${host}ChildRemoved_doesNotSelectSuccessor`, async () => {
		const { tui, terminal, body } = selectionTranscript([]);
		const padding = host === "paddedBox" ? 1 : 0;
		const children = host === "mouseRegion" ? new Container() : new Box(padding, padding);
		const first = new Text("first", 0, 0);
		const next = host === "box" ? "other" : "first";
		children.addChild(first);
		children.addChild(new Text(next, 0, 0));
		const root = new Container();
		root.addChild(host === "mouseRegion" ? new MouseRegion(children, () => undefined) : children);
		body.addChild(new ScrollPage(4, () => root));
		terminal.resize(20, 4);
		tui.start();
		try {
			tui.renderNow();
			terminal.sendInput(`\x1b[<0;${padding + 1};${padding + 1}M`);
			terminal.sendInput(`\x1b[<0;${padding + 5};${padding + 1}m`);
			tui.renderNow();
			assert.ok(tui.getScreenLines()[padding].includes("\x1b[7mfirst\x1b[27m"));
			children.removeChild(first);
			tui.renderNow();
			assert.equal(stripTerminalSequences(tui.getScreenLines()[padding]).trim(), next);
			assert.ok(!tui.getScreenLines()[padding].includes("\x1b[7m"));
			assert.equal(tui.hasActiveSelection(), false);
			assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

for (const state of ["mounted", "evicted"]) {
	it(`pagedDocument_${state}StackEntryHiddenByResize_doesNotCopySuccessor`, async () => {
		const { tui, terminal, view, body } = selectionTranscript(reflowGroups, 10);
		const page = new ScrollPage(2, () => {
			return new VStack([
				{ component: new Text("first", 0, 0), visible: ({ width }) => width < 15 },
				new Text("other", 0, 0),
			]);
		});
		body.children.unshift(page);
		tui.start();
		try {
			tui.renderNow();
			view.scrollToStart();
			tui.renderNow();
			selectFirstRow(terminal, tui);
			if (state === "evicted") {
				view.scrollToEnd();
				tui.renderNow();
			}
			assert.equal(page.isMounted, state === "mounted");
			terminal.resize(20, 3);
			tui.renderNow();
			assert.equal(await tui.copyActiveSelectionToClipboard(), false);
			assert.equal(page.isMounted, state === "mounted");
			view.scrollToStart();
			tui.renderNow();
			assert.match(tui.getScreenLines()[0], /other/);
			assert.equal(tui.hasActiveSelection(), false);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

it("pagedDocument_hiddenAndEmptyEntriesAppearBeforeColdSelection_keepsOriginalStackSlot", async () => {
	const { tui, terminal, view, body, copied } = selectionTranscript(reflowGroups, 10);
	const page = new ScrollPage(1, () => {
		return new VStack([
			{ component: new Text("shown", 0, 0), visible: ({ width }) => width >= 15 },
			{ render: (width) => (width >= 15 ? ["added"] : []), invalidate() {} },
			new Text("first", 0, 0),
		]);
	});
	body.children.unshift(page);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		selectFirstRow(terminal, tui);
		view.scrollToEnd();
		tui.renderNow();
		assert.equal(page.isMounted, false);
		terminal.resize(20, 3);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "first");
		assert.equal(page.isMounted, false);
		view.scrollToStart();
		tui.renderNow();
		assert.ok(tui.getScreenLines()[2].includes("\x1b[7mfirst\x1b[27m"));
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

async function assertRemovedStackChild(source: "ordinary" | "paged" | "pagedHorizontal", next = "other", gap = 0) {
	const { tui, terminal, body } = selectionTranscript([]);
	const first = new Text("first", 0, 0);
	const second = new Text(next, 0, 0);
	const stack =
		source === "pagedHorizontal"
			? new HStack([
					{ component: first, basis: 5 },
					{ component: second, basis: 9 },
				])
			: new VStack([first, second], { gap });
	const page = new ScrollPage(2 + gap, () => stack);
	body.addChild(source === "ordinary" ? stack : page);
	tui.start();
	try {
		tui.renderNow();
		selectFirstRow(terminal, tui);
		if (gap) assert.equal(stripTerminalSequences(tui.getScreenLines()[1]).trim(), "");
		stack.removeChild(first);
		tui.renderNow();
		if (source !== "ordinary") assert.equal(page.isMounted, true);
		assert.equal(stripTerminalSequences(tui.getScreenLines()[0]).trimEnd(), next);
		assert.ok(!tui.getScreenLines()[0].includes("\x1b[7m"));
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_removedOrdinaryStackChild_dropsSelection", () => {
	return assertRemovedStackChild("ordinary");
});

it("pagedDocument_removedMountedStackChild_dropsSelection", () => {
	return assertRemovedStackChild("paged");
});

it("pagedDocument_equalStackRowsWithGap_doesNotSelectIdenticalSuccessor", () => {
	return assertRemovedStackChild("paged", "first", 1);
});

it("pagedDocument_removedHorizontalChild_doesNotSelectIdenticalSuccessor", () => {
	return assertRemovedStackChild("pagedHorizontal", "first");
});

it("pagedDocument_removedHorizontalChild_doesNotCopySpacedSuccessor", () => {
	return assertRemovedStackChild("pagedHorizontal", "f i r s t");
});

it("pagedDocument_earlierChildRemovedFromKeyedItem_keepsSelectedChild", async () => {
	const { tui, terminal, body, copied } = selectionTranscript([]);
	const page = keyedPage(["message"], []);
	const item = new Container();
	const above = new Text("above", 0, 0);
	item.addChild(above);
	item.addChild(new Text("first", 0, 0));
	item.addChild(new Text("f i r s t", 0, 0));
	page.mount().children[0] = item;
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		tui.renderNow();
		assertHighlight(tui.getScreenLines()[1], "first");
		item.removeChild(above);
		tui.renderNow();
		assertHighlight(tui.getScreenLines()[0], "first");
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "first");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

for (const occurrence of ["only", "second", "boxed"]) {
	it(`pagedDocument_${occurrence}OccurrenceAfterSiblingRemoval_keepsSelection`, async () => {
		const { tui, terminal, body, copied } = selectionTranscript([]);
		const first = new Text("first", 0, 0);
		const other = new Text("other", 0, 0);
		const stack = new VStack([first]);
		if (occurrence === "second") stack.addChild(other);
		if (occurrence === "boxed") {
			const box = new Box(0, 0);
			box.addChild(other);
			stack.addChild(box);
		} else stack.addChild(other);
		const row = stack.children.length;
		body.addChild(new ScrollPage(row, () => stack));
		tui.start();
		try {
			tui.renderNow();
			terminal.sendInput(`\x1b[<0;1;${row}M`);
			terminal.sendInput(`\x1b[<0;5;${row}m`);
			tui.renderNow();
			assert.ok(tui.getScreenLines()[row - 1].includes("\x1b[7mother\x1b[27m"));
			stack.removeChild(first);
			tui.renderNow();
			assert.ok(tui.getScreenLines()[row - 2].includes("\x1b[7mother\x1b[27m"));
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "other");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

async function assertSelectionAfterAppend(redraw: (tui: TuiAltScreen) => void) {
	const { tui, terminal, view, body, copied } = selectionTranscript();
	tui.start();
	try {
		tui.renderNow();
		assert.equal(view.scrollTop, 11);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		view.scrollBy(-1);
		body.addChild(new ScrollPage(4, () => new VStack([new Text("appended", 0, 0)])));
		redraw(tui);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		assert.equal(view.scrollTop, 9);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "page 3");
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_pageAppend_remapsTheSelectedPageThroughPendingHeightChanges", async () => {
	await assertSelectionAfterAppend((tui) => tui.renderNow());
});

it("pagedDocument_forcedRedraw_remapsTheSelectedPageThroughPendingHeightChanges", async () => {
	await assertSelectionAfterAppend((tui) => tui.renderNow(true));
	await assertSelectionAfterAppend((tui) => tui.requestRender(true));
});

for (const edge of ["top", "bottom"]) {
	it(`pagedDocument_${edge}EdgeDragResizedBeforeFirstTick_keepsRightChildUntilScroll`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, terminal, view, body, copied } = selectionTranscript([["next line", "after"]], 9);
		tui.flash = () => {};
		const row = edge === "top" ? 1 : 3;
		body.children.unshift(new ScrollPage(2, horizontalPair));
		if (edge === "bottom") body.children.unshift(new Text("one\ntwo", 0, 0));
		tui.start();
		try {
			tui.renderNow();
			view.scrollToStart();
			tui.renderNow();
			assert.equal(stripTerminalSequences(tui.getScreenLines()[row - 1]), "alpha   X");
			terminal.sendInput(`\x1b[<0;8;${row}M`);
			terminal.sendInput(`\x1b[<32;9;${row}M`);
			t.mock.timers.tick(49);
			terminal.resize(21, 3);
			tui.renderNow();
			assert.equal(view.scrollTop, 0);
			assertHighlight(tui.getScreenLines()[row - 1], "X");
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), "X");
			t.mock.timers.tick(1);
			tui.renderNow();
			assert.equal(view.scrollTop, edge === "top" ? 0 : 1);
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), edge === "top" ? "X" : "X\nnext line");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

for (const { scenario, estimate, before, after, column } of [
	{ scenario: "edgeDrag", estimate: 4, before: 11, after: 9, column: 1 },
	{ scenario: "edgeDragWithUnderestimate", estimate: 2, before: 7, after: 7, column: 1 },
	{ scenario: "edgeDragAgainBeforePaint", estimate: 4, before: 11, after: 9, column: 2 },
	{ scenario: "edgeDragAgainBeforePaintWithUnderestimate", estimate: 2, before: 7, after: 7, column: 2 },
]) {
	it(`pagedDocument_${scenario}_extendsToTheNewlyDisplayedRowExactlyOnce`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, terminal, view, copied } = selectionTranscript(undefined, 20, estimate);
		tui.flash = () => {};
		tui.start();
		try {
			tui.renderNow();
			assert.equal(view.scrollTop, before);
			assert.match(tui.getScreenLines()[0], /page 3/);
			terminal.sendInput("\x1b[<0;6;1M");
			terminal.sendInput("\x1b[<32;1;1M");
			t.mock.timers.tick(50);
			if (column === 2) terminal.sendInput("\x1b[<32;2;1M");
			tui.renderNow();
			assert.equal(view.scrollTop, after);
			assert.match(stripTerminalSequences(tui.getScreenLines()[0]), /^end 2/);
			const selected = column === 1 ? "end 2" : "nd 2";
			assert.equal(highlightedSpans(tui.getScreenLines()[0]).join("").trimEnd(), selected);
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), `${selected}\npage 3`);
			terminal.sendInput(`\x1b[<0;${column};1m`);
			tui.renderNow();
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			assert.equal(copied(), `${selected}\npage 3`);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

it("pagedDocument_resetBeforeRender_makesStaleSelectionAndRowReadsEmpty", async () => {
	const { tui, terminal, document } = selectionTranscript();
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		assert.equal(tui.hasActiveSelection(), true);
		document.resetLayout();
		assert.equal(tui.hasActiveSelection(), false);
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		assert.equal(document.lineAt(11), undefined);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_resetThenScroll_rebindsSelectionUntilItsSourceIsRemoved", async () => {
	const { tui, terminal, document, view, body, copied } = selectionTranscript();
	tui.start();
	try {
		tui.renderNow();
		assert.equal(view.scrollTop, 11);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		document.resetLayout();
		tui.renderNow();
		view.scrollBy(-1);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "page 3");
		body.removeChild(body.children[3]);
		body.addChild(new ScrollPage(4, () => new VStack([new Text("page 3\nmiddle 3\nend 3", 0, 0)])));
		tui.renderNow();
		assert.equal(tui.hasActiveSelection(), false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_keyedSelectionAfterReset_rebindsBothEndsAndCancelsOnMissingOutput", async () => {
	const { tui, terminal, document, body, copied } = selectionTranscript([]);
	const created: string[] = [];
	body.addChild(keyedPage(["prompt 1", "prompt 2"], created));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;8;3m");
		document.resetLayout();
		body.clear();
		body.addChild(keyedPage(["before", "prompt 1"], created));
		const replacement: ScrollPage = keyedPage(["prompt 2"], created);
		replacement.mayContainItemKey = undefined;
		body.addChild(replacement);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "prompt 1\nsame prompt\nprompt 2");
		body.removeChild(body.children[1]);
		body.addChild(keyedPage(["prompt 3"], created));
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_keyedRebuildAddsLinkDestination_neverCopiesTheInsertedText", async () => {
	const { tui, terminal, body, document, copied } = selectionTranscript([], 50);
	function guidePage(text: string) {
		const page = new ScrollPage(1, () => {
			const content = new Container();
			content.addChild(new Text(text, 0, 0));
			return content;
		});
		page.getItemKey = (index) => (index === 0 ? "guide" : undefined);
		return page;
	}
	body.addChild(guidePage("Guide next"));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;7;1M");
		terminal.sendInput("\x1b[<0;10;1m");
		tui.renderNow();
		assert.ok(tui.getScreenLines()[0].includes("\x1b[7mnext\x1b[27m"));
		document.resetLayout();
		const expanded = "Guide (https://example.com/guide) next";
		body.children[0] = guidePage(expanded);
		tui.renderNow();
		assert.equal(stripTerminalSequences(tui.getScreenLines()[0]).trimEnd(), expanded);
		const isSelected = tui.hasActiveSelection();
		assert.equal(await tui.copyActiveSelectionToClipboard(), isSelected);
		assert.equal(copied(), isSelected ? "next" : "");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_secondarySelection_tracksItsOwnHeightCorrectionsWhileSearchUsesPrimary", async () => {
	const first = transcript(Array.from({ length: 12 }, (_, i) => [`first ${i}`, "b", "c", "d"]));
	const second = transcript(
		Array.from({ length: 12 }, (_, i) => [`second ${i}`, "b", "c", "d"]),
		false,
	);
	const terminal = new VirtualTerminal(80, 8);
	let copied = "";
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => {
			copied = text;
			return true;
		},
	});
	tui.setLayoutRoot(
		new VStack([
			{ component: first.view, basis: 4 },
			{ component: second.view, basis: 4 },
		]),
	);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;5M");
		terminal.sendInput("\x1b[<0;9;5m");
		second.view.scrollBy(-12);
		tui.renderNow();
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied, "second 11");
		const created = second.created.length;
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("first 3");
		tui.renderNow();
		assert.equal(first.view.scrollTop, 11);
		assert.equal(second.created.length, created);
		assert.match(stripTerminalSequences(tui.getScreenLines()[1]), /first 3/);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

for (const { scenario, isBoxed, isOverlay } of [
	{ scenario: "directFocusEviction", isBoxed: false, isOverlay: false },
	{ scenario: "controlAddedAfterMount", isBoxed: false, isOverlay: false },
	{ scenario: "boxedDirectFocusEviction", isBoxed: true, isOverlay: false },
	{ scenario: "overlayRestoreAfterEviction", isBoxed: false, isOverlay: true },
	{ scenario: "boxedOverlayRestoreAfterEviction", isBoxed: true, isOverlay: true },
	{ scenario: "mouseUnmountBeforePaint", isBoxed: false, isOverlay: false },
]) {
	it(`pagedDocument_${scenario}_rejectsDetachedKeyboardInput`, () => {
		const { body, document, view, terminal, tui } = selectionTranscript();
		const received: string[] = [];
		const control = {
			render: () => ["control", "middle", "end"],
			invalidate() {},
			handleMouse: () => ({ focus: true }),
			handleInput: (key: string) => received.push(key),
		};
		const page = new ScrollPage(3, () => {
			if (scenario === "controlAddedAfterMount") {
				const content = new Container();
				content.addChild(new Text("initial", 0, 0));
				return content;
			}
			if (!isBoxed) return new VStack([control]);
			const box = new Box(0, 0);
			box.addChild(control);
			return new VStack([box]);
		});
		body.addChild(page);
		tui.start();
		try {
			tui.renderNow();
			if (scenario === "controlAddedAfterMount") {
				assert.equal(page.isMounted, true);
				const content = page.mount();
				content.clear();
				content.addChild(control);
				tui.renderNow();
				assert.match(tui.getScreenLines()[0], /control/);
			}
			if (scenario === "mouseUnmountBeforePaint") {
				terminal.sendInput("\x1b[<0;1;1M");
				terminal.sendInput("\x1b[<0;1;1m");
			} else tui.setFocus(control);
			assert.equal(tui.getFocusedComponent(), control);
			let isVisible = true;
			if (isOverlay) {
				tui.showOverlay(new Text("overlay"), { visible: () => isVisible });
			}
			if (scenario === "mouseUnmountBeforePaint") {
				page.unmount();
				document.resetLayout();
			} else {
				view.scrollBy(-6);
				tui.renderNow();
				isVisible = false;
			}
			assert.equal(page.isMounted, false);
			terminal.sendInput("b");
			assert.equal(tui.getFocusedComponent(), null);
			assert.deepEqual(received, []);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

for (const scenario of ["evictedControlInOrdinaryView", "evictedControlInOverlay"]) {
	it(`pagedDocument_${scenario}_acceptsKeyboardInputAgain`, () => {
		const { body, view, terminal, tui } = selectionTranscript();
		const received: string[] = [];
		const control = {
			render: () => ["control"],
			invalidate() {},
			handleInput: (key: string) => received.push(key),
		};
		const page = new ScrollPage(1, () => new VStack([control]));
		body.addChild(page);
		tui.start();
		try {
			tui.renderNow();
			tui.setFocus(control);
			terminal.sendInput("a");
			view.scrollToStart();
			tui.renderNow();
			assert.equal(page.isMounted, false);
			body.removeChild(page);
			if (scenario === "evictedControlInOverlay") {
				tui.showOverlay(control);
				tui.renderNow();
			} else {
				tui.setLayoutRoot(new ScrollView(control));
				tui.renderNow();
				tui.setFocus(control);
			}
			assert.equal(tui.getFocusedComponent(), control);
			terminal.sendInput("b");
			assert.deepEqual(received, ["a", "b"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

type PrivateHost = Box | VStack | HStack;
type PrivateOutput = "direct" | "copied" | "restyled";

function assertNestedInput(
	view: "ordinary" | "paged" | { host: PrivateHost; output: PrivateOutput },
	handler: "unset" | "getter" | "disabledGetter" | "method",
	scenario: "none" | "keepChild" | "removeChild" | "pageDown" | "release" = "none",
	capture: "child" | "neither" = "child",
) {
	const { tui, terminal, body, view: scroll } = selectionTranscript([]);
	const received: string[] = [];
	const isPageDown = scenario === "pageDown";
	const isCapturing = capture === "child";
	class RecordingInput extends Input {
		capturesViewportInput = isCapturing;
		wantsKeyRelease = isCapturing;
		override handleInput(key: string) {
			received.push(key);
		}
	}
	const input = isPageDown || scenario === "release" ? new RecordingInput() : new Input();
	let reads = 0;
	class UnsetParent extends Container {
		handleInput?: Component["handleInput"];
	}
	const forward = (key: string) => input.handleInput(key.toUpperCase());
	class DelegatingParent extends Container {
		handleInput(key: string) {
			forward(key);
		}
	}
	class DeferredParent extends Container {
		get handleInput() {
			reads++;
			return handler === "disabledGetter" ? undefined : forward;
		}
	}
	const Parent = {
		unset: UnsetParent,
		getter: DeferredParent,
		disabledGetter: DeferredParent,
		method: DelegatingParent,
	}[handler];
	const parent = new Parent();
	const delegate = view === "ordinary" || view === "paged" ? undefined : view;
	if (delegate) parent.addChild(privateDelegate(() => delegate.host, delegate.output));
	const inputHost = delegate?.host ?? parent;
	inputHost.addChild(input);
	if (scenario === "removeChild") parent.addChild(new Text("sibling", 0, 0));
	if (isPageDown) parent.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
	const viewport = view === "ordinary" ? new ScrollView(parent) : scroll;
	if (view === "ordinary") tui.setLayoutRoot(viewport);
	else body.addChild(new ScrollPage(1, () => parent));
	tui.start();
	try {
		tui.renderNow();
		if (isPageDown) {
			viewport.scrollToStart();
			tui.renderNow();
		}
		terminal.sendInput("\x1b[<0;3;1M");
		terminal.sendInput("\x1b[<0;3;1m");
		if (delegate && scenario === "removeChild") {
			assert.equal(tui.getFocusedComponent(), parent);
			inputHost.removeChild(input);
		} else if (scenario === "keepChild" || scenario === "removeChild") {
			assert.ok(tui.getFocusedComponent());
			terminal.sendInput("\x1b[102;6u");
			tui.renderNow();
			assert.equal(tui.hasOverlay(), true);
			if (scenario === "removeChild") parent.removeChild(input);
			terminal.sendInput("\x1b");
			assert.equal(tui.hasOverlay(), false);
		}
		assert.equal(reads, 0);
		if (isPageDown || scenario === "release") {
			const key = isPageDown ? "\x1b[6~" : "\x1b[97;1:3u";
			terminal.sendInput(key);
			assert.deepEqual(received, isCapturing ? [key] : []);
			assert.equal(reads, isCapturing ? 1 : 0);
			assert.equal(tui.getFocusedComponent(), isCapturing ? input : parent);
			assert.equal(viewport.scrollTop, isPageDown && !isCapturing ? 1 : 0);
			return;
		}
		terminal.sendInput("a");
		if (scenario === "removeChild") {
			assert.equal(input.getValue(), "");
			return;
		}
		assert.equal(input.getValue(), handler === "unset" || handler === "disabledGetter" ? "a" : "A");
		assert.equal(reads, handler === "getter" || handler === "disabledGetter" ? 1 : 0);
		if (delegate) assert.equal(tui.getFocusedComponent(), input);
		if (handler !== "disabledGetter") assert.equal(tui.getFocusedComponent(), handler === "unset" ? input : parent);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("container_unsetParentHandler_keepsNestedInputFocused", () => {
	assertNestedInput("ordinary", "unset");
});

it("pagedDocument_unsetParentHandler_keepsNestedInputFocused", () => {
	assertNestedInput("paged", "unset");
});

it("container_disabledParentGetter_deliversKeyOnceToNestedInput", () => {
	assertNestedInput("ordinary", "disabledGetter");
});

it("pagedDocument_disabledParentGetter_deliversKeyOnceToNestedInput", () => {
	assertNestedInput("paged", "disabledGetter");
});

for (const view of ["ordinary", "paged"] as const) {
	const subject = view === "ordinary" ? "container" : "pagedDocument";
	it(`${subject}_disabledGetterAfterSearch_deliversFirstKeyToNestedInput`, () => {
		assertNestedInput(view, "disabledGetter", "keepChild");
	});

	it(`${subject}_nestedInputRemovedDuringSearch_rejectsFirstKey`, () => {
		assertNestedInput(view, "disabledGetter", "removeChild");
	});
}

it("container_disabledParentGetter_deliversFirstPageDownToCapturingChild", () => {
	assertNestedInput("ordinary", "disabledGetter", "pageDown");
});

it("pagedDocument_disabledParentGetter_deliversFirstPageDownToCapturingChild", () => {
	assertNestedInput("paged", "disabledGetter", "pageDown");
});

it("container_disabledParentGetter_deliversFirstKeyReleaseToOptedInChild", () => {
	assertNestedInput("ordinary", "disabledGetter", "release");
});

it("pagedDocument_disabledParentGetter_deliversFirstKeyReleaseToOptedInChild", () => {
	assertNestedInput("paged", "disabledGetter", "release");
});

it("pagedDocument_uncapturedPageDown_scrollsWithoutReadingParentGetter", () => {
	assertNestedInput("paged", "getter", "pageDown", "neither");
});

it("pagedDocument_unrequestedKeyRelease_skipsParentGetter", () => {
	assertNestedInput("paged", "getter", "release", "neither");
});

it("pagedDocument_parentHandlerGetter_readsOnlyOnKeyDelivery", () => {
	assertNestedInput("paged", "getter");
});

it("pagedDocument_delegatingParentMethod_routesKeyThroughParentOnce", () => {
	assertNestedInput("paged", "method");
});

class StyledWrapper extends Container {
	readonly [PRESERVES_CHILD_LAYOUT] = true;
	foreground = 31;

	override render(width: number) {
		return super.render(width).map((line) => `\x1b[${this.foreground}m${line}\x1b[39m`);
	}
}

function privateOutput(lines: readonly string[], output: PrivateOutput) {
	if (output === "copied") return lines.slice();
	if (output === "restyled") return lines.map((line) => `\x1b[31m${line}\x1b[39m`);
	return lines;
}

function privateDelegate(activeHost: () => PrivateHost, output: PrivateOutput) {
	return {
		render: (width: number) => privateOutput(activeHost().render(width), output),
		invalidate: () => activeHost().invalidate(),
		handleMouse: (event: TuiMouseEvent) => activeHost().handleMouse(event),
	};
}

function cacheDelegateOutput(delegate: ReturnType<typeof privateDelegate>) {
	const { render, invalidate } = delegate;
	let cache: { width: number; lines: readonly string[] } | undefined;
	let hits = 0;
	delegate.render = (width) => {
		if (cache?.width === width) hits++;
		else cache = { width, lines: render(width) };
		return cache.lines;
	};
	delegate.invalidate = () => {
		cache = undefined;
		invalidate();
	};
	return () => hits;
}

function assertDisabledDelegateGetter(
	host: PrivateHost,
	view: "ordinary" | "paged" | "intrinsicScrollView" | "pagedHStack",
) {
	const { tui, terminal, body } = selectionTranscript([]);
	const input = new Input();
	host.addChild(input);
	let reads = 0;
	const intrinsic = view === "intrinsicScrollView" || view === "pagedHStack";
	const delegate = {
		...privateDelegate(() => host, intrinsic ? "copied" : "direct"),
		get handleInput() {
			reads++;
			return undefined;
		},
	};
	const cacheHits = intrinsic ? cacheDelegateOutput(delegate) : undefined;
	if (view === "ordinary") tui.setLayoutRoot(new ScrollView(delegate));
	else if (view === "intrinsicScrollView") tui.setLayoutRoot(new VStack([new ScrollView(delegate)]));
	else if (view === "pagedHStack") {
		body.addChild(new ScrollPage(1, () => new HStack([{ component: delegate, basis: terminal.columns }])));
	} else body.addChild(new ScrollPage(1, () => new VStack([delegate])));
	tui.start();
	try {
		tui.renderNow();
		if (cacheHits) assert.ok(cacheHits() > 0);
		terminal.sendInput("\x1b[<0;3;1M");
		terminal.sendInput("\x1b[<0;3;1m");
		assert.equal(reads, 0);
		terminal.sendInput("a");
		assert.equal(tui.getFocusedComponent(), input);
		terminal.sendInput("b");
		assert.equal(input.getValue(), "ab");
		assert.equal(reads, 1);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("container_intrinsicScrollViewCacheHit_deliversFirstKeyToPrivateBoxInput", () => {
	assertDisabledDelegateGetter(new Box(0, 0), "intrinsicScrollView");
});

it("pagedDocument_intrinsicHStackCacheHit_deliversFirstKeyToPrivateBoxInput", () => {
	assertDisabledDelegateGetter(new Box(0, 0), "pagedHStack");
});

function assertHiddenControl(
	host:
		| "stack"
		| "container"
		| "styled"
		| "ordinary"
		| "ordinaryGroup"
		| "implicit"
		| "private"
		| "privateChild"
		| "switchedHost",
	createHost: () => PrivateHost = () => new Box(0, 0),
	output: PrivateOutput = "direct",
	renderMode: "fresh" | "cached" | "candidates" | "cachedCandidate" | "ambiguous" = "fresh",
) {
	const { tui, terminal, body } = selectionTranscript([]);
	const events: string[] = [];
	const isPrivate = host === "private" || host === "privateChild" || host === "switchedHost";
	let isVisible = true;
	const controlLines = ["control"];
	const createControl = (render: () => string[], log: string[]) => ({
		render,
		invalidate() {},
		handleInput: (key: string) => log.push(key),
		handleMouse(event: TuiMouseEvent) {
			log.push(event.type);
			return { handled: true, focus: event.type === "press", capture: event.type === "press" };
		},
	});
	const control = createControl(() => (isVisible || host === "stack" || isPrivate ? controlLines : []), events);
	const end = new Text("end", 0, 0);
	const firstHost = createHost();
	firstHost.addChild(control);
	if (host === "privateChild") firstHost.addChild(end);
	let activeHost = firstHost;
	const delegate = privateDelegate(() => activeHost, output);
	const ambiguous = renderMode === "ambiguous";
	const isCandidateCached = renderMode === "cachedCandidate";
	const candidate = renderMode === "candidates" || isCandidateCached || ambiguous ? createHost() : undefined;
	const replacementEvents: string[] = [];
	const replacement = createControl(
		() => (candidate && (!ambiguous || isVisible) ? ["replacement"] : controlLines),
		replacementEvents,
	);
	let cacheHits = renderMode === "cached" ? cacheDelegateOutput(delegate) : undefined;
	if (candidate) {
		candidate.addChild(replacement);
		const candidateSource = privateDelegate(() => candidate, "direct");
		if (isCandidateCached) cacheHits = cacheDelegateOutput(candidateSource);
		delegate.render = (width) => {
			const next = candidateSource.render(width);
			const original = firstHost.render(width);
			return privateOutput(activeHost === candidate ? next : original, output);
		};
	}
	const page = new ScrollPage(2, () => {
		if (host === "stack") return new VStack([{ component: control, visible: () => isVisible }, end]);
		const content = host === "styled" ? new StyledWrapper() : new Container();
		content.addChild(isPrivate ? delegate : control);
		if (host !== "privateChild") content.addChild(end);
		return content;
	});
	body.addChild(page);
	if (host === "ordinaryGroup") body.addChild(new ScrollPage(1, () => new VStack([new Text("tail", 0, 0)])));
	const isOrdinary = host === "ordinary" || host === "ordinaryGroup";
	tui.start();
	try {
		tui.renderNow();
		if (candidate) assert.match(tui.getScreenLines()[0], /control/);
		terminal.sendInput("\x1b[<0;1;1M");
		const hitsBeforePaint = cacheHits?.() ?? 0;
		tui.renderNow();
		terminal.sendInput("a");
		assert.equal(tui.getFocusedComponent(), control);
		const beforeSwitch = ["press", "a"];
		if (cacheHits) {
			assert.ok(cacheHits() > hitsBeforePaint);
			terminal.sendInput("\x1b[<32;3;2M");
			beforeSwitch.push("drag");
			assert.deepEqual(events, beforeSwitch);
		}
		isVisible = false;
		if (host === "private") page.mount().removeChild(delegate);
		if (host === "privateChild") firstHost.removeChild(control);
		let visibleControl = control;
		if (host === "switchedHost") {
			visibleControl = replacement;
			activeHost = candidate ?? createHost();
			if (!candidate) activeHost.addChild(visibleControl);
			if (renderMode === "cached") delegate.invalidate();
			if (!candidate && output === "copied") activeHost.render(terminal.columns);
		}
		if (isOrdinary) body.children.splice(0, 1, control, end);
		if (host === "implicit") {
			tui.setLayoutRoot(undefined);
			tui.addChild(control);
			tui.addChild(end);
		}
		tui.renderNow();
		const expected = candidate && !ambiguous ? /replacement/ : host === "switchedHost" ? /control/ : /end/;
		assert.match(tui.getScreenLines()[0], expected);
		assert.equal(page.isMounted, !isOrdinary);
		terminal.sendInput("b");
		terminal.sendInput("\x1b[<32;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		assert.equal(tui.getFocusedComponent(), null);
		assert.deepEqual(events, beforeSwitch);
		assert.deepEqual(replacementEvents, []);
		isVisible = true;
		if (host === "private") page.mount().children.unshift(delegate);
		if (host === "privateChild") firstHost.children.unshift(control);
		tui.renderNow();
		if (candidate) assert.match(tui.getScreenLines()[0], /replacement/);
		terminal.sendInput("\x1b[<0;1;1M");
		tui.renderNow();
		terminal.sendInput("c");
		assert.equal(tui.getFocusedComponent(), visibleControl);
		terminal.sendInput("\x1b[<32;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		const fresh = ["press", "c", "drag", "release"];
		assert.deepEqual(events, visibleControl === control ? [...beforeSwitch, ...fresh] : beforeSwitch);
		assert.deepEqual(replacementEvents, visibleControl === replacement ? fresh : []);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_hiddenStackControl_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("stack");
});

it("pagedDocument_zeroHeightContainerChild_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("container");
});

it("pagedDocument_zeroHeightStyledWrapperChild_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("styled");
});

it("pagedDocument_privateHostRemoved_rejectsKeysAndCapturedMouseUntilRestored", () => {
	assertHiddenControl("private");
});

it("pagedDocument_childRemovedFromVisiblePrivateHost_rejectsKeysAndCapturedMouseUntilRestored", () => {
	assertHiddenControl("privateChild");
});

for (const { name, create } of [
	{ name: "Box", create: () => new Box(0, 0) },
	{ name: "VStack", create: () => new VStack() },
	{ name: "HStack", create: () => new HStack() },
]) {
	it(`pagedDocument_private${name}InputRemovedBeforeParentFallback_rejectsKey`, () => {
		assertNestedInput({ host: create(), output: "direct" }, "disabledGetter", "removeChild");
	});

	it(`container_disabledPrivate${name}DelegateGetter_deliversKeysToSurvivingInput`, () => {
		assertDisabledDelegateGetter(create(), "ordinary");
	});

	it(`pagedDocument_disabledPrivate${name}DelegateGetter_deliversKeysToSurvivingInput`, () => {
		assertDisabledDelegateGetter(create(), "paged");
	});

	it(`pagedDocument_twoPrivate${name}Candidates_tracksReturnedArrayInsteadOfLastRender`, () => {
		assertHiddenControl("switchedHost", create, "direct", "candidates");
	});

	for (const output of ["direct", "copied", "restyled"] as const) {
		const scenario = output === "direct" ? `private${name}` : `${output}Private${name}`;
		it(`pagedDocument_${scenario}BelowDisabledGetter_deliversKeyToNestedInput`, () => {
			assertNestedInput({ host: create(), output }, "disabledGetter");
		});

		it(`pagedDocument_${scenario}ReplacedWithIdenticalOutput_dropsFocusAndCapture`, () => {
			assertHiddenControl("switchedHost", create, output);
		});

		if (output !== "direct") {
			it(`pagedDocument_${scenario}Candidates_routesKeysAndCaptureOnlyToDisplayedHost`, () => {
				assertHiddenControl("switchedHost", create, output, "candidates");
			});

			it(`pagedDocument_${scenario}CachedBesideFreshCandidate_routesInputOnlyToDisplayedHost`, () => {
				assertHiddenControl("switchedHost", create, output, "cachedCandidate");
			});

			it(`pagedDocument_${scenario}AmbiguousCandidates_dropsFocusAndCaptureUntilDistinct`, () => {
				assertHiddenControl("switchedHost", create, output, "ambiguous");
			});

			it(`pagedDocument_${scenario}CacheHit_keepsFocusAndCaptureUntilReplacement`, () => {
				assertHiddenControl("switchedHost", create, output, "cached");
			});
		}
	}
}

it("pagedDocument_controlBecomesZeroHeightOrdinaryRow_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("ordinary");
});

it("pagedDocument_controlBecomesZeroHeightRowBesidePage_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("ordinaryGroup");
});

it("pagedDocument_controlBecomesZeroHeightImplicitRow_rejectsKeysAndCapturedMouseUntilVisibleAgain", () => {
	assertHiddenControl("implicit");
});

function assertStackControlAfterRemoval(removed: "control" | "sibling") {
	const { tui, terminal, body } = selectionTranscript([]);
	const content = new VStack();
	const sibling = new Text("end", 0, 0);
	const events: string[] = [];
	const control = {
		render: () => ["control"],
		invalidate() {},
		handleInput: (key: string) => events.push(key),
		handleMouse(event: TuiMouseEvent) {
			events.push(event.type);
			if (removed === "control" && event.type === "press") content.removeChild(control);
			return { handled: true, focus: true, capture: true };
		},
	};
	content.addChild(control);
	content.addChild(sibling);
	const page = new ScrollPage(2, () => content);
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		if (removed === "sibling") {
			assert.equal(tui.getFocusedComponent(), control);
			content.removeChild(sibling);
		} else {
			tui.renderNow();
			assert.match(tui.getScreenLines()[0], /end/);
		}
		assert.equal(page.isMounted, true);
		terminal.sendInput("b");
		terminal.sendInput("\x1b[<32;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		assert.equal(tui.getFocusedComponent(), removed === "control" ? null : control);
		assert.deepEqual(events, removed === "control" ? ["press"] : ["press", "b", "drag", "release"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_controlRemovedDuringPress_rejectsKeysAndCapturedMouse", () => {
	assertStackControlAfterRemoval("control");
});

it("pagedDocument_stackSiblingRemovedBeforePaint_keepsFocusAndCapturedMouse", () => {
	assertStackControlAfterRemoval("sibling");
});

for (const scenario of ["titleAndBox", "twoBoxes", "2IdenticalBoxes", "restyledMouseRegion"] as const) {
	it(`pagedDocument_${scenario}InPrivateDelegate_routesInputOnlyWhileVisible`, () => {
		const { tui, terminal, body } = selectionTranscript([]);
		const events: string[] = [];
		const control = {
			render: () => ["control"],
			invalidate() {},
			handleInput: (key: string) => events.push(key),
			handleMouse(event: TuiMouseEvent) {
				events.push(event.type);
				return { handled: true, focus: event.type === "press", capture: event.type === "press" };
			},
		};
		const box = new Box(0, 0);
		box.addChild(control);
		const other = new Box(0, 0);
		other.addChild(new Text(scenario === "2IdenticalBoxes" ? "control" : "other", 0, 0));
		const host = scenario === "restyledMouseRegion" ? new MouseRegion(box, () => undefined) : box;
		const above = {
			titleAndBox: [new Text("title", 0, 0)],
			twoBoxes: [other],
			"2IdenticalBoxes": [other],
			restyledMouseRegion: [],
		}[scenario];
		let shown: Component = host;
		const delegate = {
			render(width: number) {
				const lines = [...above, shown].flatMap((part) => part.render(width));
				return scenario === "restyledMouseRegion" ? privateOutput(lines, "restyled") : lines;
			},
			invalidate() {},
			handleMouse: (event: TuiMouseEvent) =>
				host.handleMouse({ ...event, y: event.y - above.length, height: event.height - above.length }),
		};
		body.addChild(
			new ScrollPage(2, () => {
				const content = new Container();
				content.addChild(delegate);
				return content;
			}),
		);
		tui.start();
		try {
			tui.renderNow();
			terminal.sendInput(`\x1b[<0;1;${above.length + 1}M`);
			assert.equal(tui.getFocusedComponent(), control);
			tui.renderNow();
			terminal.sendInput("a");
			terminal.sendInput("\x1b[<32;2;3M");
			assert.deepEqual(events, ["press", "a", "drag"]);
			shown = new Text("replacement", 0, 0);
			tui.renderNow();
			terminal.sendInput("b");
			terminal.sendInput("\x1b[<0;2;3m");
			assert.equal(tui.getFocusedComponent(), null);
			assert.deepEqual(events, ["press", "a", "drag"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

it("pagedDocument_inputToggledTwiceBeforePaint_acceptsFocusEachTime", () => {
	const { tui, terminal, body } = selectionTranscript([]);
	const content = new Container();
	const button = new Text("button", 0, 0);
	const input = new Input();
	const show = (component: Component) => {
		content.clear();
		content.addChild(component);
	};
	show(button);
	body.addChild(new ScrollPage(1, () => content));
	tui.start();
	try {
		tui.renderNow();
		for (let i = 0; i < 2; i++) {
			show(input);
			tui.setFocus(input);
			assert.equal(tui.getFocusedComponent(), input);
			terminal.sendInput("a");
			tui.renderNow();
			show(button);
			tui.setFocus(null);
			tui.renderNow();
		}
		assert.equal(input.getValue(), "aa");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_evictedControlMovedToDock_acceptsFocusBeforePaintUntilZeroHeight", () => {
	const { body, view, terminal, tui } = selectionTranscript();
	const received: string[] = [];
	let lines = ["control"];
	const control = {
		render: () => lines,
		invalidate() {},
		handleInput: (key: string) => received.push(key),
	};
	const page = new ScrollPage(1, () => new VStack([control]));
	body.addChild(page);
	const dock = new Container();
	dock.addChild(new Text("dock", 0, 0));
	tui.setLayoutRoot(
		new VStack([
			{ component: view, basis: 2 },
			{ component: dock, basis: 1 },
		]),
	);
	tui.start();
	try {
		tui.renderNow();
		view.scrollToStart();
		tui.renderNow();
		assert.equal(page.isMounted, false);
		body.removeChild(page);
		dock.clear();
		dock.addChild(control);
		tui.setFocus(control);
		assert.equal(tui.getFocusedComponent(), control);
		terminal.sendInput("a");
		assert.deepEqual(received, ["a"]);
		lines = [];
		tui.renderNow();
		terminal.sendInput("b");
		assert.equal(tui.getFocusedComponent(), null);
		assert.deepEqual(received, ["a"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_dragCaptureBeforeEviction_rejectsDetachedRelease", () => {
	const { body, view, terminal, tui } = selectionTranscript();
	const events: string[] = [];
	const control = new MouseRegion(new Text("control", 0, 0), (event) => {
		events.push(event.type);
		return event.type === "drag" ? { capture: true } : undefined;
	});
	const page = new ScrollPage(3, () => new VStack([control, new Text("middle\nend", 0, 0)]));
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;2;1M");
		terminal.sendInput("\x1b[<32;2;2M");
		view.scrollBy(-6);
		tui.renderNow();
		assert.equal(page.isMounted, false);
		terminal.sendInput("\x1b[<0;2;2m");
		assert.deepEqual(events, ["press", "drag", "drag"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

function assertOverlayCapture(host: "box" | "privateDelegate") {
	const { body, view, terminal, tui } = selectionTranscript();
	const events: string[] = [];
	const control = new MouseRegion(new Text("control", 0, 0), (event) => {
		events.push(event.type);
		return { handled: true, capture: event.type === "press" };
	});
	const page = new ScrollPage(3, () => new VStack([control, new Text("middle\nend", 0, 0)]));
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		assert.deepEqual(events, ["press", "release"]);
		view.scrollToStart();
		tui.renderNow();
		assert.equal(page.isMounted, false);
		body.removeChild(page);
		const box = new Box(0, 0);
		box.addChild(new MouseRegion(control, () => undefined));
		const content = host === "box" ? box : privateDelegate(() => box, "direct");
		const overlay = tui.showOverlay(content, { row: 0, col: 0, width: 7 });
		tui.renderNow();
		events.length = 0;
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;9;2M");
		terminal.sendInput("\x1b[<0;9;2m");
		assert.deepEqual(events, ["press", "drag", "release"]);
		events.length = 0;
		terminal.sendInput("\x1b[<0;1;1M");
		overlay.setHidden(true);
		tui.renderNow();
		terminal.sendInput("\x1b[<32;9;2M");
		terminal.sendInput("\x1b[<0;9;2m");
		assert.deepEqual(events, ["press"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_evictedControlInBoxOverlay_keepsCaptureOnlyWhileVisible", () => {
	assertOverlayCapture("box");
});

it("pagedDocument_evictedControlInPrivateDelegateOverlay_keepsCaptureOnlyWhileVisible", () => {
	assertOverlayCapture("privateDelegate");
});

it("pagedDocument_searchBeforePaint_startsAtTheMeasuredScrollDestination", () => {
	const groups = Array.from({ length: 4 }, (_, i) => Array.from({ length: 6 }, (_, j) => `page ${i} row ${j}`));
	groups[2][4] = "earlier match";
	groups[3][0] = "visible match";
	const { view } = transcript(groups, true, 7);
	const terminal = new VirtualTerminal(80, 6);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		view.scrollBy(-1);
		assert.equal(view.scrollTop, 18);
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("match");
		tui.renderNow();
		assert.equal(view.scrollTop, 17);
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /2\/2/);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_invalidateEvictedSource_refreshesActiveSearch", () => {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, "b", "c", "d"]);
	groups[0][0] = "oldword";
	const { view, document, body } = transcript(groups);
	const first = body.children[0];
	assert.ok(first instanceof ScrollPage);
	const terminal = new VirtualTerminal(80, 8);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("oldword");
		tui.renderNow();
		assert.equal(view.scrollTop, 0);
		tui.scrollToBottom();
		tui.renderNow();
		assert.equal(first.isMounted, false);
		groups[0][0] = "newword";
		document.invalidate();
		tui.renderNow();
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /No matches/);
		assert.equal(first.isMounted, false);
		tui.scrollToTop();
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /newword/);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

function assertNestedStackReuse(Stack: typeof VStack | typeof HStack) {
	const stack = new Stack([new Text("same", 0, 0)]);
	const root = new Container();
	root.addChild(new VStack([stack]));
	const before = root.render(20);
	assert.equal(root.render(20), before);
	stack.clear();
	stack.addChild(new Text("same", 0, 0));
	const after = root.render(20);
	assert.deepEqual(after, before);
	assert.notEqual(after, before);
}

it("container_unchangedNestedStack_reusesLinesUntilAnEqualChildReplacesTheOriginal", () => {
	assertNestedStackReuse(VStack);
});

it("container_unchangedNestedHStack_reusesLinesUntilAnEqualChildReplacesTheOriginal", () => {
	assertNestedStackReuse(HStack);
});

it("container_wrapperChangesOnlyForeground_refreshesThenReusesStyledLines", () => {
	const wrapper = new StyledWrapper();
	wrapper.addChild(new Text("same", 0, 0));
	const parent = new Container();
	parent.addChild(wrapper);
	const before = parent.render(4);
	wrapper.foreground = 32;
	const after = parent.render(4);
	assert.deepEqual(before, ["\x1b[31msame\x1b[39m"]);
	assert.deepEqual(after, ["\x1b[32msame\x1b[39m"]);
	assert.equal(parent.render(4), after);
});

function assertSearchStackReuse(Stack: typeof VStack | typeof HStack) {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, "b", "c", "d"]);
	const { view, body, created } = transcript(groups);
	const stackPage = new ScrollPage(3, () => new Stack([new Text("needle\nb\nc", 0, 0)]));
	body.addChild(stackPage);
	const terminal = new VirtualTerminal(80, 8);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		assert.ok(!created.includes(0));
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		tui.renderNow();
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /1\/1/);
		assert.ok(created.includes(0));
		assert.equal(stackPage.isMounted, true);
		const count = created.length;
		tui.renderNow();
		assert.equal(created.length, count);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_unchangedStackDuringSearch_doesNotRebuildColdPages", () => {
	assertSearchStackReuse(VStack);
});

it("pagedDocument_unchangedHStackDuringSearch_doesNotRebuildColdPages", () => {
	assertSearchStackReuse(HStack);
});

function assertSearchAfterRemount(replacement: string[], remount: "scroll" | "explicit" = "scroll") {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, "b", "c", "d"]);
	groups[0].unshift("extension");
	const { view, body, created, mounted } = transcript(groups);
	const page = body.children[0];
	assert.ok(page instanceof ScrollPage);
	const terminal = new VirtualTerminal(80, 8);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("extension");
		tui.renderNow();
		assert.match(stripTerminalSequences(tui.getScreenLines()[0]), /extension/);
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /1\/1/);
		if (remount === "explicit") page.unmount();
		else {
			const beforeScroll = created.length;
			tui.scrollToBottom();
			tui.renderNow();
			assert.equal(created.length - beforeScroll, 3);
		}
		groups[0].splice(0, 1, ...replacement);
		if (remount === "explicit") page.mount();
		else tui.scrollToTop();
		tui.renderNow();
		assert.ok(stripTerminalSequences(tui.getScreenLines()[0]).startsWith(groups[0][0]));
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /No matches/);
		const count = created.length;
		tui.renderNow();
		assert.equal(created.length, count);
		assert.ok(mounted.size <= 4);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_searchRemount_dropsAnEvictedConditionalRow", () => {
	assertSearchAfterRemount([]);
});

it("pagedDocument_searchRemount_reindexesChangedTextAtTheSameHeight", () => {
	assertSearchAfterRemount(["replacement"]);
});

it("pagedDocument_explicitRemountBeforePaint_reindexesChangedTextAtTheSameHeight", () => {
	assertSearchAfterRemount(["replacement"], "explicit");
});

function interiorTranscript() {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, `middle ${i}`, `end ${i}`]);
	const pages = transcript(groups);
	renderLayoutFrame(pages.view, 16, 3, () => {});
	pages.document.indexSearch(new AltScreenSearchIndex());
	renderLayoutFrame(pages.view, 16, 3, () => {});
	pages.view.scrollTo(16);
	const before = renderLayoutFrame(pages.view, 16, 3, () => {});
	assert.equal(before.lines[0].trimEnd(), "middle 5");
	return { ...pages, groups, before };
}

it("pagedDocument_roundTrip_preservesInteriorRowsAcrossConsecutiveResets", () => {
	const { view, document, before, mounted } = interiorTranscript();
	document.resetLayout();
	document.render(16);
	document.resetLayout();
	const after = renderLayoutFrame(view, 16, 3, () => {});
	assert.deepEqual(after.lines, before.lines);
	assert.equal(view.isFollowingEnd, false);
	assert.ok(mounted.size <= 4);
});

it("pagedDocument_repeatedResets_reclaimOnlyTheNewViewport", () => {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, "middle", "end"]);
	const { view, document, mounted } = transcript(groups, true, 3);
	renderLayoutFrame(view, 16, 3, () => {});
	for (const top of [0, 9, 18, 27]) {
		document.resetLayout();
		view.scrollTo(top);
		const frame = renderLayoutFrame(view, 16, 3, () => {});
		assert.equal(frame.lines[0].trimEnd(), `page ${top / 3}`);
		assert.ok(mounted.size <= 3);
	}
});

it("pagedDocument_resetBetweenRelativeMoves_boundsMountsBeforePaint", () => {
	const groups = Array.from({ length: 12 }, (_, i) => [`page ${i}`, "middle", "end"]);
	const { view, document, body, mounted, peak } = transcript(groups, true, 3);
	const end = renderLayoutFrame(view, 16, 3, () => {});
	assert.equal(end.lines[0].trimEnd(), "page 11");
	const displayed = body.children.at(-1);
	assert.ok(displayed instanceof ScrollPage);
	for (let i = 0; i < 10; i++) {
		document.resetLayout();
		assert.equal(view.scrollBy(-3), 0);
		assert.equal(displayed.isMounted, true);
	}
	assert.ok(peak() <= 5, `peak before paint: ${peak()}`);
	const frame = renderLayoutFrame(view, 16, 3, () => {});
	assert.equal(frame.lines[0].trimEnd(), "page 1");
	assert.ok(mounted.size <= 3);
});

it("pagedDocument_rebuildAfterLiveAppend_keepsMeasurementsBeforeTheChangedOrNewLastPage", () => {
	for (const append of ["extend", "new"]) {
		const { body, groups, view, before } = interiorTranscript();
		body.addChild(new Text("live", 0, 0));
		renderLayoutFrame(view, 16, 3, () => {});
		const prefix = append === "extend" ? groups.slice(0, -1) : groups;
		const tail = append === "extend" ? [...groups.at(-1)!, "live"] : ["live"];
		body.clear();
		for (const page of transcript(prefix).body.children) body.addChild(page);
		body.addChild(new ScrollPage(18, () => new VStack([new Text(tail.join("\n"), 0, 0)])));
		const after = renderLayoutFrame(view, 16, 3, () => {});
		assert.deepEqual(after.lines, before.lines);
	}
});

it("pagedDocument_equivalentRebuild_restoresInteriorRowsAndReleasesOldMounts", () => {
	const { view, body, groups, before, mounted } = interiorTranscript();
	const replacement = transcript(groups);
	body.clear();
	for (const child of replacement.body.children) body.addChild(child);
	const after = renderLayoutFrame(view, 16, 3, () => {});
	assert.deepEqual(after.lines, before.lines);
	assert.equal(mounted.size, 0);
	assert.ok(replacement.mounted.size <= 4);
});

it("pagedDocument_resetLayout_releasesLayoutWithoutUnmountingTransferredPages", () => {
	const { view, document, mounted } = transcript(
		[
			["a", "b"],
			["c", "d"],
			["e", "f"],
		],
		true,
		2,
	);
	renderLayoutFrame(view, 12, 2, () => {});
	view.scrollToMatchingPageRow(-1, /a/);
	const transferred = [...mounted];
	assert.equal(transferred.length, 2);
	assert.equal(document.lineAt(view.scrollTop)?.trimEnd(), "e");
	document.resetLayout();
	assert.deepEqual([...mounted], transferred);
	assert.equal(document.lineAt(view.scrollTop), undefined);
	for (const page of transferred) page.unmount();
	const next = renderLayoutFrame(view, 12, 2, () => {});
	assert.equal(next.lines[0].trimEnd(), "a");
	assert.equal(mounted.size, 2);
});

it("pagedDocument_invalidateSearch_refreshesColdRowsWithoutInvalidatingMountedContent", () => {
	const groups = [["old"], ["second"]];
	const { view, document, body } = transcript(groups);
	let invalidations = 0;
	const content = new Container();
	content.addChild({
		render: () => ["third"],
		invalidate: () => {
			invalidations++;
		},
	});
	const page = new ScrollPage(1, () => content);
	body.addChild(page);
	renderLayoutFrame(view, 12, 1, () => {});
	assert.equal(page.isMounted, true);
	const search = new AltScreenSearchIndex();
	document.indexSearch(search);
	assert.equal(search.searchPages("old").matches.length, 1);
	groups[0][0] = "new";
	document.invalidateSearch();
	document.indexSearch(search);
	assert.equal(search.searchPages("old").matches.length, 0);
	assert.equal(invalidations, 0);
	document.invalidate();
	assert.equal(invalidations, 1);
});

function assertStackMouseTarget(wrap: (stack: VStack) => Container) {
	const body = new Container();
	const clicks: number[][] = [];
	body.addChild(
		new ScrollPage(3, () => {
			const button = new MouseRegion(new Text("button", 0, 0), (event) => {
				if (event.type === "click") clicks.push([event.x, event.y]);
				return { handled: true };
			});
			const row = new HStack(
				[
					{ component: new Text("x", 0, 0), basis: 1 },
					{ component: button, basis: 6 },
				],
				{ gap: 1 },
			);
			return wrap(new VStack([new Text("label", 0, 0), row], { gap: 1 }));
		}),
	);
	const terminal = new VirtualTerminal(20, 3);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(new ScrollView(new PagedDocument([], body)));
	tui.start();
	try {
		tui.renderNow();
		assert.match(stripTerminalSequences(tui.getScreenLines()[2]), /^x button/);
		for (const point of ["3;2", "2;3", "3;3"]) {
			terminal.sendInput(`\x1b[<0;${point}M`);
			terminal.sendInput(`\x1b[<0;${point}m`);
		}
		assert.deepEqual(clicks, [[0, 0]]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_stackMouseTarget_ignoresGapsAndUsesTheRenderedCell", () => {
	assertStackMouseTarget((stack) => stack);
});

it("pagedDocument_wrappedStackMouseTarget_usesStackGeometryInsideAPlainContainer", () => {
	assertStackMouseTarget((stack) => {
		const wrapper = new Container();
		wrapper.addChild(stack);
		return wrapper;
	});
});

function assertPressAfterUnmount(state: "cold" | "remounted" | "sameRoot") {
	const { body, terminal, tui } = selectionTranscript([]);
	const events: string[] = [];
	const shared = new Container();
	let mounts = 0;
	const page = new ScrollPage(1, () => {
		const id = ++mounts;
		const root = state === "sameRoot" ? shared : new Container();
		if (!root.children.length) {
			root.addChild(
				new MouseRegion(new Text("button", 0, 0), (event) => {
					events.push(`${id}:${event.type}`);
					return { handled: true };
				}),
			);
		}
		return root;
	});
	body.addChild(page);
	const click = () => {
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
	};
	tui.start();
	try {
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /button/);
		page.unmount();
		if (state !== "cold") page.mount();
		click();
		assert.deepEqual(events, []);
		assert.equal(mounts, state === "cold" ? 1 : 2);
		tui.renderNow();
		click();
		const id = state === "sameRoot" ? 1 : 2;
		assert.deepEqual(events, [`${id}:press`, `${id}:release`, `${id}:click`]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_unmountedBeforePaint_rejectsClickWithoutMounting", () => {
	assertPressAfterUnmount("cold");
});

it("pagedDocument_remountedBeforePaint_rejectsClickOnBothControls", () => {
	assertPressAfterUnmount("remounted");
});

it("pagedDocument_sameRootRemountedBeforePaint_rejectsClickUntilPaint", () => {
	assertPressAfterUnmount("sameRoot");
});

async function assertStaleDrag(change: "ordinary" | "remount" | "extension") {
	const { body, terminal, tui, copied } = selectionTranscript([]);
	const events: string[] = [];
	const first = new MouseRegion(new Text("first", 0, 0), (event) => {
		events.push(event.type);
		return { handled: true };
	});
	const root = new VStack([first]);
	const page = new ScrollPage(1, () => root);
	const row = change === "extension" ? 2 : 1;
	if (change === "extension") body.addChild(new Text("start", 0, 0));
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		assert.match(tui.getScreenLines()[row - 1], /first/);
		if (change === "extension") terminal.sendInput("\x1b[<0;1;1M");
		page.unmount();
		if (change === "remount") page.mount();
		else body.children[row - 1] = new Text("other", 0, 0);
		if (change === "extension") terminal.sendInput(`\x1b[<32;5;${row}M`);
		else terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput(`\x1b[<0;5;${row}m`);
		assert.deepEqual(events, []);
		tui.renderNow();
		assert.match(tui.getScreenLines()[row - 1], change === "remount" ? /first/ : /other/);
		assert.ok(tui.getScreenLines().every((line) => !line.includes("\x1b[7m")));
		assert.equal(await tui.copyActiveSelectionToClipboard(), false);
		assert.equal(copied(), "");
	} finally {
		tui.stop({ preserveScreen: true });
	}
}

it("pagedDocument_dragAfterUnmount_doesNotSelectOrdinaryReplacement", () => {
	return assertStaleDrag("ordinary");
});

it("pagedDocument_dragAfterSameRootRemount_rejectsDispatchAndSelection", () => {
	return assertStaleDrag("remount");
});

it("pagedDocument_dragIntoReleasedPage_doesNotExtendToReplacement", () => {
	return assertStaleDrag("extension");
});

it("pagedDocument_scrollBeforePaint_keepsTheDisplayedButtonAndWordAvailable", async () => {
	const { body, view, terminal, tui, copied } = selectionTranscript();
	let clicks = 0;
	const page = new ScrollPage(3, () => {
		const button = new MouseRegion(new Text("button", 0, 0), (event) => {
			if (event.type === "click") clicks++;
			return { handled: true };
		});
		return new VStack([button, new Text("selectable\nend", 0, 0)]);
	});
	body.addChild(page);
	tui.start();
	try {
		tui.renderNow();
		view.scrollBy(-6);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		assert.equal(clicks, 1);
		for (let i = 0; i < 2; i++) {
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<0;1;2m");
		}
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied(), "selectable");
		tui.renderNow();
		assert.equal(page.children.length, 0);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_evictedFocus_doesNotRouteKeysToADetachedControl", () => {
	const { body, view, terminal, tui } = selectionTranscript();
	const received: string[] = [];
	let mounts = 0;
	body.addChild(
		new ScrollPage(3, () => {
			const id = ++mounts;
			const control = {
				render: () => ["control", "middle", "end"],
				invalidate() {},
				handleMouse: () => ({ focus: true }),
				handleInput: (key: string) => received.push(`${id}:${key}`),
			};
			return new VStack([control]);
		}),
	);
	const focus = () => {
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
	};
	tui.start();
	try {
		tui.renderNow();
		focus();
		terminal.sendInput("a");
		view.scrollBy(-6);
		tui.renderNow();
		assert.equal(tui.getFocusedComponent(), null);
		view.scrollToEnd();
		tui.renderNow();
		assert.equal(mounts, 2);
		terminal.sendInput("b");
		focus();
		terminal.sendInput("c");
		let isVisible = true;
		const overlay = tui.showOverlay(new Text("overlay", 0, 0), { visible: () => isVisible });
		view.scrollBy(-6);
		tui.renderNow();
		assert.equal(overlay.isFocused(), true);
		isVisible = false;
		terminal.sendInput("d");
		assert.equal(tui.getFocusedComponent(), null);
		assert.deepEqual(received, ["1:a", "2:c"]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_mountedMouseTarget_receivesItsLocalRowAfterScrolling", () => {
	const body = new Container();
	const clicks: number[] = [];
	body.addChild(
		new ScrollPage(4, () => {
			const content = new Container();
			content.addChild(new Text("label", 0, 0));
			content.addChild(
				new MouseRegion(new Text("a\nb\nc", 0, 0), (event) => {
					if (event.type === "click") clicks.push(event.y);
					return { handled: true };
				}),
			);
			return content;
		}),
	);
	const terminal = new VirtualTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(new ScrollView(new PagedDocument([], body), { follow: "end" }));
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		assert.deepEqual(clicks, [1]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("pagedDocument_fastScrollAcrossEmptyPages_preservesRowsAndEvictsInBothDirections", () => {
	const groups = Array.from({ length: 64 }, (_, i) =>
		i % 7 === 0 ? [] : Array.from({ length: 5 + (i % 4) }, (_, j) => `page ${i} row ${j}`),
	);
	const all = groups.flat();
	const { body, view, created, mounted } = transcript(groups);
	let frame = renderLayoutFrame(view, 40, 5, () => {});
	assert.deepEqual(created, [63, 62, 61]);
	assert.deepEqual(
		frame.lines.map((line) => stripTerminalSequences(line).trimEnd()),
		all.slice(-5),
	);
	let top = all.length - 5;
	for (const distance of [-21, -39, -70, -140, -149, 1, 24, 9, 102, 125, 200]) {
		view.scrollBy(Math.trunc(distance / 2));
		view.scrollBy(distance - Math.trunc(distance / 2));
		top = Math.max(0, Math.min(all.length - 5, top + distance));
		frame = renderLayoutFrame(view, 40, 5, () => {}, frame.renderCache);
		assert.deepEqual(
			frame.lines.map((line) => stripTerminalSequences(line).trimEnd()),
			all.slice(top, top + 5),
		);
		assert.ok(mounted.size <= 4);
	}
	assert.equal(view.isFollowingEnd, true);
	body.addChild(new Text("streaming", 0, 0));
	frame = renderLayoutFrame(view, 40, 5, () => {});
	assert.match(frame.lines[4], /streaming/);
	view.scrollToStart();
	frame = renderLayoutFrame(view, 40, 5, () => {}, frame.renderCache);
	assert.match(frame.lines[0], /page 1 row 0/);
	view.scrollToEnd();
	frame = renderLayoutFrame(view, 40, 5, () => {}, frame.renderCache);
	assert.match(frame.lines[4], /streaming/);
	assert.ok(mounted.size <= 3);
});

it("pagedDocument_rewrapAndAppend_keepsTheSameTextAtTheTop", () => {
	const { body, view } = transcript(
		Array.from({ length: 40 }, (_, i) => [`page ${i}`, "one two three four five six seven eight nine ten"]),
	);
	renderLayoutFrame(view, 12, 3, () => {});
	view.scrollBy(-17);
	const initial = renderLayoutFrame(view, 12, 3, () => {});
	renderLayoutFrame(view, 28, 3, () => {});
	body.addChild(new Text("live", 0, 0));
	const restored = renderLayoutFrame(view, 12, 3, () => {});
	assert.deepEqual(restored.lines, initial.lines);
	assert.equal(view.isFollowingEnd, false);
});

it("pagedDocument_searchAndCopy_findEvictedRowsAfterHeightCorrections", async () => {
	const groups = Array.from({ length: 40 }, (_, i) => Array.from({ length: 10 }, (_, j) => `row ${i * 10 + j}`));
	groups[2][0] = "\x1b]133;A\x07older prompt";
	const { view, mounted } = transcript(groups);
	const terminal = new VirtualTerminal(70, 8);
	let copied = "";
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => {
			copied = text;
			return true;
		},
	});
	tui.setLayoutRoot(view);
	tui.start();
	try {
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<0;7;2m");
		for (let i = 0; i < 47; i++) terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0].trimEnd(), "row 345");
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.equal(copied, "row 393");
		terminal.sendInput("\x1b[1;6A");
		tui.renderNow();
		assert.match(tui.getScreenLines()[0], /older prompt/);
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("row 179 row 180");
		tui.renderNow();
		assert.equal(view.scrollTop, 177);
		assert.ok(mounted.size <= 4);
		terminal.sendInput("\x1b");
		tui.scrollToBottom();
		tui.renderNow();
		assert.equal(view.scrollTop, 392);
		assert.ok(mounted.size <= 3);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});
