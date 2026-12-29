import { fauxAssistantMessage, fauxToolCall, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	getKeybindings,
	Input,
	MouseRegion,
	PagedDocument,
	resetCapabilitiesCache,
	ScrollPage,
	ScrollView,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ToolRenderers } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { type SessionEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function imageFixture() {
	const error = new Error("snapshot read failed");
	const read = vi.fn<() => string>(() => {
		throw error;
	});
	const image: ImageContent = { type: "image", mimeType: "image/png", data: PNG };
	const broken = Object.defineProperty({ ...image }, "data", { get: read });
	const content: (TextContent | ImageContent)[] = [
		{ type: "text", text: "before" },
		broken,
		image,
		{ type: "text", text: "after" },
	];
	return { error, read, content, broken, image };
}

function renderToolPage(
	content: (TextContent | ImageContent)[],
	display: "inline" | "fallback",
	renderResult?: ToolRenderers["renderResult"],
	phase: "partial" | "final" = "final",
) {
	initTheme("dark");
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	onTestFinished(resetCapabilitiesCache);
	const terminal = new VirtualTerminal(80, 32);
	const ui = new TuiAltScreen(terminal);
	const tool = new ToolExecutionComponent(
		"pictures",
		"id",
		{},
		{ showImages: display === "inline", imageWidthCells: 4 },
		renderResult ? { renderShell: "self", renderResult } : undefined,
		ui,
		".",
	);
	tool.updateResult({ content, isError: false }, phase === "partial");
	const chat = new Container();
	chat.addChild(
		new ScrollPage(1, () => {
			const page = new Container();
			page.addChild(tool);
			return page;
		}),
	);
	const document = new PagedDocument([], chat);
	ui.addChild(document);
	ui.setLayoutRoot(new ScrollView(document, { primary: true, follow: "end" }));
	ui.start();
	onTestFinished(() => ui.stop({ preserveScreen: true }));
	ui.renderNow();
	return { tool, terminal, ui, screen: () => stripTerminalSequences(ui.getScreenLines().join("\n")) };
}

function previewFixture(
	scenario:
		| "replace"
		| "retain"
		| "replaceStack"
		| "retainStack"
		| "resize"
		| "click"
		| "delegate"
		| "replaceDelegate"
		| "enableInput",
) {
	const events: string[] = [];
	function preview(name: string, focus: "press" | "click" | "none" = "press"): Component {
		const input = (key: string) => events.push(`${name}:${key}`);
		return {
			render: () => [name],
			invalidate: () => {},
			handleInput: scenario === "enableInput" ? undefined : input,
			handleMouse(event) {
				events.push(`${name}:${event.type}`);
				if (scenario === "enableInput" && event.type === "press") this.handleInput = input;
				if (event.type === "press") return { focus: focus === "press", capture: true };
				return event.type === focus ? { focus: true } : { handled: true };
			},
		};
	}
	const original = preview("original", scenario === "click" ? "click" : "press");
	const replacement = preview("replacement");
	class ResponsivePreview extends Container {
		override render(width: number) {
			this.clear();
			this.addChild(new MouseRegion(width < 60 ? replacement : original, () => undefined));
			return super.render(width);
		}
	}
	const image: ImageContent = {
		type: "image",
		mimeType: "image/png",
		get data() {
			return PNG;
		},
	};
	const page = renderToolPage([image], "fallback", (_result, { expanded }, _theme, { lastComponent }) => {
		if (scenario === "resize") return lastComponent ?? new ResponsivePreview();
		if (scenario === "enableInput") return original;
		if (scenario === "replaceStack" || scenario === "retainStack") {
			const stack = lastComponent instanceof VStack ? lastComponent : new VStack();
			stack.clear();
			stack.addChild(expanded && scenario === "replaceStack" ? replacement : original);
			return stack;
		}
		if (scenario === "delegate" || scenario === "replaceDelegate") {
			if (expanded) {
				if (!(lastComponent instanceof VStack)) return replacement;
				lastComponent.clear();
				lastComponent.addChild(replacement);
				return lastComponent;
			}
			if (lastComponent) return lastComponent;
			const inner = new Container();
			inner.addChild(original);
			const host: Component = {
				render: (width) => inner.render(width),
				invalidate: () => inner.invalidate(),
				handleMouse: (event) => inner.handleMouse(event),
			};
			return scenario === "delegate" ? host : new VStack([host]);
		}
		const container = lastComponent instanceof Container ? lastComponent : new Container();
		container.clear();
		const box = new Box(0, 0);
		const child = expanded && scenario === "replace" ? replacement : original;
		box.addChild(new MouseRegion(child, () => undefined));
		if (scenario === "click") box.addChild(preview("sibling", "none"));
		container.addChild(box);
		return container;
	});
	const y = page.ui.getScreenLines().findIndex((line) => line.includes("original")) + 1;
	expect(y).toBeGreaterThan(0);
	const press = (offset = 0) => page.terminal.sendInput(`\x1b[<0;2;${y + offset}M`);
	const release = (offset = 0) => page.terminal.sendInput(`\x1b[<0;2;${y + offset}m`);
	const drag = () => page.terminal.sendInput(`\x1b[<32;3;${y}M`);
	return { ...page, events, press, release, drag };
}

it("toolExecution_reusedContainerReplacesFocusedChild_waitsForNewClick", () => {
	const { tool, ui, terminal, screen, events, press, release } = previewFixture("replace");
	press();
	release();
	terminal.sendInput("p");
	expect(events).toContain("original:p");
	events.length = 0;
	tool.setExpanded(true);
	ui.renderNow();
	expect(screen()).toContain("replacement");
	expect(ui.getFocusedComponent()).toBeNull();
	terminal.sendInput("q");
	expect(events).toEqual([]);
	press();
	release();
	terminal.sendInput("r");
	expect(events).toEqual(["replacement:press", "replacement:release", "replacement:click", "replacement:r"]);
});

it("toolExecution_reusedContainerReplacesPressedChild_dropsCapture", () => {
	const { tool, ui, events, press, drag, release } = previewFixture("replace");
	press();
	tool.setExpanded(true);
	ui.renderNow();
	drag();
	release();
	expect(events).toEqual(["original:press"]);
});

it("toolExecution_childReplacedBeforePaint_dropsFocusAndCapture", () => {
	const { tool, terminal, events, press, drag, release } = previewFixture("replace");
	press();
	tool.setExpanded(true);
	terminal.sendInput("p");
	drag();
	release();
	expect(events).toEqual(["original:press"]);
});

it("toolExecution_newPressBeforeRepaint_doesNotReviveRemovedChild", () => {
	const { tool, ui, terminal, events, press, drag, release } = previewFixture("replace");
	press();
	release();
	expect(events).toContain("original:click");
	events.length = 0;
	tool.setExpanded(true);
	press();
	ui.renderNow();
	terminal.sendInput("p");
	drag();
	release();
	expect(events).toEqual([]);
	press();
	release();
	terminal.sendInput("q");
	expect(events).toContain("replacement:q");
});

it("toolExecution_privateContainer_keepsFocusAndCaptureUntilRendererChanges", () => checkPrivateContainer("delegate"));

it("toolExecution_privateContainerInStack_dropsFocusAndCaptureWithHost", () =>
	checkPrivateContainer("replaceDelegate"));

function checkPrivateContainer(scenario: "delegate" | "replaceDelegate") {
	const { tool, ui, terminal, screen, events, press, drag, release } = previewFixture(scenario);
	press();
	ui.renderNow();
	terminal.sendInput("p");
	drag();
	expect(events).toEqual(["original:press", "original:p", "original:drag"]);
	events.length = 0;
	tool.setExpanded(true);
	ui.renderNow();
	expect(screen()).toContain("replacement");
	expect(ui.getFocusedComponent()).toBeNull();
	terminal.sendInput("q");
	release();
	expect(events).toEqual([]);
}

function renderPrivatePreview(activeHost: () => Box | VStack, outer?: Container) {
	const delegate: Component = {
		render: (width) => activeHost().render(width),
		invalidate: () => activeHost().invalidate(),
		handleMouse: (event) => activeHost().handleMouse(event),
	};
	outer?.addChild(delegate);
	return renderPreview(outer ?? delegate);
}

function renderPreview(preview: Component) {
	const { ui, terminal, screen } = renderToolPage([imageFixture().broken], "fallback", () => preview);
	const row = ui.getScreenLines().findIndex((line) => line.includes("open preview")) + 1;
	expect(row).toBeGreaterThan(0);
	const press = () => terminal.sendInput(`\x1b[<0;2;${row}M`);
	const drag = () => terminal.sendInput(`\x1b[<32;3;${row}M`);
	const release = () => terminal.sendInput(`\x1b[<0;2;${row}m`);
	return { ui, terminal, screen, press, drag, release };
}

for (const next of ["drag", "release"] as const) {
	it(`toolExecution_${next}ImmediatelyAfterCapturedChildRemoval_skipsRemovedChild`, () => {
		const events: string[] = [];
		const preview = new Container();
		const child: Component = {
			render: () => ["open preview"],
			invalidate: () => {},
			handleMouse(event) {
				events.push(event.type);
				return { handled: true, capture: event.type === "press" };
			},
		};
		preview.addChild(child);
		const page = renderPreview(preview);
		page.press();
		preview.removeChild(child);
		page[next]();
		expect(events).toEqual(["press"]);
	});
}

for (const { name, create } of [
	{ name: "Box", create: () => new Box(0, 0) },
	{ name: "VStack", create: () => new VStack() },
]) {
	it(`toolExecution_private${name}ChildRemovesItselfOnFirstPress_dropsFocusAndCapture`, () => {
		const events: string[] = [];
		const host = create();
		const child: Component = {
			render: () => ["open preview"],
			invalidate: () => {},
			handleInput: (key) => events.push(key),
			handleMouse(event) {
				events.push(event.type);
				if (event.type === "press") host.removeChild(child);
				return { handled: true, focus: true, capture: true };
			},
		};
		host.addChild(child);
		host.addChild(new Text("remaining row", 0, 0));
		const { ui, terminal, screen, press, drag, release } = renderPrivatePreview(() => host);
		press();
		expect(ui.getFocusedComponent()).toBeNull();
		terminal.sendInput("p");
		drag();
		expect(events).toEqual(["press"]);
		ui.renderNow();
		expect(screen()).toContain("remaining row");
		expect(screen()).not.toContain("open preview");
		terminal.sendInput("q");
		drag();
		release();
		expect(events).toEqual(["press"]);
	});

	it(`toolExecution_nestedPrivate${name}ReplacedWithIdenticalOutput_dropsFocusAndCapture`, () => {
		checkPrivateHostReplacement(create, new Container());
	});
	it(`toolExecution_directPrivate${name}ReplacedWithIdenticalOutput_dropsFocusAndCapture`, () => {
		checkPrivateHostReplacement(create);
	});
}

function checkPrivateHostReplacement(create: () => Box | VStack, outer?: Container) {
	const events: string[] = [];
	function createHost(label: string) {
		const host = create();
		host.addChild({
			render: () => ["open preview"],
			invalidate: () => {},
			handleInput: (key) => events.push(`${label}:${key}`),
			handleMouse(event) {
				events.push(`${label}:${event.type}`);
				return { handled: true, focus: event.type === "press", capture: event.type === "press" };
			},
		});
		return host;
	}
	let activeHost = createHost("original");
	const { ui, terminal, press, drag, release } = renderPrivatePreview(() => activeHost, outer);
	press();
	ui.renderNow();
	terminal.sendInput("p");
	drag();
	expect(events).toEqual(["original:press", "original:p", "original:drag"]);
	events.length = 0;
	activeHost = createHost("replacement");
	ui.renderNow();
	terminal.sendInput("q");
	drag();
	release();
	expect(events).toEqual([]);
	expect(ui.getFocusedComponent()).toBeNull();
	press();
	terminal.sendInput("r");
	drag();
	release();
	expect(events).toEqual(["replacement:press", "replacement:r", "replacement:drag", "replacement:release"]);
}

it("toolExecution_previewEnablesInputOnPress_receivesKeys", () => {
	const { terminal, events, press } = previewFixture("enableInput");
	press();
	terminal.sendInput("p");
	expect(events).toEqual(["original:press", "original:p"]);
});

it("toolExecution_disabledOuterGetter_sendsKeysOnlyWhileMiddleHostRemains", () => {
	const read = vi.fn(() => undefined);
	const input = vi.fn<(key: string) => void>();
	const outer = new Container();
	Object.defineProperty(outer, "handleInput", { get: read });
	const middle = Object.assign(new Container(), { handleInput: input });
	const child: Component = {
		render: () => ["open preview"],
		invalidate: () => {},
		handleMouse: (event) => ({ handled: true, focus: event.type === "press" }),
	};
	middle.addChild(child);
	outer.addChild(middle);
	const { ui, terminal } = renderToolPage([imageFixture().broken], "fallback", () => outer);
	const row = ui.getScreenLines().findIndex((line) => line.includes("open preview")) + 1;
	expect(row).toBeGreaterThan(0);
	terminal.sendInput(`\x1b[<0;2;${row}M`);
	terminal.sendInput(`\x1b[<0;2;${row}m`);
	expect(read).not.toHaveBeenCalled();
	terminal.sendInput("p");
	expect(read).toHaveBeenCalledOnce();
	expect(input).toHaveBeenCalledExactlyOnceWith("p");
	outer.removeChild(middle);
	outer.addChild(child);
	terminal.sendInput("q");
	expect(input).toHaveBeenCalledOnce();
});

it("toolExecution_disabledOuterGetter_sendsKeysOnlyWhilePrivateBoxContainsInput", () => {
	const read = vi.fn(() => undefined);
	const outer = new Container();
	Object.defineProperty(outer, "handleInput", { get: read });
	const box = new Box(0, 0);
	const input = new Input({ prompt: "open preview " });
	box.addChild(input);
	const { terminal, press, release } = renderPrivatePreview(() => box, outer);
	press();
	release();
	expect(read).not.toHaveBeenCalled();
	terminal.sendInput("p");
	expect(read).toHaveBeenCalledOnce();
	expect(input.getValue()).toBe("p");
	box.removeChild(input);
	terminal.sendInput("q");
	expect(input.getValue()).toBe("p");
});

it("toolExecution_reusedContainerKeepsNestedChild_preservesCaptureAndFocus", () => {
	const { tool, ui, terminal, events, press, drag, release } = previewFixture("retain");
	press();
	tool.setExpanded(true);
	ui.renderNow();
	drag();
	release();
	terminal.sendInput("p");
	expect(events).toEqual(["original:press", "original:drag", "original:release", "original:p"]);
});

it("toolExecution_reusedVStackKeepsChild_preservesFocusAndCapture", () => {
	const { tool, ui, terminal, events, press, drag, release } = previewFixture("retainStack");
	press();
	const focus = ui.getFocusedComponent();
	expect(focus).not.toBeNull();
	tool.setExpanded(true);
	ui.renderNow();
	expect(ui.getFocusedComponent()).toBe(focus);
	terminal.sendInput("p");
	drag();
	release();
	expect(events).toEqual(["original:press", "original:p", "original:drag", "original:release"]);
});

it("toolExecution_reusedVStackReplacesChild_dropsFocusAndCapture", () => {
	const { tool, ui, terminal, screen, events, press, drag, release } = previewFixture("replaceStack");
	press();
	tool.setExpanded(true);
	terminal.sendInput("o");
	drag();
	ui.renderNow();
	expect(screen()).toContain("replacement");
	expect(ui.getFocusedComponent()).toBeNull();
	terminal.sendInput("p");
	drag();
	release();
	expect(events).toEqual(["original:press"]);
	press();
	release();
	terminal.sendInput("q");
	expect(events).toContain("replacement:q");
});

it("toolExecution_resizeReplacesChildDuringRender_dropsFocusAndCapture", () => {
	const { ui, terminal, screen, events, press, drag, release } = previewFixture("resize");
	press();
	terminal.sendInput("p");
	terminal.resize(40, terminal.rows);
	ui.renderNow();
	expect(screen()).toContain("replacement");
	expect(ui.getFocusedComponent()).toBeNull();
	drag();
	release();
	terminal.sendInput("q");
	expect(events).toEqual(["original:press", "original:p"]);
});

it("toolExecution_resizeKeepsChildDuringRender_preservesFocusAndCapture", () => {
	const { ui, terminal, events, press, drag, release } = previewFixture("resize");
	press();
	terminal.resize(70, terminal.rows);
	ui.renderNow();
	drag();
	release();
	terminal.sendInput("p");
	expect(events).toEqual(["original:press", "original:drag", "original:release", "original:p"]);
});

it("toolExecution_siblingPressWithoutFocus_keepsChildFocusedByClick", () => {
	const { ui, terminal, events, press, release } = previewFixture("click");
	press();
	expect(ui.getFocusedComponent()).toBeNull();
	release();
	terminal.sendInput("p");
	expect(events).toEqual(["original:press", "original:release", "original:click", "original:p"]);
	events.length = 0;
	press(1);
	terminal.sendInput("q");
	release(1);
	expect(events).toEqual(["sibling:press", "original:q", "sibling:release", "sibling:click"]);
});

it("toolExecution_genericInlineFailure_reusesReadUntilResultReplacement", () => checkInlineImageRead());

it("toolExecution_rendererLeavesImageToTerminal_reusesReadUntilResultReplacement", () =>
	checkInlineImageRead(() => new Text("preview", 0, 0)));

function checkInlineImageRead(renderResult?: ToolRenderers["renderResult"]) {
	const { broken, read } = imageFixture();
	const { ui, tool, screen } = renderToolPage([broken], "inline", renderResult);
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	read.mockReturnValue(PNG);
	tool.setExpanded(true);
	ui.renderNow();
	if (renderResult) expect(screen()).toContain("preview");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	tool.updateResult({ content: [broken], isError: false });
	ui.renderNow();
	expect(read).toHaveBeenCalledTimes(2);
	expect(screen()).not.toContain("[Image unavailable]");
	expect(ui.getScreenLines().filter((line) => line.includes(PNG))).toHaveLength(1);
}

function searchHistory(terminal: VirtualTerminal, query: string) {
	const previousKeybindings = getKeybindings();
	setKeybindings(new KeybindingsManager({ "tui.altScreen.search": "ctrl+shift+f" }));
	onTestFinished(() => setKeybindings(previousKeybindings));
	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput(query);
}

for (const next of ["partial", "final"]) {
	it(`toolExecution_${next}UpdateRetainsFailedPartialImage_keepsWarningUntilSuccessfulRetry`, () => {
		const { broken, read } = imageFixture();
		const content = [broken];
		const renderResult: ToolRenderers["renderResult"] = (result, { expanded, isPartial }) => {
			if (!expanded) return new Text(isPartial ? "partial preview" : "final preview", 0, 0);
			const image = result.content.find((block) => block.type === "image");
			return new Text(image?.data === PNG ? "loaded preview" : "missing preview", 0, 0);
		};
		const { tool, ui, terminal, screen } = renderToolPage(content, "fallback", renderResult, "partial");
		expect(screen()).toContain("partial preview");
		expect(read).not.toHaveBeenCalled();
		tool.setExpanded(true);
		ui.renderNow();
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(read).toHaveBeenCalledOnce();

		tool.setExpanded(false);
		read.mockReturnValue(PNG);
		tool.updateResult({ content, isError: false }, next === "partial");
		ui.renderNow();
		expect(screen()).toContain(`${next} preview`);
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		expect(read).toHaveBeenCalledOnce();

		terminal.sendInput("\x1b");
		tool.setExpanded(true);
		ui.renderNow();
		expect(screen()).toContain("loaded preview");
		expect(screen()).not.toContain("[Image unavailable]");
		expect(read).toHaveBeenCalledTimes(2);
	});
}

function checkTruncatedImages(display: "inline" | "fallback") {
	const first = imageFixture();
	const second = imageFixture();
	const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
	lines.push("[Image unavailable]", "last line");
	const content: (TextContent | ImageContent)[] = [
		{ type: "text", text: lines.join("\n") },
		first.broken,
		first.image,
		second.broken,
	];
	const { tool, ui, terminal, screen } = renderToolPage(content, display, (result) => {
		const image = result.content.find((block) => block.type === "image");
		return new Text(image?.data ?? "", 0, 0);
	});
	expect(screen()).toContain("line 10");
	expect(screen()).not.toContain("last line");
	expect(screen()).toContain(display === "inline" ? "2 more lines" : "3 more lines");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(2);
	expect(screen()).not.toContain("[Image: [image/png] 1x1]");
	if (display === "inline") expect(ui.getScreenLines().filter((line) => line.includes(PNG))).toHaveLength(1);
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toMatch(/[12]\/2/);
	terminal.sendInput("\x1b");
	tool.setExpanded(true);
	ui.renderNow();
	expect(screen()).toContain("last line");
	expect(screen()).not.toContain("more lines");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(3);
	if (display === "inline") {
		expect(ui.getScreenLines().filter((line) => line.includes(PNG))).toHaveLength(1);
	} else {
		expect(screen()).toMatch(
			/last line.*\[Image unavailable\].*\[Image: \[image\/png\] 1x1\].*\[Image unavailable\]/s,
		);
	}
	expect(first.read).toHaveBeenCalledOnce();
	expect(second.read).toHaveBeenCalledOnce();
}

it("toolExecution_truncatedFallback_showsAndFindsEachFailedImage", () => checkTruncatedImages("fallback"));

it("toolExecution_truncatedInline_showsAndFindsEachFailedImage", () => checkTruncatedImages("inline"));

function expectOneImageIndicator({
	kind,
	phase,
}: {
	kind: "customMessage" | "toolExecution";
	phase: "immediate" | "render" | "invalidate" | "press" | "click" | "input" | "inputGetter" | "childGetter";
}) {
	initTheme("dark");
	const { error, read, content } = imageFixture();
	const terminal = new VirtualTerminal(80, 24);
	const ui = new TuiAltScreen(terminal);
	const decodeWidth = vi.fn((data: string) => String(Buffer.from(data, "base64").readUInt32BE(16)));
	function renderer({ content }: Pick<CustomMessage, "content">) {
		const image = typeof content === "string" ? undefined : content.find((block) => block.type === "image");
		const width = () => decodeWidth(image?.data ?? "");
		if (phase === "immediate") return new Text(width(), 0, 0);
		const child: Component = {
			render: () => [phase === "render" ? width() : "waiting"],
			invalidate: () => {
				if (phase === "invalidate") width();
			},
			handleMouse(event) {
				if (event.type === phase) width();
				if (event.type === "press") return { capture: true, focus: true };
				return { handled: true };
			},
			handleInput: width,
		};
		if (phase === "inputGetter" || phase === "childGetter") {
			Object.defineProperty(child, "handleInput", { get: () => (width() ? width : undefined) });
			if (phase === "inputGetter") return child;
		}
		const preview = new Container();
		preview.addChild(child);
		return preview;
	}

	let row: Container;
	if (kind === "customMessage") {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		onTestFinished(resetCapabilitiesCache);
		const custom = new CustomMessageComponent(
			{ role: "custom", customType: "pictures", content, display: true, timestamp: 0 },
			renderer,
		);
		custom.setImageWidthCells(4);
		row = custom;
	} else {
		const tool = new ToolExecutionComponent(
			"pictures",
			"id",
			{},
			{ showImages: false },
			{ renderResult: renderer },
			ui,
			".",
		);
		tool.updateResult({ content, isError: false });
		row = tool;
	}
	if (phase !== "immediate") expect(read).not.toHaveBeenCalled();
	if (phase === "invalidate") {
		expect(row.render(80).join("\n")).toContain("waiting");
		expect(read).not.toHaveBeenCalled();
		row.invalidate();
	}
	let lines: readonly string[];
	const isKeyboard = phase === "input" || phase === "inputGetter" || phase === "childGetter";
	if (phase === "press" || phase === "click" || isKeyboard) {
		ui.addChild(row);
		ui.start();
		onTestFinished(() => ui.stop({ preserveScreen: true }));
		ui.renderNow();
		const y = ui.getScreenLines().findIndex((line) => line.includes("waiting")) + 1;
		expect(y).toBeGreaterThan(0);
		expect(read).not.toHaveBeenCalled();
		terminal.sendInput(`\x1b[<0;2;${y}M`);
		terminal.sendInput(`\x1b[<0;2;${y}m`);
		if (isKeyboard) {
			expect(read).not.toHaveBeenCalled();
			terminal.sendInput("p");
		}
		ui.renderNow();
		lines = ui.getScreenLines();
	} else {
		lines = row.render(80);
	}
	const output = stripTerminalSequences(lines.join("\n"));
	expect(output).toContain("before");
	expect(output).toContain("after");
	expect(output.match(/\[Image unavailable\]/g)).toHaveLength(1);
	if (kind === "customMessage") expect(lines.filter((line) => line.includes(PNG))).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	expect(decodeWidth).not.toHaveBeenCalled();
	expect(() => JSON.stringify(content)).toThrow(error);
}

it("toolExecution_inputGetterReadsUnavailableImage_recoversOnKey", () =>
	expectOneImageIndicator({ kind: "toolExecution", phase: "inputGetter" }));

it("toolExecution_childGetterReadsUnavailableImage_recoversOnKey", () =>
	expectOneImageIndicator({ kind: "toolExecution", phase: "childGetter" }));

it("customMessage_inputGetterReadsUnavailableImage_recoversOnKey", () =>
	expectOneImageIndicator({ kind: "customMessage", phase: "inputGetter" }));

it("customMessage_childGetterReadsUnavailableImage_recoversOnKey", () =>
	expectOneImageIndicator({ kind: "customMessage", phase: "childGetter" }));

for (const kind of ["customMessage", "toolExecution"] as const) {
	for (const phase of ["immediate", "render", "invalidate"] as const) {
		it(`${kind}_${phase}ImageReadFails_showsOneIndicator`, () => expectOneImageIndicator({ kind, phase }));
	}
	for (const phase of ["press", "click", "input"] as const) {
		it(`${kind}_${phase}ImageReadFails_stopsDecoder`, () => expectOneImageIndicator({ kind, phase }));
	}
}

it("customMessage_unrelatedChildError_propagates", () => {
	initTheme("dark");
	const error = new Error("[Image unavailable]");
	const fail = () => {
		throw error;
	};
	const row = new CustomMessageComponent(
		{ role: "custom", customType: "pictures", content: imageFixture().content, display: true, timestamp: 0 },
		() => ({ render: fail, invalidate: fail }),
	);
	expect(() => row.render(80)).toThrow(error);
	expect(() => row.invalidate()).toThrow(error);
});

for (const display of ["inline", "fallback"]) {
	it(`renderSessionEntries_${display}ImageReadFails_keepsScrollAndSearchUsable`, () => checkHistoryImages("tool"));
	it(`renderSessionEntries_${display}CustomImageReadFails_keepsHealthySibling`, () => checkHistoryImages("custom"));

	function checkHistoryImages(kind: "tool" | "custom") {
		initTheme("dark");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		onTestFinished(resetCapabilitiesCache);
		const terminal = new VirtualTerminal(80, 24);
		const ui = new TuiAltScreen(terminal);
		const chat = new Container();
		const document = new PagedDocument([], chat);
		const transcript = new ScrollView(document, { primary: true, follow: "end" });
		ui.addChild(document);
		ui.setLayoutRoot(transcript);
		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.inMemory({
			terminal: { showImages: display === "inline", imageWidthCells: 4 },
			notices: { cacheMisses: false },
		});
		let renders = 0;
		function renderer({ content }: Pick<CustomMessage, "content">) {
			renders++;
			const first = typeof content === "string" ? undefined : content.find((block) => block.type === "image");
			if (display === "inline") return { render: () => [first?.data ?? ""], invalidate: () => {} };
			return new Text(first?.data ?? "", 0, 0);
		}
		const extensionRunner = { getMessageRenderer: () => renderer };
		const getTool = vi.fn<() => ToolRenderers | undefined>(() => undefined);
		const mode: { renderSessionEntries(entries: SessionEntry[]): void } = Object.assign(
			Object.create(InteractiveMode.prototype),
			{
				chatContainer: chat,
				documentContainer: document,
				ui,
				renderer: ui,
				transcriptScrollView: transcript,
				toolOutputExpanded: false,
				outputPad: 1,
				pendingTools: new Map(),
				getRegisteredToolDefinition: getTool,
				getMarkdownTransformers: () => [],
				runtimeHost: { session: { sessionManager, settingsManager, extensionRunner, retryAttempt: 0 } },
			},
		);
		ui.start();
		onTestFinished(() => ui.stop({ preserveScreen: true }));
		const screen = () => stripTerminalSequences(ui.getScreenLines().join("\n"));
		const { error, read, content, broken, image } = imageFixture();
		content.push(broken, image);
		if (kind === "custom") {
			sessionManager.appendCustomMessageEntry("pictures", content, true);
		} else {
			const call = fauxToolCall("pictures", {}, { id: "pictures" });
			sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			sessionManager.appendMessage({
				role: "toolResult",
				toolName: call.name,
				toolCallId: call.id,
				content,
				isError: false,
				timestamp: 0,
			});
		}
		for (let i = 0; i < 100; i++) {
			sessionManager.appendMessage({ role: "user", content: `request ${i}`, timestamp: 0 });
		}
		mode.renderSessionEntries(sessionManager.buildContextEntries());
		ui.renderNow();
		expect(screen()).toContain("request 99");
		expect(read).not.toHaveBeenCalled();

		ui.scrollToTop();
		ui.renderNow();
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(screen()).toContain("before");
		expect(screen()).toContain("after");
		expect(screen()).toContain("request 0");
		const transmissions = ui.getScreenLines().filter((line) => line.includes("\x1b_Ga=T"));
		if (display === "inline") {
			expect(transmissions).toHaveLength(2);
			for (const line of transmissions) {
				expect(line).toContain(PNG);
				expect(line).toContain(",c=4,");
			}
			expect(screen()).not.toContain("[Image: [image/png] 1x1]");
		} else {
			expect(transmissions).toHaveLength(0);
			expect(screen().match(/\[Image: \[image\/png\] 1x1\]/g)).toHaveLength(2);
		}
		expect(read).toHaveBeenCalledOnce();

		ui.scrollToBottom();
		ui.renderNow();
		expect(chat.children.find((child) => child instanceof ScrollPage)?.isMounted).toBe(false);
		renders = 0;
		getTool.mockReturnValue({ renderShell: "self", renderResult: renderer });
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(screen()).toContain("request 0");
		expect(renders).toBeGreaterThan(0);
		expect(read).toHaveBeenCalledTimes(1 + renders);
		expect(() => JSON.stringify(sessionManager.buildSessionContext().messages)).toThrow(error);
		expect(() => JSON.stringify(sessionManager.getEntries())).toThrow(error);
	}
}
