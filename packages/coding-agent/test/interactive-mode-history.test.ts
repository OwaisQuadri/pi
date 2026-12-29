import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import {
	type Component,
	Container,
	encodeKitty,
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
	type TuiMainScreen,
	type TuiMainScreenRenderState,
} from "@earendil-works/pi-tui";
import { assert, expect, it, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import type { EntryRenderer, MessageRenderer, ToolRenderContext, ToolRenderers } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import type { SessionEntry, UsageEntry } from "../src/core/session-manager.ts";
import { createShellRenderers } from "../src/core/tools/renderers/bash.ts";
import { writeRenderers } from "../src/core/tools/renderers/write.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { createInteractiveTuiReference, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import * as theme from "../src/modes/interactive/theme/theme.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";
import { createHarness, type HarnessOptions } from "./suite/harness.ts";

function historyFixture() {
	theme.initTheme("dark");
	const chat = new Container();
	const terminal = new VirtualTerminal(80, 18);
	const copySelection = vi.fn(async (_text: string) => true);
	const ui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false, copySelection });
	const document = new PagedDocument([], chat);
	const transcript = new ScrollView(document, { primary: true, follow: "end" });
	ui.addChild(document);
	ui.setLayoutRoot(transcript);
	const history: string[] = [];
	const editor = Object.assign(new Text("draft", 0, 0), { addToHistory: (text: string) => history.push(text) });
	ui.setFocus(editor);
	const getTool = vi.fn<(name: string) => ToolRenderers | undefined>(() => undefined);
	const pendingTools = new Map<string, unknown>();
	const session = {
		retryAttempt: 0,
		sessionId: "test-session",
		isStreaming: false,
		getRecordedEntryId: vi.fn<AgentSession["getRecordedEntryId"]>(),
		executeBash: vi.fn<AgentSession["executeBash"]>(),
		extensionRunner: {
			emitUserBash: async () => undefined,
			getEntryRenderer: vi.fn<() => EntryRenderer | undefined>(() => undefined),
			getMessageRenderer: vi.fn<() => MessageRenderer | undefined>(() => undefined),
		},
		sessionManager: { getCwd: () => process.cwd(), buildContextEntries: vi.fn<() => SessionEntry[]>() },
		settingsManager: {
			getNotices: vi.fn(() => ({ cacheMisses: false, cacheWarming: false })),
			getCodeBlockIndent: () => "",
			getShowTerminalProgress: () => false,
			getShowLinkUrls: vi.fn(() => false),
			getShowImages: vi.fn(() => false),
			getImageWidthCells: vi.fn(() => 60),
			getFullscreenCopyOnSelect: () => true,
			getFullscreenWheelScrollLines: () => "auto",
		},
	};
	const runtimeHost: { session: typeof session | AgentSession } = { session };
	const mode: {
		renderer: TuiAltScreen | TuiMainScreen;
		mainScreenRenderState?: TuiMainScreenRenderState;
		outputPad: number;
		pendingMessagesContainer: Container;
		handleBashCommand(command: string): Promise<void>;
		bindCurrentSessionExtensions(): Promise<void>;
		showTreeSelector(): void;
		handleSessionCommand(): void;
		showWarning(message: string): void;
		renderSessionEntries(entries: SessionEntry[], options?: { populateHistory: boolean }): void;
		renderKeptEntriesBelowNotice(entries: SessionEntry[], tokensBefore: number): void;
		rebuildChatFromMessages(): void;
		renderCurrentSessionState(): void;
		setToolsExpanded(isExpanded: boolean): void;
		handleEvent(event: AgentSessionEvent): Promise<void>;
		switchTuiMode(mode: "regular" | "fullscreen", restoreProgress: boolean): boolean;
		setHiddenThinkingLabel(label: string): void;
	} = Object.assign(Object.create(InteractiveMode.prototype), {
		isInitialized: true,
		chatContainer: chat,
		pendingMessagesContainer: new Container(),
		liveRows: new Set(),
		loadedResourcesContainer: new Container(),
		compactionQueuedMessages: [],
		clearStatusIndicator: () => {},
		documentContainer: document,
		ui: createInteractiveTuiReference(() => mode.renderer),
		renderer: ui,
		transcriptScrollView: transcript,
		fullscreenLayoutRoot: transcript,
		options: { tuiMode: "fullscreen" },
		themeController: { rebindTui: () => {} },
		extensionTerminalInputSubscriptions: new Set(),
		editor,
		toolOutputExpanded: false,
		outputPad: 1,
		entriesRenderedByBoundaryCompaction: new Set<string>(),
		hideThinkingBlock: true,
		footer: { invalidate: () => {} },
		programStatus: { handleEvent: () => {} },
		updatePendingMessagesDisplay: () => {},
		pendingTools,
		getRegisteredToolDefinition: getTool,
		getMarkdownTransformers: () => [],
		runtimeHost,
	});
	ui.start();
	onTestFinished(() => mode.renderer.stop({ preserveScreen: true }));
	const screen = () => {
		if (mode.renderer.mode !== "fullscreen") throw new Error("Expected fullscreen renderer");
		return stripTerminalSequences(mode.renderer.getScreenLines().join("\n"));
	};
	const click = (label: string) => {
		const lines = screen().split("\n");
		const row = lines.findIndex((line) => line.includes(label)) + 1;
		expect(row).toBeGreaterThan(0);
		terminal.sendInput(`\x1b[<0;2;${row}M`);
		terminal.sendInput(`\x1b[<0;2;${row}m`);
	};
	const pages = () => chat.children.filter((child) => child instanceof ScrollPage);
	const tools = (page: ScrollPage) => page.children.filter((child) => child instanceof ToolExecutionComponent);
	return {
		mode,
		ui,
		terminal,
		session,
		history,
		editor,
		getTool,
		pendingTools,
		chat,
		pages,
		tools,
		screen,
		click,
		runtimeHost,
		transcript,
		copySelection,
	};
}

function searchHistory(terminal: VirtualTerminal, query: string) {
	const previousKeybindings = getKeybindings();
	setKeybindings(new KeybindingsManager({ "tui.altScreen.search": "ctrl+shift+f" }));
	onTestFinished(() => setKeybindings(previousKeybindings));
	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput(query);
}

async function liveHistoryFixture(options?: HarnessOptions) {
	const fixture = historyFixture();
	const { session, cleanup } = await createHarness(options);
	onTestFinished(cleanup);
	fixture.runtimeHost.session = session;
	session.subscribe((event) => fixture.mode.handleEvent(event));
	const emit: AgentSession["_handleAgentEvent"] = Reflect.get(session, "_handleAgentEvent");
	return { ...fixture, session, emit };
}

function assistant(...content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		timestamp: 0,
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content,
	};
}

function entries(...messages: AgentMessage[]): SessionEntry[] {
	return messages.map(
		(message, i): SessionEntry => ({
			type: "message",
			message,
			id: String(i),
			parentId: i ? String(i - 1) : null,
			timestamp: new Date(0).toISOString(),
		}),
	);
}

const prompts = Array.from({ length: 100 }, (_, i) => ({
	role: "user" as const,
	content: `request ${i}`,
	timestamp: 0,
}));

function result(call: ToolCall, text = "stored result"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		timestamp: 0,
		content: [{ type: "text", text }],
		isError: false,
	};
}

test("interactiveMode_resume_keepsOldPendingToolsLazyAndRefreshesOpenSearch", async () => {
	const { mode, ui, terminal, screen, history, getTool, pendingTools } = historyFixture();
	const pending: ToolCall = { type: "toolCall", id: "pending", name: "slow", arguments: {} };
	const done: ToolCall = { type: "toolCall", id: "done", name: "fast", arguments: {} };
	mode.renderSessionEntries(entries(assistant(pending, done), ...prompts, result(done)), { populateHistory: true });
	ui.renderNow();
	const requests = prompts.map((prompt) => prompt.content);
	expect(history).toEqual(requests);
	expect(getTool).not.toHaveBeenCalled();
	expect([...pendingTools.keys()]).toEqual(["pending"]);
	expect(screen()).toContain("request 99");
	searchHistory(terminal, "live result");
	ui.renderNow();
	expect(screen()).toContain("No matches");
	await mode.handleEvent({
		type: "tool_execution_end",
		toolCallId: "pending",
		toolName: "slow",
		isError: false,
		result: { content: [{ type: "text", text: "live result" }], details: undefined },
	});
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(pendingTools.size).toBe(0);
	terminal.sendInput("\x1b[102;6u");
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("stored result");
	expect(screen()).toContain("live result");
	ui.scrollToBottom();
	ui.renderNow();
	const dump = stripTerminalSequences(ui.render(80).join("\n"));
	expect(dump).toContain("live result");
	expect(dump.match(/request \d+/g)).toEqual(requests);
	expect(history).toEqual(requests);
});

