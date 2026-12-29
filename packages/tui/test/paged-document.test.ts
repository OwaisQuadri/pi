import assert from "node:assert/strict";
import { it } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { PagedDocument, ScrollPage } from "../src/components/paged-document.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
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
