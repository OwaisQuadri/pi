import { fauxAssistantMessage, fauxToolCall, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import {
	Container,
	getKeybindings,
	PagedDocument,
	resetCapabilitiesCache,
	ScrollPage,
	ScrollView,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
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
	const read = vi.fn(() => {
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
	return { error, read, content };
}

function expectOneImageIndicator({
	kind,
	phase,
}: {
	kind: "customMessage" | "toolExecution";
	phase: "immediate" | "render" | "invalidate" | "press" | "click" | "input";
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
		const preview = new Container();
		preview.addChild({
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
		});
		return preview;
	}

	let row: Container;
	if (kind === "customMessage") {
		row = new CustomMessageComponent(
			{ role: "custom", customType: "pictures", content, display: true, timestamp: 0 },
			renderer,
		);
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
	if (phase === "press" || phase === "click" || phase === "input") {
		ui.addChild(row);
		ui.start();
		onTestFinished(() => ui.stop({ preserveScreen: true }));
		ui.renderNow();
		const y = ui.getScreenLines().findIndex((line) => line.includes("waiting")) + 1;
		expect(y).toBeGreaterThan(0);
		terminal.sendInput(`\x1b[<0;2;${y}M`);
		terminal.sendInput(`\x1b[<0;2;${y}m`);
		if (phase === "input") {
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
	expect(read).toHaveBeenCalledOnce();
	expect(decodeWidth).not.toHaveBeenCalled();
	expect(() => JSON.stringify(content)).toThrow(error);
}

it("customMessage_immediateImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "customMessage", phase: "immediate" });
});

it("customMessage_renderImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "customMessage", phase: "render" });
});

it("customMessage_invalidateImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "customMessage", phase: "invalidate" });
});

it("toolExecution_immediateImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "toolExecution", phase: "immediate" });
});

it("toolExecution_renderImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "toolExecution", phase: "render" });
});

it("toolExecution_invalidateImageReadFails_showsOneIndicator", () => {
	expectOneImageIndicator({ kind: "toolExecution", phase: "invalidate" });
});

for (const kind of ["customMessage", "toolExecution"] as const) {
	for (const phase of ["press", "click", "input"] as const) {
		it(`${kind}_${phase}ImageReadFails_stopsDecoder`, () => {
			expectOneImageIndicator({ kind, phase });
		});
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
	it(`renderSessionEntries_${display}ImageReadFails_keepsScrollAndSearchUsable`, () => {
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
				runtimeHost: { session: { sessionManager, settingsManager, retryAttempt: 0 } },
			},
		);
		ui.start();
		onTestFinished(() => ui.stop({ preserveScreen: true }));
		const screen = () => stripTerminalSequences(ui.getScreenLines().join("\n"));
		const { error, read, content } = imageFixture();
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
			expect(transmissions).toHaveLength(1);
			expect(transmissions[0]).toContain(PNG);
		} else {
			expect(transmissions).toHaveLength(0);
			expect(screen().match(/\[Image: \[image\/png\] 1x1\]/g)).toHaveLength(1);
		}
		expect(read).toHaveBeenCalledOnce();

		ui.scrollToBottom();
		ui.renderNow();
		expect(chat.children.find((child) => child instanceof ScrollPage)?.isMounted).toBe(false);
		let renders = 0;
		getTool.mockReturnValue({
			renderShell: "self",
			renderResult({ content }) {
				renders++;
				const first = content.find((block) => block.type === "image");
				if (display === "inline") return { render: () => [first?.data ?? ""], invalidate: () => {} };
				return new Text(first?.data ?? "", 0, 0);
			},
		});
		const previousKeybindings = getKeybindings();
		setKeybindings(new KeybindingsManager({ "tui.altScreen.search": "ctrl+shift+f" }));
		onTestFinished(() => setKeybindings(previousKeybindings));
		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(screen()).toContain("request 0");
		expect(renders).toBeGreaterThan(0);
		expect(read).toHaveBeenCalledTimes(1 + renders);
		expect(() => JSON.stringify(sessionManager.buildSessionContext().messages)).toThrow(error);
		expect(() => JSON.stringify(sessionManager.getEntries())).toThrow(error);
	});
}