const pictureCall: ToolCall = { type: "toolCall", id: "preview", name: "pictures", arguments: {} };

function brokenImageFixture() {
	const error = new Error("snapshot read failed");
	const read = vi.fn(() => {
		throw error;
	});
	const image: ImageContent = {
		type: "image",
		mimeType: "image/png",
		get data() {
			return read();
		},
	};
	const content: ToolResultMessage["content"] = [
		{ type: "text", text: "before" },
		image,
		{ type: "text", text: "after" },
	];
	return { content, image, error, read };
}

function imagePreviewFixture(
	kind: "customMessage" | "toolExecution",
	open: (image: ImageContent, event: "click" | "input") => void,
) {
	const { mode, session, getTool, terminal, ui, screen, click } = historyFixture();
	const { content, image, error, read } = brokenImageFixture();
	function preview({ content }: Pick<CustomMessage, "content">) {
		const picture = typeof content === "string" ? undefined : content.find((block) => block.type === "image");
		assert.isDefined(picture);
		const container = new Container();
		container.addChild({
			render: () => ["open preview"],
			invalidate: () => {},
			handleMouse(event) {
				if (event.type === "press") return { capture: true, focus: true };
				if (event.type === "click") open(picture, "click");
				return { handled: true };
			},
			handleInput: () => open(picture, "input"),
		});
		return container;
	}
	if (kind === "customMessage") {
		session.extensionRunner.getMessageRenderer.mockReturnValue(preview);
		const message: CustomMessage = { role: "custom", customType: "pictures", display: true, content, timestamp: 0 };
		mode.renderSessionEntries(entries(message, ...prompts));
	} else {
		getTool.mockReturnValue({ renderShell: "self", renderResult: preview });
		mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }, ...prompts));
	}
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	expect(read).not.toHaveBeenCalled();
	return { click, terminal, ui, screen, image, read, error };
}

for (const kind of ["customMessage", "toolExecution"] as const) {
	for (const interaction of ["click", "input"]) {
		it(`${kind}_${interaction}ImageReadFails_showsOneIndicator`, () => {
			const { click, terminal, ui, screen, image, read, error } = imagePreviewFixture(kind, (picture, event) => {
				if (event === interaction) Buffer.from(picture.data, "base64").readUInt32BE(16);
			});
			click("open preview");
			if (interaction === "input") {
				expect(read).not.toHaveBeenCalled();
				terminal.sendInput("p");
			}
			ui.renderNow();
			expect(screen()).toMatch(/before.*after/s);
			expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
			expect(read).toHaveBeenCalledOnce();
			expect(() => image.data).toThrow(error);
		});
	}
}

it("customMessage_unrelatedClickError_propagates", () => {
	const error = new Error("[Image unavailable]");
	const { click } = imagePreviewFixture("customMessage", () => {
		throw error;
	});
	expect(() => click("open preview")).toThrow(error);
});

it("toolExecution_unrelatedInputError_propagates", () => {
	const error = new Error("[Image unavailable]");
	const { click, terminal } = imagePreviewFixture("toolExecution", (_picture, event) => {
		if (event === "input") throw error;
	});
	click("open preview");
	expect(() => terminal.sendInput("p")).toThrow(error);
});

it("toolExecution_callReadsUnavailableResultImage_fallsBackForBothRenderers", () => {
	const { mode, ui, screen, getTool } = historyFixture();
	const { content, read } = brokenImageFixture();
	type Context = ToolRenderContext<{ image?: ImageContent }>;
	getTool.mockReturnValue({
		renderCall(_args, _theme, { state, lastComponent }: Context) {
			return lastComponent ?? { render: () => [state.image?.data ?? "waiting"], invalidate: () => {} };
		},
		renderResult(result, _options, _theme, { state }: Context) {
			state.image = result.content.find((block) => block.type === "image");
			return new Text("custom result", 0, 0);
		},
	});
	mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }));
	expect(read).not.toHaveBeenCalled();
	ui.renderNow();
	expect(screen()).toMatch(/pictures.*before.*after/s);
	expect(screen()).not.toContain("custom result");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
});

it("customMessage_lazyImage_preservesCaptionWithoutReadingData", () => {
	const { mode, ui, screen, session } = historyFixture();
	const image: ImageContent & { caption: string } = {
		type: "image",
		mimeType: "image/png",
		data: "QUJDRA==",
		caption: "sunset",
	};
	const read = vi.fn(() => image.data);
	const lazy = Object.defineProperty({ ...image }, "data", { get: read });
	session.extensionRunner.getMessageRenderer.mockReturnValue(({ content }) => {
		if (typeof content === "string") return;
		const images = content.filter((block) => block.type === "image");
		const captions = images.map((picture: ImageContent & { caption?: string }) => picture.caption);
		return new Text(captions.join(" / "), 0, 0);
	});
	const message: CustomMessage = {
		role: "custom",
		customType: "pictures",
		display: true,
		content: [image, lazy],
		timestamp: 0,
	};
	mode.renderSessionEntries(entries(message));
	ui.renderNow();
	expect(screen()).toContain("sunset / sunset");
	expect(read).not.toHaveBeenCalled();
});

it("renderSessionEntries_userWithTypeMetadata_displaysAndRecallsPrompt", () => {
	const { mode, ui, screen, history } = historyFixture();
	const prompt = { ...prompts[0], type: "note" };
	mode.renderSessionEntries(entries(prompt), { populateHistory: true });
	ui.renderNow();
	expect(screen()).toContain(prompt.content);
	expect(history).toEqual([prompt.content]);
});

test("interactiveMode_hiddenThinkingLabel_refreshesSearchWhilePageIsCold", () => {
	const { mode, ui, terminal, screen } = historyFixture();
	mode.renderSessionEntries(entries(assistant({ type: "thinking", thinking: "reasoning" }), ...prompts));
	ui.renderNow();
	searchHistory(terminal, "new label");
	ui.renderNow();
	expect(screen()).toContain("No matches");
	mode.setHiddenThinkingLabel("new label");
	ui.renderNow();
	expect(screen()).toContain("1/1");
});

test("interactiveMode_fullscreenSwitch_discardsImagesAndRowsAboveTheRegularViewport", () => {
	const { mode, chat, terminal } = historyFixture();
	mode.switchTuiMode("regular", false);
	const image = encodeKitty("QUJDRA==", { columns: 2, rows: 1, imageId: 7, moveCursor: false });
	chat.addChild({ render: () => [image], invalidate: () => {} });
	mode.renderSessionEntries(entries(...prompts));
	chat.addChild({ render: () => [image], invalidate: () => {} });
	mode.renderer.renderNow();
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	const saved = mode.mainScreenRenderState!;
	expect(saved.previousViewportTop).toBeGreaterThan(terminal.rows);
	expect(saved.previousLines).toHaveLength(terminal.rows);
	expect(saved.previousLines.join("\n")).not.toContain("QUJDRA==");
	expect(mode.switchTuiMode("regular", false)).toBe(true);
	mode.renderer.renderNow();
	expect(mode.renderer.fullRedraws).toBe(1);
});

test("interactiveMode_regularReturn_replaysOnlyChangedScrollback", async () => {
	const { mode, chat, terminal } = historyFixture();
	mode.switchTuiMode("regular", false);
	const tail = prompts.map((prompt) => prompt.content);
	let lines = ["ab", "c", ...tail];
	chat.addChild({ render: () => lines, invalidate: () => {} });
	mode.renderer.renderNow();
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	lines = [...lines, "new tail"];
	expect(mode.switchTuiMode("regular", false)).toBe(true);
	mode.renderer.renderNow();
	expect(mode.renderer.fullRedraws).toBe(0);
	await terminal.flush();
	expect(terminal.getScrollBuffer()).toEqual(lines);
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	lines = ["a", "bc", ...tail, "new tail"];
	expect(mode.switchTuiMode("regular", false)).toBe(true);
	mode.renderer.renderNow();
	expect(mode.renderer.fullRedraws).toBe(1);
	await terminal.flush();
	expect(terminal.getScrollBuffer()).toEqual(lines);
});

it("switchTuiMode_termuxShrinksPastShortTranscript_replaysOnReturn", async () => {
	vi.stubEnv("TERMUX_VERSION", "1");
	const { mode, chat, terminal } = historyFixture();
	terminal.resize(80, 40);
	mode.switchTuiMode("regular", false);
	const lines = ["one", "two", "three", "four", "five"];
	chat.addChild({ render: () => lines, invalidate: () => {} });
	mode.renderer.renderNow();
	terminal.resize(80, 20);
	mode.renderer.renderNow();
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	expect(mode.mainScreenRenderState).toMatchObject({ previousViewportTop: 20, scrollbackDigest: undefined });
	expect(mode.switchTuiMode("regular", false)).toBe(true);
	mode.renderer.renderNow();
	expect(mode.renderer.fullRedraws).toBe(1);
	expect((await terminal.flushAndGetViewport()).slice(0, lines.length)).toEqual(lines);
});

function navigateToInteriorPrompt(initial = prompts) {
	const fixture = historyFixture();
	const { mode, ui, session, terminal, screen } = fixture;
	const persisted = entries(...initial);
	session.sessionManager.buildContextEntries.mockReturnValue(persisted);
	mode.renderSessionEntries(persisted, { populateHistory: true });
	ui.renderNow();
	searchHistory(terminal, "request 48");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	terminal.sendInput("\x1b");
	ui.renderNow();
	const row = screen()
		.split("\n")
		.findIndex((line) => line.includes("request 48"));
	expect(row).toBeGreaterThan(0);
	return { mode, session, screen, row, pages: fixture.pages };
}

it("rebuildChatFromMessages_duplicateColdPrompts_keepsTheSelectedEntryUntilRemoved", async () => {
	const { mode, ui, terminal, transcript, session, pages, screen, copySelection } = historyFixture();
	const repeated = { ...prompts[0], content: "same prompt" };
	const saved = entries(...prompts.map((prompt, index) => (index === 16 || index === 48 ? repeated : prompt)));
	mode.renderSessionEntries(saved);
	ui.renderNow();
	transcript.scrollToMatchingPageRow(-1, /same prompt/);
	const shifted = saved.slice(1);
	session.sessionManager.buildContextEntries.mockReturnValue(shifted);
	mode.rebuildChatFromMessages();
	await mode.handleEvent({ type: "message_start", message: { ...prompts[0], content: "live tail" } });
	terminal.resize(40, 18);
	ui.renderNow();
	expect(screen().split("\n")[0]).toContain("same prompt");
	expect(screen()).toContain("request 49");
	expect(pages().filter((page) => page.isMounted).length).toBeLessThanOrEqual(4);
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<0;12;1m");
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	mode.rebuildChatFromMessages();
	terminal.resize(80, 18);
	ui.renderNow();
	ui.scrollToBottom();
	ui.renderNow();
	expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
	expect(copySelection).toHaveBeenCalledWith("same prompt");
	session.sessionManager.buildContextEntries.mockReturnValue(saved.filter((entry) => entry.id !== "48"));
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(await ui.copyActiveSelectionToClipboard()).toBe(false);
	expect(pages().filter((page) => page.isMounted).length).toBeLessThanOrEqual(4);
});

test("interactiveMode_modeRoundTrip_keepsInteriorSearchResultInPlace", () => {
	const { mode, screen, row } = navigateToInteriorPrompt();
	expect(mode.switchTuiMode("regular", false)).toBe(true);
	mode.renderer.renderNow();
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	mode.renderer.renderNow();
	expect(screen().split("\n")[row]).toContain("request 48");
});

test("interactiveMode_settingsRebuild_keepsInteriorSearchResultInPlace", () => {
	const { mode, screen, row } = navigateToInteriorPrompt();
	mode.rebuildChatFromMessages();
	mode.renderer.renderNow();
	expect(screen().split("\n")[row]).toContain("request 48");
});

it("rebuildChatFromMessages_liveAppendToLastPage_keepsInteriorPromptInPlace", async () => {
	await checkInteriorPromptAfterAppend(prompts, 0);
});

it("rebuildChatFromMessages_liveAppendCreatesPage_keepsInteriorPromptInPlace", async () => {
	await checkInteriorPromptAfterAppend(prompts.slice(0, 96), 1);
});

async function resumedHistoryFixture() {
	const fixture = await liveHistoryFixture();
	const { mode, session, ui, emit } = fixture;
	for (const prompt of prompts.slice(0, 96)) session.sessionManager.appendMessage(prompt);
	mode.renderSessionEntries(session.sessionManager.buildContextEntries());
	ui.renderNow();
	async function record(message: AgentMessage) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}
	return { ...fixture, record };
}

it("rebuildChatFromMessages_liveTailBecomesPages_keepsSelectedPromptInPlace", async () => {
	const { mode, record, ui, transcript, screen } = await resumedHistoryFixture();
	for (let i = 96; i < 144; i++) await record({ ...prompts[0], content: `request ${i}` });
	ui.renderNow();
	expect(screen()).toContain("request 143");
	transcript.scrollToMatchingPageRow(-1, /request 128/);
	ui.renderNow();
	expect(screen().split("\n")[0]).toContain("request 128");
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().split("\n")[0]).toContain("request 128");
});

it("rebuildChatFromMessages_completedAssistantBecomesPaged_keepsPositionAndSelection", () =>
	checkSelectedLiveOutput("assistant"));

it("rebuildChatFromMessages_completedToolBecomesPaged_keepsPositionAndSelection", () =>
	checkSelectedLiveOutput("toolResult"));

async function checkSelectedLiveOutput(role: "assistant" | "toolResult") {
	const fixture = await resumedHistoryFixture();
	const { mode, session, emit, record, ui, transcript, screen, terminal, copySelection } = fixture;
	for (let i = 0; i < 24; i++) {
		await record({ ...prompts[0], content: `live request ${i}` });
		const message = assistant({ type: "text", text: `response ${i}` });
		if (role === "assistant" || i !== 16) {
			message.stopReason = "stop";
			await record(message);
			continue;
		}
		const call: ToolCall = { type: "toolCall", name: "lookup", id: "lookup", arguments: {} };
		await emit({ type: "message_start", message });
		message.content.push(call);
		await emit({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: message },
		});
		await emit({ type: "message_end", message });
		const output = result(call, "result 16");
		const tool = { toolCallId: call.id, toolName: call.name };
		await emit({ type: "tool_execution_start", ...tool, args: call.arguments });
		await emit({
			type: "tool_execution_end",
			...tool,
			result: { content: output.content, details: undefined },
			isError: false,
		});
		await record(output);
	}
	ui.renderNow();
	const selected = role === "assistant" ? "response 16" : "result 16";
	transcript.scrollToMatchingPageRow(-1, new RegExp(selected));
	ui.renderNow();
	const first = screen().split("\n")[0];
	expect(first).toContain(selected);
	const column = first.indexOf(selected) + 1;
	terminal.sendInput(`\x1b[<0;${column};1M`);
	terminal.sendInput(`\x1b[<0;${column + selected.length - 1};1m`);
	expect(ui.hasActiveSelection()).toBe(true);
	session.settingsManager.setNotice("cacheWarming", true);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().split("\n")[0]).toContain(selected);
	expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
	expect(copySelection).toHaveBeenCalledWith(selected);
}

async function checkInteriorPromptAfterAppend(initial: typeof prompts, addedPages: number) {
	const { mode, session, screen, row, pages } = navigateToInteriorPrompt(initial);
	const originalPages = pages().length;
	const message = { ...prompts[0], content: "appended request" };
	await mode.handleEvent({ type: "message_start", message });
	mode.renderer.renderNow();
	session.getRecordedEntryId.mockReturnValue(String(initial.length));
	session.sessionManager.buildContextEntries.mockReturnValue(entries(...initial, message));
	mode.rebuildChatFromMessages();
	mode.renderer.renderNow();
	expect(pages()).toHaveLength(originalPages + addedPages);
	expect(screen().split("\n")[row]).toContain("request 48");
}

test("interactiveMode_fullscreenHistory_mountsOnceInRegularMode", () => {
	checkRegularHistoryMount("fullscreen");
});

test("interactiveMode_regularHistory_mountsOnceInRegularMode", () => {
	checkRegularHistoryMount("regular");
});

function checkRegularHistoryMount(initial: "fullscreen" | "regular") {
	const { mode, chat, pages, history, editor, pendingTools } = historyFixture();
	if (initial === "regular") mode.switchTuiMode("regular", false);
	const bash: AgentMessage = {
		role: "bashExecution",
		command: "echo hello",
		output: "hello",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
	};
	const call: ToolCall = { type: "toolCall", id: "pending", name: "slow", arguments: {} };
	mode.renderSessionEntries(entries(bash, assistant(call), ...prompts), { populateHistory: true });
	const pending = pendingTools.get(call.id);
	const live = new Text("live tail", 0, 0);
	chat.addChild(live);
	mode.renderer.renderNow();
	const first = pages()[0];
	if (initial === "fullscreen") {
		expect(first.children).toHaveLength(0);
		expect(mode.switchTuiMode("regular", false)).toBe(true);
	}
	const mounted = first.children[0];
	expect(mounted).toBeDefined();
	const requests = vi.spyOn(mode.renderer, "requestRender");
	mode.renderer.renderNow();
	mode.renderer.renderNow();
	expect(requests).not.toHaveBeenCalled();
	expect(first.children[0]).toBe(mounted);
	expect(stripTerminalSequences(mode.renderer.render(80).join("\n"))).toContain("echo hello");
	expect(mode.switchTuiMode("fullscreen", false)).toBe(true);
	mode.renderer.renderNow();
	expect(first.children).toHaveLength(0);
	expect(pages().at(-1)?.children.length).toBeGreaterThan(0);
	expect(chat.children.at(-1)).toBe(live);
	expect(mode.renderer.getFocusedComponent()).toBe(editor);
	expect(pendingTools.get(call.id)).toBe(pending);
	expect(history).toEqual(prompts.map((prompt) => prompt.content));
}

test("interactiveMode_historyTool_keepsOneTimerThroughEvictionAndRebuild", async () => {
	await checkPendingTool("history");
});

test("interactiveMode_liveTool_keepsOneTimerThroughEvictionAndRebuild", async () => {
	await checkPendingTool("live");
});

async function checkPendingTool(source: "history" | "live") {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const { mode, ui, session, getTool, pages, tools, screen } = historyFixture();
		getTool.mockReturnValue(createShellRenderers("$"));
		session.settingsManager.getShowImages.mockReturnValue(true);
		const call: ToolCall = { type: "toolCall", id: "pending", name: "bash", arguments: { command: "echo" } };
		const persisted = entries(assistant(call), ...prompts);
		session.sessionManager.buildContextEntries.mockReturnValue(persisted);
		if (source === "history") {
			mode.renderSessionEntries(persisted, { populateHistory: true });
			ui.renderNow();
			ui.scrollToTop();
			ui.renderNow();
		}
		const tool = { toolCallId: call.id, toolName: call.name, args: call.arguments };
		const timers = vi.getTimerCount();
		await mode.handleEvent({ type: "tool_execution_start", ...tool });
		await mode.handleEvent({
			type: "tool_execution_update",
			...tool,
			partialResult: { content: [{ type: "text", text: "partial" }], details: undefined },
		});
		expect(vi.getTimerCount()).toBe(timers + 1);
		if (source === "live") mode.rebuildChatFromMessages();
		ui.renderNow();
		ui.scrollToTop();
		ui.renderNow();
		const active = tools(pages()[0])[0];
		expect(screen()).toContain("partial");
		ui.scrollToBottom();
		ui.renderNow();
		expect(pages()[0].children).toHaveLength(0);
		session.settingsManager.getShowImages.mockReturnValue(false);
		session.settingsManager.getImageWidthCells.mockReturnValue(24);
		mode.outputPad = 3;
		ui.scrollToTop();
		ui.renderNow();
		expect(tools(pages()[0])[0]).toBe(active);
		expect(active).toMatchObject({ showImages: false, imageWidthCells: 24, outputPad: 3 });
		expect(screen()).toContain("   $ echo");
		mode.rebuildChatFromMessages();
		ui.renderNow();
		expect(tools(pages()[0])[0]).toBe(active);
		expect(vi.getTimerCount()).toBe(timers + 1);
		ui.scrollToBottom();
		ui.renderNow();
		await mode.handleEvent({
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			isError: false,
			result: { content: [{ type: "text", text: "finished" }], details: undefined },
		});
		expect(vi.getTimerCount()).toBe(timers);
		ui.scrollToTop();
		ui.renderNow();
		expect(screen()).toContain("finished");
		expect(tools(pages()[0])[0]).not.toBe(active);
		expect(vi.getTimerCount()).toBe(timers);
	} finally {
		vi.useRealTimers();
	}
}

it("rebuildChatFromMessages_delayedUser_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("User"));

it("rebuildChatFromMessages_delayedCustom_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("Custom"));

it("rebuildChatFromMessages_delayedHiddenCustom_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("HiddenCustom"));

it("rebuildChatFromMessages_selfUnsubscribingHandler_showsOnlyTheFinalPrompt", () =>
	checkDelayedPrompt("User", "once"));

it("handleEvent_delayedUnchangedSkill_keepsClickedExpansion", () => checkDelayedSkill("noResult"));

it("handleEvent_delayedPassThroughSkill_keepsClickedExpansion", () => checkDelayedSkill("passThrough"));

async function checkDelayedSkill(handlerResult: "noResult" | "passThrough") {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { emit, ui, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.on("message_end", async ({ message }) => {
					paused.resolve();
					await release.promise;
					if (handlerResult === "passThrough") return { message };
				});
			},
		],
	});
	const message = { ...prompts[0], content: '<skill name="demo" location="demo.md">\nskill body\n</skill>' };
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	try {
		await paused.promise;
		ui.renderNow();
		expect(screen()).not.toContain("skill body");
		click("[skill]");
		ui.renderNow();
		expect(screen()).toContain("skill body");
	} finally {
		release.resolve();
		await ending;
	}
	ui.renderNow();
	expect(screen().match(/skill body/g)).toHaveLength(1);
}

async function checkDelayedPrompt(kind: "User" | "Custom" | "HiddenCustom", lifetime: "once" | "session" = "session") {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { mode, session, emit, ui, screen, history, editor } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				const unsubscribe = pi.on("message_end", async ({ message }) => {
					if (lifetime === "once") unsubscribe();
					paused.resolve();
					await release.promise;
					if (message.role === "user") return { message: { ...message, content: "final prompt" } };
					if (message.role === "custom") {
						return { message: { ...message, content: "final prompt", display: kind !== "HiddenCustom" } };
					}
				});
			},
		],
	});
	const message: AgentMessage =
		kind === "User"
			? { role: "user", content: "original prompt", timestamp: 0 }
			: { role: "custom", customType: "note", content: "original prompt", display: true, timestamp: 0 };
	if (kind === "User") editor.addToHistory("original prompt");
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	try {
		await paused.promise;
		mode.rebuildChatFromMessages();
		ui.renderNow();
		expect(screen().match(/original prompt/g)).toHaveLength(1);
	} finally {
		release.resolve();
		await ending;
	}
	expect(session.getRecordedEntryId(message)).toBe(session.sessionManager.getLeafId());
	for (const rebuild of [false, true]) {
		if (rebuild) mode.rebuildChatFromMessages();
		ui.renderNow();
		expect(screen()).not.toContain("original prompt");
		expect(screen().match(/final prompt/g) ?? []).toHaveLength(kind === "HiddenCustom" ? 0 : 1);
	}
	expect(history).toEqual(kind === "User" ? ["original prompt"] : []);
}

it("rebuildChatFromMessages_deferredIdenticalCommands_reconcilesEachReceiptOnce", async () => {
	const { mode, ui, runtimeHost, chat, screen } = historyFixture();
	const harness = await createHarness();
	onTestFinished(harness.cleanup);
	const { session } = harness;
	runtimeHost.session = session;
	const streaming = vi.spyOn(session, "isStreaming", "get").mockReturnValue(false);
	vi.spyOn(session.extensionRunner, "emitUserBash").mockResolvedValue({
		operations: {
			async exec(_command, _cwd, options) {
				streaming.mockReturnValue(true);
				options.onData(Buffer.from("output"));
				return { exitCode: 0 };
			},
		},
	});
	await mode.handleBashCommand("same");
	const direct = chat.children[0];
	await mode.handleBashCommand("same");
	const pending = mode.pendingMessagesContainer.children[0];
	for (let i = 0; i < 2; i++) {
		mode.rebuildChatFromMessages();
		expect(chat.children).toEqual([direct]);
		expect(mode.pendingMessagesContainer.children).toEqual([pending]);
	}
	const flush: AgentSession["_flushPendingBashMessages"] = Reflect.get(session, "_flushPendingBashMessages");
	flush.call(session);
	streaming.mockReturnValue(false);
	await mode.handleEvent({ type: "agent_settled", aborted: false });
	expect(chat.children).toEqual([direct, pending]);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().match(/\$ same/g)).toHaveLength(2);
	expect(mode.pendingMessagesContainer.children).toHaveLength(0);
});

it("rebuildChatFromMessages_directBash_preservesOneRunningRow", async () => {
	await checkRunningBash("direct");
});

it("rebuildChatFromMessages_deferredBash_preservesOneRunningRow", async () => {
	await checkRunningBash("deferred");
});

async function checkRunningBash(placement: "direct" | "deferred") {
	const deferred = placement === "deferred";
	const { mode, ui, chat, session, screen } = historyFixture();
	const persisted = entries(...prompts);
	session.sessionManager.buildContextEntries.mockReturnValue(persisted);
	mode.renderSessionEntries(persisted);
	session.isStreaming = deferred;
	const started = Promise.withResolvers<((chunk: string) => void) | undefined>();
	const finish = Promise.withResolvers<void>();
	session.executeBash.mockImplementation(async (_command, onChunk) => {
		started.resolve(onChunk);
		await finish.promise;
		return { output: "first\nsecond", exitCode: 7, cancelled: false, truncated: false };
	});
	const running = mode.handleBashCommand("example");
	const target = deferred ? mode.pendingMessagesContainer : chat;
	let row: Component;
	try {
		const append = await Promise.race([started.promise, running]);
		if (!append) throw new Error("Expected a bash output callback");
		row = target.children[target.children.length - 1];
		append("first\n");
		mode.rebuildChatFromMessages();
		expect(target.children.at(-1)).toBe(row);
		expect(chat.children.includes(row)).toBe(!deferred);
		expect(stripTerminalSequences(row.render(80).join("\n"))).toContain("first");
		append("second");
	} finally {
		finish.resolve();
		await running;
	}
	if (deferred) await mode.handleEvent({ type: "agent_settled", aborted: false });
	ui.renderNow();
	expect(mode.pendingMessagesContainer.children).toHaveLength(0);
	expect(chat.children.at(-1)).toBe(row);
	expect(screen().match(/\$ example/g)).toHaveLength(1);
	expect(screen()).toContain("first");
	expect(screen()).toContain("second");
	expect(screen()).toContain("(exit 7)");
}

it("handleBashCommand_selectorTreeNavigation_keepsRunningOutput", () => checkTreeNavigation("selector"));

it("handleBashCommand_extensionTreeNavigation_keepsRunningOutput", () => checkTreeNavigation("extension"));

async function checkTreeNavigation(route: "selector" | "extension") {
	const { mode, runtimeHost, ui, editor, screen, history } = historyFixture();
	const harness = await createHarness({ settings: { branchSummary: { skipPrompt: true } } });
	onTestFinished(harness.cleanup);
	const { session, sessionManager } = harness;
	runtimeHost.session = session;
	vi.spyOn(harness.settingsManager, "isProjectTrusted").mockReturnValue(true);
	editor.setText("");
	Object.assign(editor, { getText: () => editor.render(80).join("\n").trim() });
	Object.assign(mode, { defaultEditor: editor, editorContainer: new Container() });
	if (route === "extension") {
		vi.spyOn(theme, "setRegisteredThemes").mockImplementation(() => {});
		Object.assign(mode, {
			setupAutocompleteProvider: () => {},
			setupExtensionShortcuts: () => {},
			showLoadedResources: () => {},
			showStartupNoticesIfNeeded: () => {},
		});
		await mode.bindCurrentSessionExtensions();
	}
	sessionManager.appendMessage(prompts[0]);
	const target = sessionManager.appendMessage(prompts[1]);
	mode.renderSessionEntries(sessionManager.buildContextEntries());
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	vi.spyOn(session.extensionRunner, "emitUserBash").mockResolvedValue({
		operations: {
			async exec(_command, _cwd, options) {
				options.onData(Buffer.from("first chunk\n"));
				started.resolve();
				await finish.promise;
				options.onData(Buffer.from("second chunk"));
				return { exitCode: 7 };
			},
		},
	});
	const running = mode.handleBashCommand("example");
	try {
		await Promise.race([started.promise, running]);
		ui.renderNow();
		expect(screen()).toMatch(/request 1.*\$ example.*first chunk/s);
		if (route === "selector") {
			mode.showTreeSelector();
			const selector = ui.getFocusedComponent();
			assert.instanceOf(selector, TreeSelectorComponent);
			await selector.getTreeList().onSelect?.(target);
		} else {
			await session.extensionRunner.createCommandContext().navigateTree(target);
		}
		ui.renderNow();
		expect(history).toEqual(["request 0"]);
		expect(editor.render(80).join("\n")).toContain("request 1");
		expect(screen()).not.toContain("request 1");
		expect(screen()).toMatch(/request 0.*\$ example.*first chunk/s);
	} finally {
		finish.resolve();
		await running;
	}
	ui.renderNow();
	expect(screen().match(/\$ example/g)).toHaveLength(1);
	expect(screen()).toMatch(/first chunk.*second chunk.*\(exit 7\)/s);
}

it("handleEvent_boundaryCompaction_preservesOnlyUnrecordedBash", () => checkBashDuringCompaction("boundary"));

it("handleEvent_manualCompaction_preservesOnlyUnrecordedBash", () => checkBashDuringCompaction("manual"));

async function checkBashDuringCompaction(route: "boundary" | "manual") {
	const { mode, session, chat, ui, screen } = historyFixture();
	const kept = entries(prompts[0])[0];
	const summary: SessionEntry = {
		type: "compaction",
		id: "summary",
		parentId: kept.id,
		timestamp: kept.timestamp,
		summary: "summary",
		firstKeptEntryId: kept.id,
		tokensBefore: 1200,
	};
	const after = { ...entries(prompts[1])[0], id: "after", parentId: summary.id };
	session.sessionManager.buildContextEntries.mockReturnValue([summary, kept, after]);
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	session.executeBash.mockImplementation(async (_command, append, options) => {
		append?.("before\n");
		started.resolve();
		await finish.promise;
		append?.("later");
		if (options?.receipt) options.receipt.entryId = "saved";
		return { output: "before\nlater", exitCode: 0, cancelled: false, truncated: false };
	});
	const running = mode.handleBashCommand("long");
	try {
		await started.promise;
		const row = chat.children[0];
		if (route === "manual") {
			await mode.handleEvent({
				type: "compaction_end",
				reason: "manual",
				result: summary,
				aborted: false,
				willRetry: false,
			});
		} else {
			await mode.handleEvent({ type: "entry_appended", entry: summary });
			await mode.handleEvent({ type: "entry_appended", entry: after });
		}
		expect(chat.children.at(-1)).toBe(row);
		mode.rebuildChatFromMessages();
		expect(chat.children.at(-1)).toBe(row);
		const dump = stripTerminalSequences(ui.render(80).join("\n"));
		expect(dump).toMatch(/earlier messages compacted.*request 0.*\[compaction\].*request 1.*\$ long.*before/s);
	} finally {
		finish.resolve();
		await running;
	}
	ui.renderNow();
	expect(screen()).toContain("later");
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).not.toContain("$ long");
}

it("handleBashCommand_settlesBeforeCompletion_movesOneRunningRowToChat", async () => {
	const { mode, session, chat } = historyFixture();
	session.sessionManager.buildContextEntries.mockReturnValue([]);
	session.isStreaming = true;
	session.executeBash.mockImplementation(async (_command, _append, options) => {
		const row = mode.pendingMessagesContainer.children[0];
		session.isStreaming = false;
		await mode.handleEvent({ type: "agent_settled", aborted: false });
		mode.rebuildChatFromMessages();
		expect(chat.children).toEqual([row]);
		if (options?.receipt) options.receipt.entryId = "saved";
		return { output: "", exitCode: undefined, cancelled: true, truncated: false };
	});
	await mode.handleBashCommand("stop");
	expect(mode.pendingMessagesContainer.children).toHaveLength(0);
	expect(stripTerminalSequences(chat.render(80).join("\n"))).toContain("(cancelled)");
	mode.rebuildChatFromMessages();
	expect(chat.children).toHaveLength(0);
});

it("handleBashCommand_rejectedExecution_releasesPendingOwnership", async () => {
	const { mode, session, chat } = historyFixture();
	session.isStreaming = true;
	session.executeBash.mockRejectedValue(new Error("failure"));
	session.sessionManager.buildContextEntries.mockReturnValue([]);
	await mode.handleBashCommand("fail");
	expect(stripTerminalSequences(chat.render(80).join("\n"))).toContain("Bash command failed: failure");
	mode.rebuildChatFromMessages();
	await mode.handleEvent({ type: "agent_settled", aborted: true });
	expect(chat.children).toHaveLength(0);
	expect(mode.pendingMessagesContainer.children).toHaveLength(0);
});

it("renderCurrentSessionState_sessionSwap_ignoresLateRowsAndFailures", async () => {
	const { mode, session, runtimeHost, ui, screen } = historyFixture();
	const harness = await createHarness();
	onTestFinished(harness.cleanup);
	vi.spyOn(harness.settingsManager, "isProjectTrusted").mockReturnValue(true);
	harness.sessionManager.appendMessage(prompts[1]);
	await mode.handleEvent({ type: "message_start", message: prompts[0] });
	session.executeBash.mockImplementation(async (_command, append) => {
		runtimeHost.session = harness.session;
		mode.renderCurrentSessionState();
		append?.("old output");
		throw new Error("stale failure");
	});
	await mode.handleBashCommand("old command");
	ui.renderNow();
	expect(screen()).toContain("request 1");
	expect(screen()).not.toMatch(/old|stale|request 0/);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).not.toMatch(/old|stale|request 0/);
});

it("rebuildChatFromMessages_linkSetting_refreshesStreamingAndFinalMarkdown", async () => {
	const { mode, ui, chat, session, screen } = historyFixture();
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	onTestFinished(resetCapabilitiesCache);
	session.sessionManager.buildContextEntries.mockReturnValue(entries(...prompts));
	const text = "[Guide](https://example.com/guide)";
	await mode.handleEvent({ type: "message_start", message: assistant({ type: "text", text }) });
	const streaming = chat.children.at(-1);
	ui.renderNow();
	expect(screen()).toContain("Guide");
	expect(screen()).not.toContain("https://example.com/guide");
	session.settingsManager.getShowLinkUrls.mockReturnValue(true);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(chat.children.at(-1)).toBe(streaming);
	expect(screen()).toContain("Guide (https://example.com/guide)");
	const message = assistant({ type: "text", text: `${text} complete` });
	message.stopReason = "stop";
	await mode.handleEvent({ type: "message_end", message });
	ui.renderNow();
	expect(screen()).toContain("Guide (https://example.com/guide) complete");
});

it("rebuildChatFromMessages_parallelToolStillRunning_keepsCompletedResultUntilPersistence", async () => {
	const { mode, ui, session, screen, pendingTools } = historyFixture();
	const first: ToolCall = { type: "toolCall", id: "a", name: "fast", arguments: {} };
	const second: ToolCall = { type: "toolCall", id: "b", name: "slow", arguments: {} };
	const message = assistant(first, second);
	const firstResult = result(first, "fast output");
	const secondResult = result(second, "slow output");
	mode.renderSessionEntries(entries(...prompts));
	session.sessionManager.buildContextEntries.mockReturnValue(entries(...prompts, message));
	for (const call of [first, second]) {
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: {} });
	}
	const finish = (output: ToolResultMessage) =>
		mode.handleEvent({
			type: "tool_execution_end",
			toolCallId: output.toolCallId,
			toolName: output.toolName,
			result: { content: output.content, details: undefined },
			isError: output.isError,
		});
	await finish(firstResult);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).toContain("fast output");
	expect([...pendingTools.keys()]).toEqual([second.id]);
	await finish(secondResult);
	ui.renderNow();
	expect(screen()).toContain("fast output");
	expect(screen()).toContain("slow output");
	expect(pendingTools.size).toBe(0);
	await mode.handleEvent({ type: "message_end", message: firstResult });
	await mode.handleEvent({ type: "message_end", message: secondResult });
	session.sessionManager.buildContextEntries.mockReturnValue(
		entries(...prompts, message, firstResult, secondResult, assistant({ ...first })),
	);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().match(/fast output/g)).toHaveLength(1);
	expect(screen()).toContain("slow output");
	expect([...pendingTools.keys()]).toEqual([first.id]);
});

it("renderSessionEntries_alternatingCacheWarmingNotes_pagesTotalsAndMergesLiveTail", async () => {
	const { mode, ui, session, chat, pages, screen } = historyFixture();
	session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: true });
	const { provider, model, usage } = assistant();
	usage.cost.total = 0.125;
	const warms = Array.from(
		{ length: 65 * 3 },
		(_, i): UsageEntry => ({
			type: "usage",
			id: String(i),
			parentId: i ? String(i - 1) : null,
			timestamp: new Date(0).toISOString(),
			provider,
			model,
			kind: "cache_warm",
			note: Math.floor(i / 3) % 2 === 0 ? "alpha" : "beta",
			usage,
		}),
	);
	const hidden: SessionEntry = {
		type: "custom",
		customType: "hidden",
		id: "between",
		parentId: warms[warms.length - 2].id,
		timestamp: warms[0].timestamp,
	};
	session.extensionRunner.getEntryRenderer.mockReturnValue(() => undefined);
	mode.renderSessionEntries([...warms.slice(0, -1), hidden, warms[warms.length - 1], { ...hidden, id: "tail" }]);
	ui.renderNow();
	expect(pages()).toHaveLength(4);
	expect(pages()[0].children).toHaveLength(0);
	expect(chat.children).toHaveLength(pages().length + 2);
	expect(screen()).toContain("Cache warmed (alpha): $0.375");
	await mode.handleEvent({ type: "entry_appended", entry: { ...warms[0], id: "live" } });
	ui.renderNow();
	expect(screen()).toContain("Cache warmed (alpha): $0.500");
	const dump = stripTerminalSequences(ui.render(80).join("\n"));
	expect(dump.match(/Cache warmed/g)).toHaveLength(65);
	expect(dump.match(/Cache warmed \(alpha\): \$0\.375/g)).toHaveLength(32);
	expect(dump.match(/Cache warmed \(beta\): \$0\.375/g)).toHaveLength(32);
});

it("renderSessionEntries_visibleCustomEntry_splitsWarmingWithoutRenderingUnrelatedColdEntries", () => {
	const { mode, ui, session, screen } = historyFixture();
	session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: true });
	const { provider, model, usage } = assistant();
	usage.cost.total = 0.125;
	const warm: UsageEntry = {
		type: "usage",
		id: "warm",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		provider,
		model,
		kind: "cache_warm",
		usage,
	};
	const custom: SessionEntry = {
		type: "custom",
		customType: "extension",
		id: "separator",
		parentId: warm.id,
		timestamp: warm.timestamp,
	};
	const render = vi.fn<EntryRenderer>((entry) => new Text(entry.id, 0, 0));
	session.extensionRunner.getEntryRenderer.mockReturnValue(render);
	mode.renderSessionEntries([
		{ ...warm, id: "cold warm" },
		{ ...custom, id: "cold" },
		...entries(...prompts),
		warm,
		custom,
		{ ...warm, id: "last" },
	]);
	ui.renderNow();
	expect(render.mock.calls.some(([entry]) => entry.id === "cold")).toBe(false);
	expect(screen()).toContain("separator");
	expect(screen().match(/Cache warmed: \$0\.125/g)).toHaveLength(2);
});

test("interactiveMode_streamingRebuild_rendersPersistedCacheWarmingOnlyWhenEnabled", async () => {
	const { mode, ui, session, screen, chat, pendingTools } = historyFixture();
	const call: ToolCall = { type: "toolCall", id: "stream", name: "slow", arguments: {} };
	const message = assistant({ type: "text", text: "streaming now" }, call);
	const entry: SessionEntry = {
		type: "usage",
		id: "warm",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		provider: message.provider,
		model: message.model,
		kind: "cache_warm",
		usage: message.usage,
	};
	session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: true });
	await mode.handleEvent({ type: "message_start", message });
	await mode.handleEvent({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: message },
	});
	const live = [...chat.children];
	const tool = pendingTools.get(call.id);
	expect(tool).toBeInstanceOf(ToolExecutionComponent);
	session.sessionManager.buildContextEntries.mockReturnValue([entry]);
	await mode.handleEvent({ type: "entry_appended", entry });
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().match(/Cache warmed/g)).toHaveLength(1);
	expect(screen()).toContain("streaming now");
	session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: false });
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).not.toContain("Cache warmed");
	expect(chat.children).toHaveLength(live.length);
	expect(chat.children[0]).toBe(live[0]);
	expect(chat.children[1]).toBe(tool);
	expect(pendingTools.get(call.id)).toBe(tool);
});

it("renderSessionEntries_coldWrite_preservesInheritedResultAndShell", () => {
	const { mode, ui, getTool, screen } = historyFixture();
	class WriteRenderer implements ToolRenderers {
		renderCall = writeRenderers.renderCall;

		get renderShell(): "self" {
			return "self";
		}

		renderResult() {
			return new Text("extension result", 0, 0);
		}
	}
	getTool.mockReturnValue(new WriteRenderer());
	const call: ToolCall = {
		type: "toolCall",
		name: "write",
		id: "write",
		arguments: { path: "notes.txt", content: "preview" },
	};
	mode.renderSessionEntries(entries(assistant(call), result(call), ...prompts));
	ui.renderNow();
	expect(getTool).not.toHaveBeenCalled();
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("preview");
	expect(screen()).toMatch(/^extension result/m);
	expect(screen()).not.toContain("stored result");
});

it("renderSessionEntries_inheritedWriteExtension_resumesWithPlainPreview", () => {
	const { mode, ui, getTool, screen } = historyFixture();
	getTool.mockReturnValue(writeRenderers);
	const call: ToolCall = {
		type: "toolCall",
		name: "write",
		id: "write",
		arguments: { path: "file.constructor", content: "plain preview" },
	};
	mode.renderSessionEntries(entries(assistant(call), result(call), ...prompts));
	ui.renderNow();
	expect(screen()).toContain("request 99");
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("file.constructor");
	expect(screen()).toMatch(/^ *plain preview *$/m);
});

test("interactiveMode_historyWrites_useGrammarAvailabilityAtResumeEvenOnColdPages", () => {
	const { mode, ui, pages, tools, getTool } = historyFixture();
	getTool.mockReturnValue(writeRenderers);
	const cold: ToolCall = {
		type: "toolCall",
		name: "write",
		id: "cold",
		arguments: { path: "notes.md", content: "# Notes\n" },
	};
	const warm = { ...cold, id: "warm" };
	const support = vi.spyOn(syntaxHighlight, "supportsLanguage").mockReturnValue(false);
	const highlight = vi.spyOn(syntaxHighlight, "highlight").mockImplementation((code) => code);
	try {
		mode.renderSessionEntries(entries(assistant(cold), result(cold), ...prompts, assistant(warm), result(warm)));
		ui.renderNow();
		const first = pages()[0];
		const last = pages().at(-1)!;
		expect(first.children).toHaveLength(0);
		const preview = tools(last)[0].render(80);
		support.mockReturnValue(true);
		ui.scrollToTop();
		ui.renderNow();
		expect(tools(first)[0].render(80)).toEqual(preview);
		ui.scrollToBottom();
		ui.renderNow();
		expect(tools(last)[0].render(80)).toEqual(preview);
		expect(highlight).not.toHaveBeenCalledWith(cold.arguments.content, expect.anything());
		const fresh = new ToolExecutionComponent(cold.name, cold.id, cold.arguments, {}, writeRenderers, ui, "/");
		expect(fresh.render(80)).toHaveLength(preview.length - 1);
	} finally {
		highlight.mockRestore();
		support.mockRestore();
	}
});

test("interactiveMode_abortedTool_ignoresRetriesAfterResume", () => {
	const { mode, ui, session, screen } = historyFixture();
	const message = assistant({ type: "toolCall", id: "stopped", name: "slow", arguments: {} });
	message.stopReason = "aborted";
	mode.renderSessionEntries(entries(message, ...prompts));
	ui.renderNow();
	session.retryAttempt = 1;
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("Operation aborted");
});

test("interactiveMode_invisibleHistory_leavesNoCompactionNoticeOrLeadingSpacer", () => {
	const { mode, chat, session } = historyFixture();
	const hidden = entries(
		...prompts.map(
			(): AgentMessage => ({
				role: "custom",
				customType: "hidden",
				content: "invisible",
				display: false,
				timestamp: 0,
			}),
		),
	);
	const custom = hidden.map(
		(entry): SessionEntry => ({
			type: "custom",
			customType: "extension",
			id: `custom-${entry.id}`,
			parentId: entry.id,
			timestamp: entry.timestamp,
		}),
	);
	mode.renderKeptEntriesBelowNotice([...hidden, ...custom], 1000);
	expect(chat.children).toHaveLength(0);
	session.extensionRunner.getEntryRenderer.mockReturnValue(() => undefined);
	mode.renderKeptEntriesBelowNotice(custom, 1000);
	expect(chat.children).toHaveLength(0);
	mode.renderSessionEntries([...hidden, ...custom, ...entries(prompts[0])]);
	const afterHidden = chat.render(80);
	chat.clear();
	mode.renderSessionEntries(entries(prompts[0]));
	expect(afterHidden).toEqual(chat.render(80));
});

const renderConditionalEntry: EntryRenderer = (_entry, { expanded }) =>
	expanded ? new Text("conditional", 0, 0) : undefined;

it("setToolsExpanded_conditionalEntry_keepsSessionOutputAndWarning", async () => {
	const { mode, ui, runtimeHost } = historyFixture();
	const harness = await createHarness({
		extensionFactories: [(pi) => pi.registerEntryRenderer("note", renderConditionalEntry)],
	});
	onTestFinished(harness.cleanup);
	runtimeHost.session = harness.session;
	harness.sessionManager.appendCustomEntry("note");
	mode.renderSessionEntries(harness.sessionManager.buildContextEntries());
	mode.handleSessionCommand();
	mode.showWarning("still relevant");
	for (const isExpanded of [true, false]) {
		mode.setToolsExpanded(isExpanded);
		const output = stripTerminalSequences(ui.render(80).join("\n"));
		expect(output.includes("conditional")).toBe(isExpanded);
		expect(output.match(/Session Info/g)).toHaveLength(1);
		expect(output.match(/Warning: still relevant/g)).toHaveLength(1);
	}
});

it("setToolsExpanded_shortHistory_keepsClickedThinkingVisible", () => checkClickedThinking("shortHistory"));

it("setToolsExpanded_liveTail_keepsClickedThinkingVisible", () => checkClickedThinking("liveTail"));

async function checkClickedThinking(source: "shortHistory" | "liveTail") {
	const { mode, ui, click, screen, session } = historyFixture();
	const message = assistant({ type: "thinking", thinking: "visible reasoning" });
	message.stopReason = "stop";
	const saved: SessionEntry[] = [
		...(source === "liveTail" ? entries(...prompts) : []),
		{ type: "custom", id: "conditional", customType: "note", parentId: null, timestamp: new Date(0).toISOString() },
		{ ...entries(message)[0], id: "reply" },
	];
	session.extensionRunner.getEntryRenderer.mockReturnValue(renderConditionalEntry);
	if (source === "liveTail") {
		mode.renderSessionEntries(saved.slice(0, -1));
		await mode.handleEvent({ type: "message_start", message });
		await mode.handleEvent({ type: "message_end", message });
	} else {
		mode.renderSessionEntries(saved);
	}
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	ui.renderNow();
	click("Thinking...");
	ui.renderNow();
	expect(screen()).toContain("visible reasoning");
	for (const isExpanded of [true, false]) {
		mode.setToolsExpanded(isExpanded);
		ui.renderNow();
		expect(screen().includes("conditional")).toBe(isExpanded);
		expect(screen().match(/visible reasoning/g)).toHaveLength(1);
	}
}

it("setToolsExpanded_mixedPageVisibleWhenExpanded_restoresAfterEviction", () => checkMixedPageAfterEviction(true));

it("setToolsExpanded_mixedPageVisibleWhenCollapsed_restoresAfterEviction", () => checkMixedPageAfterEviction(false));

function checkMixedPageAfterEviction(isVisibleExpanded: boolean) {
	const { mode, ui, session, terminal, pages, screen, chat } = historyFixture();
	const saved: SessionEntry[] = [
		{ type: "custom", id: "conditional", customType: "note", parentId: null, timestamp: new Date(0).toISOString() },
		...entries(...prompts),
	];
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	session.extensionRunner.getEntryRenderer.mockReturnValue((_entry, options) =>
		options.expanded === isVisibleExpanded ? new Text("conditional", 0, 0) : undefined,
	);
	mode.renderSessionEntries(saved);
	mode.setToolsExpanded(isVisibleExpanded);
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("conditional");
	mode.setToolsExpanded(!isVisibleExpanded);
	ui.renderNow();
	ui.scrollToBottom();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).not.toContain("conditional");
	expect(screen()).toContain("request 0");
	searchHistory(terminal, "conditional");
	ui.renderNow();
	expect(screen()).toContain("No matches");
	mode.setToolsExpanded(isVisibleExpanded);
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(stripTerminalSequences(chat.render(80).join("\n")).match(/conditional/g)).toHaveLength(1);
	expect(pages().filter((page) => page.isMounted).length).toBeLessThanOrEqual(4);
}

async function hideLiveCustomBetweenWarms(separator: "custom" | "customAndConditional") {
	const { provider, model, usage } = assistant();
	usage.cost.total = 0.125;
	const warm = { kind: "cache_warm", provider, model, usage, note: "alpha" };
	const { mode, emit, ui, screen } = await liveHistoryFixture({
		settings: { notices: { cacheWarming: true } },
		extensionFactories: [
			(pi) => {
				pi.registerEntryRenderer("note", renderConditionalEntry);
				pi.on("message_start", () => pi.appendUsage(warm));
				pi.on("message_end", ({ message }) => {
					if (message.role !== "custom") return;
					if (separator === "customAndConditional") pi.appendEntry("note");
					pi.appendUsage(warm);
					return { message: { ...message, display: false } };
				});
			},
		],
	});
	const message: CustomMessage = {
		role: "custom",
		customType: "note",
		content: "temporary",
		display: true,
		timestamp: 0,
	};
	await emit({ type: "message_start", message });
	ui.renderNow();
	expect(screen()).toMatch(/Cache warmed \(alpha\): \$0\.125.*temporary/s);
	await emit({ type: "message_end", message });
	return { mode, ui, screen };
}

it("handleEvent_liveCustomMessageHidden_mergesAdjacentWarmsBeforeAndAfterRebuild", async () => {
	const { mode, ui, screen } = await hideLiveCustomBetweenWarms("custom");
	for (const isRebuilt of [false, true]) {
		if (isRebuilt) mode.rebuildChatFromMessages();
		ui.renderNow();
		const output = screen();
		expect(output).not.toContain("temporary");
		expect(output.match(/Cache warmed.*\$[\d.]+/g)).toEqual(["Cache warmed (alpha): $0.250"]);
	}
});

it("setToolsExpanded_liveCustomMessageHidden_countsEachWarmOnceAcrossToggles", async () => {
	const { mode, ui, screen } = await hideLiveCustomBetweenWarms("customAndConditional");
	for (const isExpanded of [true, false, true, false]) {
		mode.setToolsExpanded(isExpanded);
		ui.renderNow();
		const output = screen();
		expect(output).not.toContain("temporary");
		expect(output.includes("conditional")).toBe(isExpanded);
		expect(output.match(/\$[\d.]+/g)).toEqual(isExpanded ? ["$0.125", "$0.125"] : ["$0.250"]);
	}
});

it("setToolsExpanded_hiddenCustomGroups_mergeOnlyAdjacentWarmingTotals", () => {
	const { mode, ui, session, pages, screen } = historyFixture();
	const { model, provider, usage } = assistant();
	usage.cost.total = 0.125;
	const warm: UsageEntry = {
		type: "usage",
		kind: "cache_warm",
		id: "first",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		model,
		provider,
		usage,
	};
	const custom = Array.from(
		{ length: 64 },
		(_, i): SessionEntry => ({
			type: "custom",
			customType: "note",
			id: `separator${i}`,
			parentId: null,
			timestamp: warm.timestamp,
		}),
	);
	const saved = [warm, ...custom, { ...warm, id: "last" }];
	session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: true });
	session.extensionRunner.getEntryRenderer.mockReturnValue((entry, options) =>
		options.expanded ? new Text(entry.id, 0, 0) : undefined,
	);
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	mode.renderSessionEntries(saved);
	ui.renderNow();
	expect(pages()).toHaveLength(0);
	expect(screen()).toContain("Cache warmed: $0.250");
	mode.setToolsExpanded(true);
	ui.renderNow();
	expect(pages().filter((page) => page.isMounted).length).toBeLessThanOrEqual(4);
	const output = stripTerminalSequences(ui.render(80).join("\n"));
	expect(output.match(/separator/g)).toHaveLength(64);
	expect(output.match(/Cache warmed: \$0\.125/g)).toHaveLength(2);
	mode.setToolsExpanded(false);
	ui.renderNow();
	expect(pages()).toHaveLength(0);
	expect(screen()).toContain("Cache warmed: $0.250");
});

test("interactiveMode_openSearch_dropsDisappearingExtensionOnRemount", () => {
	const { mode, ui, terminal, session, pages, screen } = historyFixture();
	let visible = true;
	session.extensionRunner.getEntryRenderer.mockReturnValue(() => (visible ? new Text("extension", 0, 0) : undefined));
	mode.renderSessionEntries([
		{ type: "custom", customType: "entry", id: "entry", parentId: null, timestamp: new Date(0).toISOString() },
		...entries(...prompts),
	]);
	ui.renderNow();
	searchHistory(terminal, "extension");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	ui.scrollToBottom();
	ui.renderNow();
	expect(pages()[0].children).toHaveLength(0);
	visible = false;
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("request 0");
	expect(screen()).toContain("No matches");
});

test("interactiveMode_expansion_followsTheCallWhenAnEarlierExtensionRowDisappears", () => {
	const { mode, ui, session, pages, tools } = historyFixture();
	let visible = true;
	session.extensionRunner.getEntryRenderer.mockReturnValue(() => (visible ? new Text("extension", 0, 0) : undefined));
	const first: ToolCall = { type: "toolCall", name: "first", id: "first", arguments: {} };
	const second = { ...first, id: "second", name: "second" };
	mode.renderSessionEntries([
		{ type: "custom", customType: "entry", id: "entry", parentId: null, timestamp: new Date(0).toISOString() },
		...entries(assistant(first, second), result(first), result(second), ...prompts),
	]);
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	const page = pages()[0];
	const count = page.children.length;
	tools(page)[0].setExpanded(true);
	ui.scrollToBottom();
	ui.renderNow();
	expect(page.children).toHaveLength(0);
	visible = false;
	ui.scrollToTop();
	ui.renderNow();
	expect(page.children).toHaveLength(count - 1);
	expect(tools(page).map((tool) => tool.isExpanded)).toEqual([true, false]);
});
