import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import {
	Box,
	type Component,
	Container,
	encodeKitty,
	getKeybindings,
	getOsc8LinkAtColumn,
	Markdown,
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
	VStack,
} from "@earendil-works/pi-tui";
import { assert, expect, it, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import type { EntryRenderer, MessageRenderer, ToolRenderContext, ToolRenderers } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { SessionImages, sessionImageReader } from "../src/core/session-image.ts";
import { type SessionEntry, SessionManager, type UsageEntry } from "../src/core/session-manager.ts";
import { createShellRenderers } from "../src/core/tools/renderers/bash.ts";
import { editRenderers } from "../src/core/tools/renderers/edit.ts";
import { grepRenderers } from "../src/core/tools/renderers/grep.ts";
import { readRenderers } from "../src/core/tools/renderers/read.ts";
import { writeRenderers } from "../src/core/tools/renderers/write.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { createMcpToolRenderers } from "../src/extensions/mcp/tools.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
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
	const read = vi.fn<() => string>(() => {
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

type PreviewEvent = "click" | "input" | "drag" | "release";
type PreviewAction = (image: ImageContent, event: PreviewEvent, isExpanded: boolean) => void;

function previewControl(isExpanded: boolean, open: (event: PreviewEvent) => void) {
	const container = new Container();
	container.addChild({
		render: () => [isExpanded ? "expanded preview" : "open preview"],
		invalidate: () => {},
		handleMouse(event) {
			if (event.type === "press") return { capture: true, focus: true };
			if (event.type === "click" || event.type === "drag" || event.type === "release") open(event.type);
			return { handled: true };
		},
		handleInput: () => open("input"),
	});
	return container;
}

function imagePreview(open: PreviewAction) {
	const { content, image, error, read } = brokenImageFixture();
	function preview({ content }: Pick<CustomMessage, "content">, { expanded }: { expanded: boolean }) {
		const picture = typeof content === "string" ? undefined : content.find((block) => block.type === "image");
		assert.isDefined(picture);
		return previewControl(expanded, (event) => open(picture, event, expanded));
	}
	const message: CustomMessage = { role: "custom", customType: "pictures", display: true, content, timestamp: 0 };
	return { preview, message, content, image, error, read };
}

type PreviewKind = "customMessage" | "expandedCustomMessage" | "removedRenderer" | "toolExecution";

function imagePreviewFixture(kind: PreviewKind, open: PreviewAction, secondImage?: ImageContent) {
	const { mode, session, getTool, terminal, ui, screen, click, pages } = historyFixture();
	const { preview, message, content, image, error, read } = imagePreview(open);
	if (kind !== "toolExecution") {
		session.extensionRunner.getMessageRenderer.mockReturnValue((message, options) =>
			kind === "expandedCustomMessage" && !options.expanded ? undefined : preview(message, options),
		);
		const manager = SessionManager.inMemory();
		manager.appendCustomMessageEntry(message.customType, content, message.display);
		for (const prompt of prompts) manager.appendMessage(prompt);
		session.sessionManager.buildContextEntries.mockImplementation(() => manager.buildContextEntries());
		mode.renderSessionEntries(manager.buildContextEntries());
	} else {
		if (secondImage) content.push(secondImage);
		getTool.mockReturnValue({ renderShell: "self", renderResult: preview });
		mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }, ...prompts));
	}
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	expect(read).not.toHaveBeenCalled();
	return { mode, session, click, terminal, ui, screen, pages, image, read, error };
}

it("customMessage_clickImageReadFails_findsWarningAfterEviction", () => checkPreviewFailure("customMessage", "click"));

it("customMessage_inputImageReadFails_findsWarningAfterRebuild", () => checkPreviewFailure("customMessage", "input"));

it("customMessage_failedPreviewRendererRemoved_findsWarningInDefaultDisplay", () =>
	checkPreviewFailure("removedRenderer", "click"));

it("customMessage_failedPreviewCollapsedAndEvicted_findsWarningInDefaultDisplay", () =>
	checkPreviewFailure("expandedCustomMessage", "click"));

it("toolExecution_clickImageReadFails_showsOneIndicator", () => checkPreviewFailure("toolExecution", "click"));

it("toolExecution_inputImageReadFails_showsOneIndicator", () => checkPreviewFailure("toolExecution", "input"));

function checkPreviewFailure(kind: PreviewKind, interaction: "click" | "input") {
	const fixture = imagePreviewFixture(kind, (picture, event) => {
		if (event === interaction) Buffer.from(picture.data, "base64").readUInt32BE(16);
	});
	const { mode, click, terminal, ui, screen, pages, image, read, error } = fixture;
	if (kind === "expandedCustomMessage") {
		mode.setToolsExpanded(true);
		ui.renderNow();
	}
	click(kind === "expandedCustomMessage" ? "expanded preview" : "open preview");
	if (interaction === "input") {
		expect(read).not.toHaveBeenCalled();
		terminal.sendInput("p");
	}
	ui.renderNow();
	expect(screen()).toMatch(/before.*after/s);
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	if (kind !== "toolExecution") {
		if (kind === "expandedCustomMessage") {
			mode.setToolsExpanded(false);
			ui.renderNow();
		}
		ui.scrollToBottom();
		ui.renderNow();
		expect(pages()[0].isMounted).toBe(false);
		if (kind === "removedRenderer") fixture.session.extensionRunner.getMessageRenderer.mockReturnValue(undefined);
		if (interaction === "input" || kind === "removedRenderer") {
			mode.rebuildChatFromMessages();
			ui.renderNow();
		}
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		if (kind !== "customMessage") expect(screen()).toContain("[pictures]");
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(read).toHaveBeenCalledOnce();
	}
	expect(() => image.data).toThrow(error);
}

it("customMessage_expandedBeforeColdSearch_skipsCollapsedImageRead", () => {
	const { mode, ui, terminal, session, pages, screen } = historyFixture();
	const { content, read } = brokenImageFixture();
	session.extensionRunner.getMessageRenderer.mockReturnValue(({ content }, { expanded }) => {
		if (expanded) return new Text("expanded detail", 0, 0);
		const image = typeof content === "string" ? undefined : content.find((block) => block.type === "image");
		assert.isDefined(image);
		return new Text(image.data, 0, 0);
	});
	mode.renderSessionEntries(
		entries({ role: "custom", customType: "pictures", display: true, content, timestamp: 0 }, ...prompts),
	);
	ui.renderNow();
	mode.setToolsExpanded(true);
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	searchHistory(terminal, "expanded detail");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	terminal.sendInput("\x1b");
	ui.renderNow();
	expect(screen()).toContain("expanded detail");
	expect(screen()).not.toContain("[Image unavailable]");
	expect(read).not.toHaveBeenCalled();
});

it("toolExecution_searchFindsColdPreview_readsKeyboardImageOnlyOnKey", () => checkKeyboardImage("direct"));

it("toolExecution_forwardingHostGetter_readsKeyboardImageOnlyOnKey", () => checkKeyboardImage("forwarded"));

function checkKeyboardImage(route: "direct" | "forwarded") {
	const { mode, ui, getTool, click, screen, terminal } = historyFixture();
	const { content, read } = brokenImageFixture();
	read.mockReturnValue("QUJDRA==");
	const input = vi.fn();
	getTool.mockReturnValue({
		renderShell: "self",
		renderResult({ content }) {
			const image = content.find((block) => block.type === "image");
			assert.isDefined(image);
			const box = new Box(0, 0);
			box.addChild({
				render: () => ["open preview"],
				invalidate: () => {},
				handleMouse: (event) => ({ handled: true, focus: event.type === "press" }),
			});
			return {
				render: (width) => box.render(width),
				invalidate: () => box.invalidate(),
				handleMouse: (event) => (route === "forwarded" ? box.handleMouse(event) : { focus: true }),
				get handleInput() {
					const data = image.data;
					return (key: string) => input(key, data);
				},
			};
		},
	});
	mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }, ...prompts));
	ui.renderNow();
	expect(screen()).toContain("request 99");
	searchHistory(terminal, "open preview");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	terminal.sendInput("\x1b");
	ui.renderNow();
	click("open preview");
	expect(read).not.toHaveBeenCalled();
	terminal.sendInput("p");
	expect(input).toHaveBeenCalledExactlyOnceWith("p", "QUJDRA==");
	expect(read).toHaveBeenCalledOnce();
}

it("toolExecution_mouseOnlyHost_sendsKeyToChild", () => checkForwardingHost("absent"));

it("toolExecution_unsetHostInput_sendsKeyToChild", () => checkForwardingHost("unset"));

it("toolExecution_disabledHostGetter_fallsBackOnlyWhileChildRemains", () => checkForwardingHost("getter"));

it("toolExecution_delegatingHost_forwardsKeyOnce", () => checkForwardingHost("delegate"));

function checkForwardingHost(handler: "absent" | "unset" | "getter" | "delegate") {
	const { mode, ui, getTool, click, terminal } = historyFixture();
	const input = vi.fn<(key: string) => void>();
	const delegate = vi.fn((key: string) => input(key));
	const read = vi.fn(() => undefined);
	const box = new Box(0, 0);
	const child: Component = {
		render: () => ["open preview"],
		invalidate: () => {},
		handleMouse: (event) => ({ handled: true, focus: event.type === "press" }),
		handleInput: input,
	};
	box.addChild(child);
	const host: Component = box;
	if (handler === "unset") host.handleInput = undefined;
	if (handler === "getter") Object.defineProperty(host, "handleInput", { get: read });
	if (handler === "delegate") host.handleInput = delegate;
	getTool.mockReturnValue({ renderShell: "self", renderResult: () => host });
	mode.renderSessionEntries(entries(...prompts, assistant(pictureCall), result(pictureCall)));
	ui.renderNow();
	click("open preview");
	expect(read).not.toHaveBeenCalled();
	terminal.sendInput("p");
	expect(input).toHaveBeenCalledExactlyOnceWith("p");
	if (handler === "delegate") expect(delegate).toHaveBeenCalledExactlyOnceWith("p");
	if (handler === "getter") {
		expect(read).toHaveBeenCalledOnce();
		box.removeChild(child);
		terminal.sendInput("q");
		expect(input).toHaveBeenCalledOnce();
	}
}

it("rebuildChatFromMessages_failedLivePreview_keepsOnlyItsWarningUntilRetry", () =>
	checkLivePreviewWarning("original"));

it("rebuildChatFromMessages_copiedToolContent_keepsOnlyItsWarningUntilRetry", () => checkLivePreviewWarning("copy"));

it("rebuildChatFromMessages_toolContentCopiedBeforeFirstMount_keepsWarningUntilRetry", () =>
	checkLivePreviewWarning("coldCopy"));

async function checkLivePreviewWarning(contentSource: "original" | "copy" | "coldCopy") {
	const options: HarnessOptions = {};
	if (contentSource === "coldCopy") {
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendMessage(assistant(pictureCall));
	}
	if (contentSource !== "original") {
		options.extensionFactories = [
			(pi) => {
				pi.on("message_end", ({ message }) => {
					if (message.role === "toolResult") return { message: { ...message, content: message.content.slice() } };
				});
			},
		];
	}
	const fixture = await resumedHistoryFixture(96, options);
	const { mode, ui, getTool, record, session, click, screen, terminal } = fixture;
	const { preview, content, image, read } = imagePreview((picture, event) => {
		if (event === "click") void picture.data;
	});
	content.push(image);
	getTool.mockReturnValue({ renderShell: "self", renderResult: preview });
	session.settingsManager.setShowImages(false);
	if (contentSource !== "coldCopy") await record(assistant(pictureCall));
	await finishLookup(fixture, pictureCall, { ...result(pictureCall), content });
	const recorded = session.sessionManager.getLeafEntry();
	assert(recorded?.type === "message" && recorded.message.role === "toolResult");
	expect(recorded.message.content === content).toBe(contentSource === "original");
	ui.renderNow();
	if (contentSource === "coldCopy") {
		expect(fixture.pages()[0].isMounted).toBe(false);
		expect(getTool).not.toHaveBeenCalled();
		ui.scrollToTop();
		ui.renderNow();
	}
	expect(read).not.toHaveBeenCalled();
	click("open preview");
	ui.renderNow();
	expect(read).toHaveBeenCalledOnce();
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);

	if (contentSource === "coldCopy") {
		ui.scrollToBottom();
		ui.renderNow();
		expect(fixture.pages()[0].isMounted).toBe(false);
	} else {
		const other = { ...pictureCall, id: "other" };
		await record(assistant(other));
		await finishLookup(fixture, other, { ...result(other), content: [...content] });
	}
	session.settingsManager.setNotice("cacheMisses", !session.settingsManager.getNotices().cacheMisses);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	if (contentSource !== "coldCopy") {
		expect(screen().match(/open preview/g)).toHaveLength(2);
		expect(screen()).toMatch(/open preview.*\[Image unavailable\].*open preview/s);
	}
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	read.mockReturnValue("QUJDRA==");
	click("open preview");
	ui.renderNow();
	expect(read).toHaveBeenCalledTimes(2);
	expect(screen()).not.toContain("[Image unavailable]");
	expect(screen()).toContain("No matches");
}

it("rebuildChatFromMessages_customMessagesShareContent_keepsImageWarningsIndependent", async () => {
	const { message, preview, content, read } = imagePreview((picture, event) => {
		if (event === "click") void picture.data;
	});
	const { mode, ui, session, terminal, screen, click } = await liveHistoryFixture({
		extensionFactories: [(pi) => pi.registerMessageRenderer(message.customType, preview)],
	});
	session.settingsManager.setShowImages(false);
	await session.sendCustomMessage(message);
	const first = session.sessionManager.getLeafEntry();
	await session.sendCustomMessage({ ...message, content });
	const second = session.sessionManager.getLeafEntry();
	assert(first?.type === "custom_message" && second?.type === "custom_message");
	expect(first.id).not.toBe(second.id);
	expect(first.content === content && second.content === content).toBe(true);
	ui.renderNow();
	expect(screen().match(/open preview/g)).toHaveLength(2);
	expect(read).not.toHaveBeenCalled();
	click("open preview");
	ui.renderNow();
	expect(read).toHaveBeenCalledOnce();
	mode.rebuildChatFromMessages();
	ui.renderNow();
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(screen()).toMatch(/open preview.*\[Image unavailable\].*open preview/s);
	expect(read).toHaveBeenCalledOnce();
	terminal.sendInput("\x1b");
	ui.renderNow();

	const secondRow = ui.getScreenLines().findLastIndex((line) => line.includes("open preview")) + 1;
	expect(secondRow).toBeGreaterThan(0);
	terminal.sendInput(`\x1b[<0;2;${secondRow}M`);
	terminal.sendInput(`\x1b[<0;2;${secondRow}m`);
	ui.renderNow();
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(2);
	read.mockReturnValue("QUJDRA==");
	click("open preview");
	ui.renderNow();
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(screen()).toMatch(/open preview.*open preview.*\[Image unavailable\]/s);
	expect(read).toHaveBeenCalledTimes(3);
});

for (const failures of [1, 2]) {
	it(`toolExecution_retryWith${failures}FailedImages_removesOnlyRecoveredWarningFromSearch`, () => {
		const second = failures === 2 ? brokenImageFixture() : undefined;
		const retry: PreviewAction = (picture, event) => {
			if (event === "click") void picture.data;
		};
		const { click, ui, terminal, pages, screen, read } = imagePreviewFixture("toolExecution", retry, second?.image);
		click("open preview");
		ui.renderNow();
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(failures);
		ui.scrollToBottom();
		ui.renderNow();
		expect(pages()[0].isMounted).toBe(false);
		read.mockReturnValue("QUJDRA==");
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain(`/${failures}`);
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(failures);
		expect(read).toHaveBeenCalledOnce();
		click("open preview");
		ui.renderNow();
		expect(screen().match(/\[Image unavailable\]/g) ?? []).toHaveLength(failures - 1);
		expect(screen()).toContain(second ? "1/1" : "No matches");
		expect(read).toHaveBeenCalledTimes(2);
		if (second) expect(second.read).toHaveBeenCalledOnce();
	});
}

it("customMessage_focusedPreviewReplaced_stopsSendingKeysToOldChild", () => {
	const input = vi.fn();
	const fixture = imagePreviewFixture("customMessage", (image, event, isExpanded) => {
		if (event === "input") input(isExpanded, image.data);
	});
	const { mode, click, terminal, ui, screen, pages, read } = fixture;
	const row = pages()[0].children[0];
	read.mockReturnValue("QUJDRA==");
	click("open preview");
	terminal.sendInput("p");
	expect(input).toHaveBeenCalledWith(false, "QUJDRA==");
	mode.setToolsExpanded(true);
	ui.renderNow();
	expect(pages()[0].children[0]).toBe(row);
	expect(screen()).toContain("expanded preview");
	terminal.sendInput("q");
	expect(input).toHaveBeenCalledOnce();
	click("expanded preview");
	terminal.sendInput("p");
	expect(input).toHaveBeenCalledWith(true, "QUJDRA==");
});

it("customMessage_previewRemovedDuringPress_rejectsKeysAndCapturedMouse", () => checkSelfRemoval("customMessage"));

it("toolExecution_previewRemovedDuringPress_rejectsKeysAndCapturedMouse", () => checkSelfRemoval("toolExecution"));

it("customMessage_previewRemovedOnKey_rejectsNextKeyBeforePaint", () => checkKeyRemoval("customMessage", "key"));

it("toolExecution_previewRemovedOnKey_rejectsNextKeyBeforePaint", () => checkKeyRemoval("toolExecution", "key"));

it("customMessage_previewRemovedOnKey_rejectsCapturedDragBeforePaint", () => checkKeyRemoval("customMessage", "drag"));

it("toolExecution_previewRemovedOnKey_rejectsCapturedDragBeforePaint", () => checkKeyRemoval("toolExecution", "drag"));

it("customMessage_siblingRemovedOnKey_keepsFocusAndCapture", () => checkSurvivingPreview("customMessage"));

it("toolExecution_siblingRemovedOnKey_keepsFocusAndCapture", () => checkSurvivingPreview("toolExecution"));

for (const kind of ["customMessage", "toolExecution"] as const) {
	for (const removal of ["press", "key"] as const) {
		it(`${kind}_${removal}RemovesPlainContainerChild_rejectsNewPressBeforePaint`, () => {
			const { ui, terminal, events, row, screen } = pressStackPreview(kind, removal, new Container());
			if (removal === "key") terminal.sendInput("k");
			terminal.sendInput(`\x1b[<0;2;${row}m`);
			terminal.sendInput(`\x1b[<0;2;${row}M`);
			terminal.sendInput(`\x1b[<0;2;${row}m`);
			expect(events).toEqual(removal === "key" ? ["press", "k"] : ["press"]);
			ui.renderNow();
			expect(screen()).toContain("remaining row");
			expect(screen()).not.toContain("remove me");
		});
	}
}

function pressStackPreview(
	kind: "customMessage" | "toolExecution",
	removal: "press" | "key" | "sibling",
	stack: Container = new VStack(),
) {
	const { mode, ui, terminal, screen, pages, getTool, session } = historyFixture();
	const events: string[] = [];
	const sibling = new Text("remaining row", 0, 0);
	const control: Component = {
		render: () => ["remove me"],
		invalidate: () => {},
		handleInput(key) {
			events.push(key);
			if (key === "k" && removal === "key") stack.removeChild(control);
			if (key === "k" && removal === "sibling") stack.removeChild(sibling);
		},
		handleMouse(event) {
			events.push(event.type);
			if (event.type === "press" && removal === "press") stack.removeChild(control);
			return { focus: true, capture: true, render: false };
		},
	};
	stack.addChild(control);
	stack.addChild(sibling);
	if (kind === "customMessage") {
		session.extensionRunner.getMessageRenderer.mockReturnValue(() => stack);
		mode.renderSessionEntries(
			entries(...prompts, { role: "custom", customType: "note", content: "text", display: true, timestamp: 0 }),
		);
	} else {
		getTool.mockReturnValue({ renderShell: "self", renderResult: () => stack });
		mode.renderSessionEntries(entries(...prompts, assistant(pictureCall), result(pictureCall)));
	}
	ui.setFocus(null);
	ui.renderNow();
	const row = ui.getScreenLines().findIndex((line) => line.includes("remove me")) + 1;
	expect(row).toBeGreaterThan(0);
	terminal.sendInput(`\x1b[<0;2;${row}M`);
	return { ui, terminal, screen, pages, events, row };
}

function checkKeyRemoval(kind: "customMessage" | "toolExecution", next: "key" | "drag") {
	const { ui, terminal, screen, events, row } = pressStackPreview(kind, "key");
	expect(ui.getFocusedComponent()).not.toBeNull();
	terminal.sendInput("k");
	if (next === "key") {
		terminal.sendInput("p");
		expect(ui.getFocusedComponent()).toBeNull();
	}
	terminal.sendInput(`\x1b[<32;4;${row}M`);
	terminal.sendInput(`\x1b[<0;4;${row}m`);
	expect(events).toEqual(["press", "k"]);
	ui.renderNow();
	expect(ui.getFocusedComponent()).toBeNull();
	expect(screen()).toContain("remaining row");
	expect(screen()).not.toContain("remove me");
}

function checkSurvivingPreview(kind: "customMessage" | "toolExecution") {
	const { ui, terminal, screen, events, row } = pressStackPreview(kind, "sibling");
	const focus = ui.getFocusedComponent();
	expect(focus).not.toBeNull();
	terminal.sendInput("k");
	terminal.sendInput("p");
	terminal.sendInput(`\x1b[<32;4;${row}M`);
	terminal.sendInput(`\x1b[<0;4;${row}m`);
	expect(events).toEqual(["press", "k", "p", "drag", "release"]);
	ui.renderNow();
	expect(ui.getFocusedComponent()).toBe(focus);
	expect(screen()).toContain("remove me");
	expect(screen()).not.toContain("remaining row");
}

function checkSelfRemoval(kind: "customMessage" | "toolExecution") {
	const { ui, terminal, screen, pages, events, row } = pressStackPreview(kind, "press");
	terminal.sendInput("k");
	terminal.sendInput(`\x1b[<32;4;${row}M`);
	expect(events).toEqual(["press"]);
	expect(ui.getFocusedComponent()).toBeNull();
	ui.renderNow();
	expect(pages().at(-1)?.isMounted).toBe(true);
	expect(screen()).toContain("remaining row");
	expect(screen()).not.toContain("remove me");
	terminal.sendInput("p");
	terminal.sendInput(`\x1b[<32;3;${row}M`);
	terminal.sendInput(`\x1b[<0;3;${row}m`);
	expect(ui.getFocusedComponent()).toBeNull();
	expect(events).toEqual(["press"]);
}

function startPreviewDrag(ui: TuiAltScreen, terminal: VirtualTerminal) {
	const row = ui.getScreenLines().findIndex((line) => line.includes("open preview")) + 1;
	expect(row).toBeGreaterThan(0);
	terminal.sendInput(`\x1b[<0;2;${row}M`);
	const focus = ui.getFocusedComponent();
	expect(focus).not.toBeNull();
	terminal.sendInput("p");
	terminal.sendInput(`\x1b[<32;3;${row}M`);
	return {
		focus,
		row,
		finish() {
			terminal.sendInput("q");
			terminal.sendInput(`\x1b[<32;4;${row}M`);
			terminal.sendInput(`\x1b[<0;4;${row}m`);
		},
	};
}

it("customMessage_shortHistoryPreviewReplaced_dropsFocusAndCapture", () => checkDirectPreviewReplacement("short"));

it("customMessage_directTailPreviewReplaced_dropsFocusAndCapture", () => checkDirectPreviewReplacement("tail"));

async function checkDirectPreviewReplacement(source: "short" | "tail") {
	const { mode, session, terminal, ui, screen, click, pages } = historyFixture();
	const events: string[] = [];
	const { preview, message, read } = imagePreview((picture, event, expanded) => {
		events.push(`${expanded ? "new" : "old"}:${event}:${picture.data}`);
	});
	session.extensionRunner.getMessageRenderer.mockReturnValue(preview);
	if (source === "short") {
		mode.renderSessionEntries(entries(message));
		expect(pages()).toHaveLength(0);
	} else {
		mode.renderSessionEntries(entries(...prompts));
		expect(pages().length).toBeGreaterThan(0);
		await mode.handleEvent({ type: "message_start", message });
		await mode.handleEvent({ type: "message_end", message });
	}
	ui.renderNow();
	expect(read).not.toHaveBeenCalled();
	read.mockReturnValue("QUJDRA==");
	const drag = startPreviewDrag(ui, terminal);
	expect(events).toEqual(["old:input:QUJDRA==", "old:drag:QUJDRA=="]);
	events.length = 0;
	mode.setToolsExpanded(true);
	ui.renderNow();
	expect(screen()).toContain("expanded preview");
	expect(ui.getFocusedComponent()).not.toBe(drag.focus);
	drag.finish();
	expect(events).toEqual([]);
	click("expanded preview");
	terminal.sendInput("r");
	expect(events).toEqual(["new:release:QUJDRA==", "new:click:QUJDRA==", "new:input:QUJDRA=="]);
}

for (const kind of ["text", "eagerImage", "deferredImage"] as const) {
	it(`handleEvent_${kind}PreviewHidden_dropsFocusAndCapture`, () => checkDelayedPreview(kind, "hidden"));
	it(`handleEvent_${kind}PreviewEdited_waitsForNewClick`, () => checkDelayedPreview(kind, "edited"));
	it(`handleEvent_${kind}PreviewUnchanged_keepsFocusAndCapture`, () => checkDelayedPreview(kind, "unchanged"));
}

async function checkDelayedPreview(
	kind: "text" | "eagerImage" | "deferredImage",
	change: "hidden" | "edited" | "unchanged",
) {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const { preview, message, read } = imagePreview((picture, event) => events.push(`${event}:${picture.data}`));
	const edited = brokenImageFixture();
	let editedContent: CustomMessage["content"] = edited.content;
	if (kind === "text") {
		message.content = "QUJDRA==";
		editedContent = "RUZHSA==";
	} else if (kind === "eagerImage") {
		message.content = [{ type: "image", mimeType: "image/png", data: "QUJDRA==" }];
		editedContent = [{ type: "image", mimeType: "image/png", data: "RUZHSA==" }];
	} else {
		read.mockReturnValue("QUJDRA==");
		edited.read.mockReturnValue("RUZHSA==");
	}
	const { emit, ui, terminal, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.registerMessageRenderer(message.customType, ({ content }, options) =>
					typeof content === "string"
						? previewControl(options.expanded, (event) => events.push(`${event}:${content}`))
						: preview({ content }, options),
				);
				pi.on("message_end", async () => {
					paused.resolve();
					await release.promise;
					if (change === "hidden") return { message: { ...message, display: false } };
					if (change === "edited") return { message: { ...message, content: editedContent } };
				});
			},
		],
	});
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	let drag: ReturnType<typeof startPreviewDrag>;
	try {
		await paused.promise;
		ui.renderNow();
		expect(read).not.toHaveBeenCalled();
		drag = startPreviewDrag(ui, terminal);
		expect(events).toEqual(["input:QUJDRA==", "drag:QUJDRA=="]);
		events.length = 0;
	} finally {
		release.resolve();
		await ending;
	}
	ui.renderNow();
	expect(screen().includes("open preview")).toBe(change !== "hidden");
	expect(ui.getFocusedComponent() === drag.focus).toBe(change === "unchanged");
	drag.finish();
	if (change === "unchanged") {
		expect(events).toEqual(["input:QUJDRA==", "drag:QUJDRA==", "release:QUJDRA=="]);
		return;
	}
	expect(events).toEqual([]);
	if (change === "edited") {
		expect(edited.read).not.toHaveBeenCalled();
		click("open preview");
		terminal.sendInput("r");
		expect(events).toEqual(["release:RUZHSA==", "click:RUZHSA==", "input:RUZHSA=="]);
	}
}

it("customMessage_unrelatedClickError_propagates", () => {
	const error = new Error("[Image unavailable]");
	const { click } = imagePreviewFixture("customMessage", (_picture, event) => {
		if (event === "click") throw error;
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

it("renderSessionEntries_inlineBmpFails_keepsWarningWithImagesOffUntilSuccessfulRead", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	onTestFinished(resetCapabilitiesCache);
	const { mode, session, ui, screen, terminal, pages, getTool } = historyFixture();
	const { content, image, read } = brokenImageFixture();
	image.mimeType = "image/bmp";
	session.settingsManager.getShowImages.mockReturnValue(true);
	mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }, ...prompts));
	ui.renderNow();
	expect(read).not.toHaveBeenCalled();
	ui.scrollToTop();
	ui.renderNow();
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();

	function evict() {
		ui.scrollToBottom();
		ui.renderNow();
		expect(pages()[0].isMounted).toBe(false);
	}
	session.settingsManager.getShowImages.mockReturnValue(false);
	read.mockReturnValue("QUJDRA==");
	evict();
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(screen()).not.toContain("[Image: [image/bmp]]");
	expect(read).toHaveBeenCalledOnce();
	terminal.sendInput("\x1b");

	evict();
	getTool.mockReturnValue({
		renderResult({ content }) {
			const picture = content.find((block) => block.type === "image");
			return new Text(picture?.data ?? "", 0, 0);
		},
	});
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("QUJDRA==");
	expect(screen()).not.toContain("[Image unavailable]");
	evict();
	getTool.mockReturnValue(undefined);
	ui.scrollToTop();
	ui.renderNow();
	expect(screen()).toContain("[Image: [image/bmp]]");
	expect(screen()).not.toContain("[Image unavailable]");
	expect(read).toHaveBeenCalledTimes(2);
});

it("toolExecution_callGetterReadsImageOnExpansion_keepsTextAndWarning", () => checkRendererGetter("renderCall"));

it("toolExecution_resultGetterReadsImageOnExpansion_keepsTextAndWarning", () => checkRendererGetter("renderResult"));

it("toolExecution_shellGetterRetainsImage_reusesShellForPaintAndInput", () => checkRendererGetter("renderShell"));

function checkRendererGetter(property: keyof ToolRenderers) {
	const { mode, ui, screen, click, getTool } = historyFixture();
	const { content, read } = brokenImageFixture();
	const previewClick = vi.fn();
	let retained: ImageContent | undefined;
	getTool.mockReturnValue({
		get renderShell(): "self" {
			if (property === "renderShell") void retained?.data;
			return "self";
		},
		get renderCall() {
			if (property === "renderCall") void retained?.data;
			return () => new Text("custom call", 0, 0);
		},
		get renderResult(): ToolRenderers["renderResult"] {
			if (property === "renderResult") void retained?.data;
			return (result, { expanded }) => {
				retained = result.content.find((block) => block.type === "image");
				return previewControl(expanded, (event) => {
					if (event === "click") previewClick(expanded);
				});
			};
		},
	});
	mode.renderSessionEntries(entries(assistant(pictureCall), { ...result(pictureCall), content }));
	ui.renderNow();
	expect(screen()).toMatch(/custom call.*open preview/s);
	expect(read).not.toHaveBeenCalled();
	mode.setToolsExpanded(true);
	ui.renderNow();
	if (property === "renderShell") {
		expect(screen()).toMatch(/^expanded preview/m);
		click("expanded preview");
		ui.renderNow();
		expect(previewClick).toHaveBeenCalledExactlyOnceWith(true);
		expect(screen()).not.toContain("[Image unavailable]");
		expect(read).not.toHaveBeenCalled();
		return;
	}
	expect(screen()).toMatch(/pictures.*before.*after/s);
	expect(screen()).not.toMatch(/custom call|expanded preview/);
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
}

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

for (const source of ["callRender", "resultClick"]) {
	it(`toolExecution_${source}ReadsRetainedPartialImage_keepsFinalTextAndWarning`, async () => {
		const { mode, ui, getTool, click, screen, terminal } = historyFixture();
		const { content, read } = brokenImageFixture();
		type Context = ToolRenderContext<{ image?: ImageContent }>;
		getTool.mockReturnValue({
			renderCall(_args, _theme, { state, isPartial }: Context) {
				if (isPartial || source !== "callRender") return new Text("pictures", 0, 0);
				return { render: () => [state.image?.data ?? "waiting"], invalidate: () => {} };
			},
			renderResult(result, { isPartial, expanded }, _theme, { state }: Context) {
				if (isPartial) state.image = result.content.find((block) => block.type === "image");
				return previewControl(expanded, (event) => {
					if (event === "click") void state.image?.data;
				});
			},
		});
		const tool = { toolName: pictureCall.name, toolCallId: pictureCall.id, args: pictureCall.arguments };
		await mode.handleEvent({ type: "tool_execution_start", ...tool });
		await mode.handleEvent({
			type: "tool_execution_update",
			...tool,
			partialResult: { content, details: undefined },
		});
		ui.renderNow();
		expect(read).not.toHaveBeenCalled();
		await mode.handleEvent({
			type: "tool_execution_end",
			...tool,
			result: { content: result(pictureCall, "final text").content, details: undefined },
			isError: false,
		});
		ui.renderNow();
		if (source === "resultClick") {
			expect(read).not.toHaveBeenCalled();
			click("open preview");
			ui.renderNow();
		}
		expect(screen()).toContain("final text");
		expect(screen()).not.toContain("before");
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		expect(read).toHaveBeenCalledOnce();
	});
}

it("renderSessionEntries_truncatedGrep_keepsFailedImageVisibleAndSearchable", () => checkBuiltInPreview("grep"));

it("renderSessionEntries_truncatedReadError_keepsFailedImageVisibleAndSearchable", () => checkBuiltInPreview("read"));

function checkBuiltInPreview(name: "grep" | "read") {
	const { mode, ui, terminal, screen, getTool } = historyFixture();
	terminal.resize(80, 32);
	getTool.mockReturnValue(name === "grep" ? grepRenderers : readRenderers);
	const args: ToolCall["arguments"] = name === "grep" ? { pattern: "line" } : { path: "notes.txt" };
	const call: ToolCall = { type: "toolCall", id: name, name, arguments: args };
	const lines = Array.from({ length: name === "grep" ? 15 : 10 }, (_, i) => `line ${i + 1}`);
	const output = result(call, `${lines.join("\n")}\nhidden line`);
	output.isError = name === "read";
	output.content.push(brokenImageFixture().image);
	mode.renderSessionEntries(entries(...prompts, assistant(call), output));
	ui.renderNow();
	expect(screen()).toContain("line 1");
	expect(screen()).not.toContain("hidden line");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	terminal.sendInput("\x1b");
	mode.setToolsExpanded(true);
	ui.renderNow();
	expect(screen()).toContain("hidden line");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
}

it("renderSessionEntries_successfulReadCollapsedAgain_keepsFailedImageSearchable", () => checkImageCycle("read"));

it("setToolsExpanded_conditionalRebuild_keepsCollapsedReadFailureSearchable", () =>
	checkImageCycle("read", "conditional"));

it("renderSessionEntries_evictedCollapsedRead_findsFailedImageOnRemount", () => checkImageCycle("read", "evicted"));

it("renderSessionEntries_truncatedBashExpanded_keepsFailedImageSearchable", () => checkImageCycle("bash"));

function checkImageCycle(name: "read" | "bash", scenario: "mounted" | "conditional" | "evicted" = "mounted") {
	const { mode, ui, terminal, screen, getTool, session, pages } = historyFixture();
	const { image, read } = brokenImageFixture();
	getTool.mockReturnValue(name === "read" ? readRenderers : createShellRenderers("$"));
	const args: ToolCall["arguments"] = name === "read" ? { path: "notes.txt" } : { command: "cat notes.txt" };
	const call: ToolCall = { type: "toolCall", id: name, name, arguments: args };
	const footer = "\n\n[Showing lines 2-7 of 7. Full output: output.log]";
	const output = result(call, `hidden line\n1\n2\n3\n4\n5${name === "bash" ? footer : ""}`);
	if (name === "bash") {
		output.details = {
			fullOutputPath: "output.log",
			truncation: { truncated: true, truncatedBy: "lines", outputLines: 6, totalLines: 7 },
		};
	}
	output.content.push(image);
	const saved = entries(...prompts, assistant(call), output);
	if (scenario === "conditional") {
		session.extensionRunner.getEntryRenderer.mockReturnValue(renderConditionalEntry);
		saved.push({
			type: "custom",
			id: "conditional",
			customType: "note",
			parentId: saved.at(-1)!.id,
			timestamp: new Date(0).toISOString(),
		});
	}
	mode.renderSessionEntries(saved);
	ui.renderNow();
	if (name === "read") expect(read).not.toHaveBeenCalled();
	else expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	for (const isExpanded of [true, false]) {
		mode.setToolsExpanded(isExpanded);
		ui.renderNow();
		expect(screen().includes("hidden line")).toBe(isExpanded);
		if (name === "bash") expect(screen().match(/Full output: output\.log/g)).toHaveLength(1);
		if (scenario === "conditional") expect(screen().includes("conditional")).toBe(isExpanded);
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		if (isExpanded && scenario !== "mounted") continue;
		if (scenario === "evicted") {
			ui.scrollToTop();
			ui.renderNow();
			expect(pages().at(-1)?.isMounted).toBe(false);
		}
		searchHistory(terminal, "unavailable");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		if (!isExpanded) expect(screen()).not.toContain("hidden line");
		terminal.sendInput("\x1b");
	}
	expect(read).toHaveBeenCalledOnce();
}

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

for (const role of ["user", "assistant"] as const) {
	it(`setOutputPad_${role}QuoteUnpadded_keepsSelectionUntilRemoved`, async () => {
		const { mode, ui, pages, screen, copySelection } = selectWrappedQuote(role);
		const message = pages()[0].children[0];
		assert(message instanceof UserMessageComponent || message instanceof AssistantMessageComponent);
		expect(screen()).toMatch(/^ │ fghij/m);
		mode.outputPad = 0;
		message.setOutputPad(mode.outputPad);
		ui.renderNow();
		expect(screen()).toMatch(/^│ fghij/m);
		expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
		expect(copySelection).toHaveBeenCalledExactlyOnceWith("fghij");
		message.clear();
		ui.renderNow();
		expect(await ui.copyActiveSelectionToClipboard()).toBe(false);
		expect(copySelection).toHaveBeenCalledOnce();
	});
}

const registeredPreviews = ["registeredCustom", "defaultTool", "selfTool"] as const;
type RegisteredPreview = (typeof registeredPreviews)[number];

function previewEntries(
	fixture: ReturnType<typeof historyFixture>,
	role: RegisteredPreview,
	text: string,
	render: (_message: unknown, options: { expanded: boolean }) => Component,
) {
	if (role === "registeredCustom") {
		fixture.session.extensionRunner.getMessageRenderer.mockReturnValue(render);
		return entries({ role: "custom", customType: "note", content: text, display: true, timestamp: 0 }, ...prompts);
	}
	fixture.getTool.mockReturnValue({ renderShell: role === "defaultTool" ? "default" : "self", renderResult: render });
	return entries(assistant(pictureCall), result(pictureCall, text), ...prompts);
}

function appendConditionalEntry({ session }: ReturnType<typeof historyFixture>, saved: SessionEntry[]) {
	session.extensionRunner.getEntryRenderer.mockReturnValue(renderConditionalEntry);
	saved.push({
		type: "custom",
		id: "conditional",
		customType: "note",
		parentId: saved.at(-1)?.id ?? null,
		timestamp: new Date(0).toISOString(),
	});
}

for (const role of registeredPreviews) {
	const name = role === "registeredCustom" ? "registered" : role;
	const checkPreviewSelection = async (scenario: "mounted" | "conditional" | "conditionalSibling") => {
		const fixture = historyFixture();
		const { mode, ui, terminal, screen, copySelection } = fixture;
		const preview = new Container();
		const first = new Text("first", 0, 0);
		const sibling = new Text("f i r s t", 0, 0);
		preview.addChild(first);
		preview.addChild(sibling);
		const saved = previewEntries(fixture, role, "text", (_message, { expanded }) => {
			if (expanded) preview.removeChild(scenario === "conditionalSibling" ? sibling : first);
			return preview;
		});
		if (scenario !== "mounted") appendConditionalEntry(fixture, saved);
		mode.renderSessionEntries(saved);
		ui.renderNow();
		ui.scrollToTop();
		ui.renderNow();
		expect(screen()).toContain("f i r s t");
		const lines = screen().split("\n");
		const row = lines.findIndex((line) => line.includes("first"));
		expect(row).toBeGreaterThanOrEqual(0);
		const column = lines[row].indexOf("first") + 1;
		terminal.sendInput(`\x1b[<0;${column};${row + 1}M`);
		terminal.sendInput(`\x1b[<0;${column + 4};${row + 1}m`);
		expect(ui.hasActiveSelection()).toBe(true);
		mode.setToolsExpanded(true);
		ui.renderNow();
		if (scenario === "conditionalSibling") {
			expect(screen()).toContain("first");
			expect(screen()).not.toContain("f i r s t");
			expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
			expect(copySelection).toHaveBeenCalledExactlyOnceWith("first");
			return;
		}
		expect(screen()).not.toContain("first");
		expect(screen()).toContain("f i r s t");
		expect(await ui.copyActiveSelectionToClipboard()).toBe(false);
		expect(copySelection).not.toHaveBeenCalled();
	};

	it(`setToolsExpanded_${name}PreviewLosesSelectedChild_doesNotCopySpacedSuccessor`, () =>
		checkPreviewSelection("mounted"));
	it(`setToolsExpanded_${name}ConditionalRebuildLosesSelectedChild_doesNotCopySpacedSuccessor`, () =>
		checkPreviewSelection("conditional"));
	it(`setToolsExpanded_${name}ConditionalRebuildLosesSibling_copiesSurvivingChild`, () =>
		checkPreviewSelection("conditionalSibling"));
}

for (const role of ["user", "assistant", "custom", ...registeredPreviews] as const) {
	it(`renderSessionEntries_${role}QuoteWidenedAndEvicted_copiesSelectedWord`, async () => {
		const { ui, terminal, pages, screen, copySelection } = selectWrappedQuote(role);
		terminal.resize(40, terminal.rows);
		ui.renderNow();
		expect(screen()).toContain("│ abcde fghij");
		expect(ui.hasActiveSelection()).toBe(true);
		ui.scrollToBottom();
		ui.renderNow();
		expect(pages()[0].isMounted).toBe(false);
		expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
		expect(copySelection).toHaveBeenCalledExactlyOnceWith("fghij");
	});
}

for (const refresh of ["settings", "conditional"] as const) {
	it(`interactiveMode_${refresh}Rebuild_keepsRegisteredPreviewQuoteSelected`, async () => {
		const { mode, session, ui, pages, screen, copySelection } = selectWrappedQuote("registeredCustom", refresh);
		const previous = pages()[0];
		expect(previous.isMounted).toBe(true);
		if (refresh === "settings") {
			session.settingsManager.getNotices.mockReturnValue({ cacheMisses: false, cacheWarming: true });
			mode.rebuildChatFromMessages();
		} else mode.setToolsExpanded(true);
		ui.renderNow();
		expect(pages()[0]).not.toBe(previous);
		expect(screen()).toContain("│ fghij");
		expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
		expect(copySelection).toHaveBeenCalledExactlyOnceWith("fghij");
	});
}

function selectWrappedQuote(
	role: "user" | "assistant" | "custom" | RegisteredPreview,
	refresh?: "settings" | "conditional",
) {
	const fixture = historyFixture();
	const { mode, ui, terminal, screen, session } = fixture;
	const text = "> abcde fghij";
	let saved: SessionEntry[];
	if (role === "user") saved = entries({ ...prompts[0], content: text }, ...prompts);
	else if (role === "assistant") saved = entries(assistant({ type: "text", text }), ...prompts);
	else if (role === "custom") {
		saved = entries({ role: "custom", customType: "note", content: text, display: true, timestamp: 0 }, ...prompts);
	} else {
		const markdownTheme = theme.getMarkdownTheme();
		saved = previewEntries(fixture, role, text, () => new Markdown(text, 0, 0, markdownTheme));
	}
	if (refresh === "conditional") appendConditionalEntry(fixture, saved);
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	terminal.resize(9, terminal.rows);
	mode.renderSessionEntries(saved);
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	if (role === "registeredCustom") expect(screen()).not.toContain("[note]");
	const lines = screen().split("\n");
	const row = lines.findIndex((line) => line.includes("│ fghij"));
	expect(row).toBeGreaterThan(0);
	expect(lines[row - 1]).toContain("│ abcde");
	const column = lines[row].indexOf("fghij") + 1;
	terminal.sendInput(`\x1b[<0;${column};${row + 1}M`);
	terminal.sendInput(`\x1b[<0;${column + 4};${row + 1}m`);
	expect(ui.hasActiveSelection()).toBe(true);
	return fixture;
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

async function resumedHistoryFixture(count = 96, options?: HarnessOptions) {
	const fixture = await liveHistoryFixture(options);
	const { mode, session, ui, emit } = fixture;
	for (const prompt of prompts.slice(0, count)) session.sessionManager.appendMessage(prompt);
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

for (const source of ["shortHistory", "directBash", "deferredBash", "boundaryCustom"]) {
	it(`rebuildChatFromMessages_${source}BecomesPaged_keepsPositionAndSelection`, async () => {
		const fixture = await resumedHistoryFixture(source === "shortHistory" ? 32 : 96);
		const { mode, session, record, pages } = fixture;
		for (let i = 96; i < 128; i++) await record({ ...prompts[0], content: `request ${i}` });
		if (source === "shortHistory") {
			expect(pages()).toHaveLength(0);
			return checkSelectedOutput(fixture, "request 16");
		}
		if (source === "boundaryCustom") {
			const id = session.sessionManager.appendCustomMessageEntry("note", source, true);
			const entry = session.sessionManager.getEntry(id);
			assert.isDefined(entry);
			await mode.handleEvent({ type: "entry_appended", entry });
		} else {
			vi.spyOn(session.extensionRunner, "emitUserBash").mockResolvedValue({
				result: { output: source, exitCode: 0, cancelled: false, truncated: false },
			});
			const streaming = vi.spyOn(session, "isStreaming", "get").mockReturnValue(source === "deferredBash");
			await mode.handleBashCommand("example");
			expect(session.hasPendingBashMessages).toBe(source === "deferredBash");
			if (source === "deferredBash") {
				const flush: AgentSession["_flushPendingBashMessages"] = Reflect.get(session, "_flushPendingBashMessages");
				flush.call(session);
				streaming.mockReturnValue(false);
				await mode.handleEvent({ type: "agent_settled", aborted: false });
			}
		}
		for (let i = 128; i < 144; i++) await record({ ...prompts[0], content: `request ${i}` });
		await checkSelectedOutput(fixture, source);
	});
}

it("rebuildChatFromMessages_completedAssistantBecomesPaged_keepsPositionAndSelection", () =>
	checkSelectedLiveOutput("assistant"));

it("rebuildChatFromMessages_completedToolBecomesPaged_keepsPositionAndSelection", () =>
	checkSelectedLiveOutput("toolResult"));

it("rebuildChatFromMessages_liveCacheMiss_keepsPositionAndSelectionUntilHidden", async () => {
	const fixture = await cacheMissFixture("notice");
	await checkSelectedOutput(fixture, "Cache miss: 100k tokens re-billed");
	fixture.session.settingsManager.setNotice("cacheMisses", false);
	fixture.mode.rebuildChatFromMessages();
	fixture.ui.renderNow();
	expect(fixture.screen()).not.toContain("Cache miss");
	expect(await fixture.ui.copyActiveSelectionToClipboard()).toBe(false);
});

it("rebuildChatFromMessages_toolStartsAfterNotice_keepsCacheMissSelected", async () => {
	const fixture = await cacheMissFixture("lateTool");
	await checkSelectedOutput(fixture, "Cache miss: 100k tokens re-billed");
});

it("rebuildChatFromMessages_smallCacheMiss_keepsAssistantSelectedWithoutNotice", async () => {
	const fixture = await cacheMissFixture("small");
	await checkSelectedOutput(fixture, "second response");
	expect(fixture.screen()).not.toContain("Cache miss");
});

it("rebuildChatFromMessages_disabledCacheMiss_keepsAssistantSelectedWhenNoticeAppears", async () => {
	const fixture = await cacheMissFixture("disabled");
	fixture.session.settingsManager.setNotice("cacheMisses", true);
	await checkSelectedOutput(fixture, "second response");
	expect(fixture.screen()).toContain("Cache miss: 100k tokens re-billed");
});

async function cacheMissFixture(kind: "notice" | "lateTool" | "small" | "disabled") {
	const fixture = await resumedHistoryFixture();
	const { record, session, ui, screen } = fixture;
	session.settingsManager.setNotice("cacheMisses", kind !== "disabled");
	const first = assistant({ type: "text", text: "first response" });
	first.stopReason = "stop";
	first.usage.cacheWrite = 100_000;
	await record(first);
	await record({ ...prompts[0], content: "next request" });
	const second = assistant({ type: "text", text: "second response" });
	second.usage.cacheWrite = kind === "small" ? 10_000 : 100_000;
	const call: ToolCall = { type: "toolCall", name: "lookup", id: "lookup", arguments: {} };
	if (kind === "lateTool") second.content.push(call);
	else second.stopReason = "stop";
	await record(second);
	ui.renderNow();
	expect(screen().includes("Cache miss")).toBe(kind === "notice" || kind === "lateTool");
	if (kind === "lateTool") await finishLookup(fixture, call);
	for (let i = 0; i < 16; i++) await record({ ...prompts[0], content: `later request ${i}` });
	return fixture;
}

async function checkSelectedLiveOutput(role: "assistant" | "toolResult") {
	const fixture = await resumedHistoryFixture();
	const { emit, record } = fixture;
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
		await finishLookup(fixture, call);
	}
	await checkSelectedOutput(fixture, role === "assistant" ? "response 16" : "result 16");
}

async function finishLookup(
	{ emit, record }: Awaited<ReturnType<typeof resumedHistoryFixture>>,
	call: ToolCall,
	output = result(call, "result 16"),
) {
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

async function checkSelectedOutput(fixture: Awaited<ReturnType<typeof resumedHistoryFixture>>, selected: string) {
	const { mode, session, ui, transcript, screen, terminal, copySelection, pages } = fixture;
	ui.renderNow();
	if (pages().length) transcript.scrollToMatchingPageRow(-1, new RegExp(selected));
	else transcript.scrollTo(fixture.chat.render(80).findIndex((line) => line.includes(selected)));
	ui.renderNow();
	const first = screen().split("\n")[0];
	expect(first).toContain(selected);
	const column = first.indexOf(selected) + 1;
	terminal.sendInput(`\x1b[<0;${column};1M`);
	terminal.sendInput(`\x1b[<0;${column + selected.length - 1};1m`);
	expect(ui.hasActiveSelection()).toBe(true);
	session.settingsManager.setShowLinkUrls(!session.settingsManager.getShowLinkUrls());
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(pages().length).toBeGreaterThan(0);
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

interface LiveSelection {
	name: string;
	source: "shell" | "codemode" | "mcp" | "fallback" | "edit";
	change: "timer" | "partial" | "final" | "expansion";
	word?: string;
	isMidDrag?: boolean;
}

const liveSelections: LiveSelection[] = [
	{ name: "runningShellTimer", source: "shell", change: "timer" },
	{ name: "runningShellTimerMidDrag", source: "shell", change: "timer", isMidDrag: true },
	{ name: "shellIdenticalPartial", source: "shell", change: "partial" },
	{ name: "shellFinalResult", source: "shell", change: "final" },
	{ name: "runningCodemodeTimer", source: "codemode", change: "timer" },
	{ name: "mcpIdenticalPartial", source: "mcp", change: "partial" },
	{ name: "fallbackIdenticalPartial", source: "fallback", change: "partial" },
	{ name: "fallbackTitleExpanded", source: "fallback", change: "expansion", word: "lookup" },
	{ name: "editDiffExpanded", source: "edit", change: "expansion", word: "replacement" },
];

for (const { name, source, change, word = "ready", isMidDrag } of liveSelections) {
	it(`toolExecution_${name}_keepsSelectedWord`, async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { mode, ui, terminal, getTool, screen, copySelection } = historyFixture();
		const renderers: Record<LiveSelection["source"], ToolRenderers> = {
			shell: createShellRenderers("$"),
			codemode: codemodeRenderers,
			mcp: createMcpToolRenderers("server/tool"),
			fallback: {},
			edit: { renderShell: "self", ...editRenderers },
		};
		getTool.mockReturnValue(renderers[source]);
		const args = source === "codemode" ? { code: "ready()" } : {};
		const tool = { toolCallId: "live", toolName: "lookup", args };
		const output = {
			content: [{ type: "text" as const, text: source === "codemode" ? "" : "ready" }],
			details: source === "edit" ? { diff: "-1 original\n+1 replacement" } : undefined,
		};
		const update: AgentSessionEvent = { type: "tool_execution_update", ...tool, partialResult: output };
		const end: AgentSessionEvent = { type: "tool_execution_end", ...tool, result: output, isError: false };
		await mode.handleEvent({ type: "tool_execution_start", ...tool });
		await mode.handleEvent(source === "edit" ? end : update);
		ui.renderNow();
		const { column, row } = findWord(screen(), word);
		const release = `\x1b[<0;${column + word.length - 1};${row}m`;
		terminal.sendInput(`\x1b[<0;${column};${row}M`);
		if (isMidDrag) terminal.sendInput(`\x1b[<32;${column + 2};${row}M`);
		else terminal.sendInput(release);
		expect(ui.hasActiveSelection()).toBe(true);
		if (change === "timer") {
			expect(screen()).toContain("Elapsed 0.0s");
			vi.advanceTimersByTime(1000);
		} else if (change === "partial") await mode.handleEvent(update);
		else if (change === "final") await mode.handleEvent(end);
		else mode.setToolsExpanded(true);
		ui.renderNow();
		if (change === "timer") expect(screen()).toContain("Elapsed 1.0s");
		if (change === "final") expect(screen()).toContain("Took 0.0s");
		if (isMidDrag) terminal.sendInput(release);
		expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
		expect(copySelection).toHaveBeenCalledExactlyOnceWith(word);
	});
}

it("handleBashCommand_outputArrives_keepsSelectedCommandAndOutput", async () => {
	const { mode, ui, terminal, session, screen, copySelection } = historyFixture();
	const started = Promise.withResolvers<((chunk: string) => void) | undefined>();
	const finish = Promise.withResolvers<void>();
	session.executeBash.mockImplementation(async (_command, onChunk) => {
		started.resolve(onChunk);
		await finish.promise;
		return { output: "ready\nmore\ndone\n", exitCode: 0, cancelled: false, truncated: false };
	});
	const running = mode.handleBashCommand("example");
	try {
		const append = await started.promise;
		assert.isDefined(append);
		append("ready\n");
		for (const { word, chunk } of [
			{ word: "ready", chunk: "more" },
			{ word: "example", chunk: "done" },
		]) {
			ui.renderNow();
			const { column, row } = findWord(screen(), word);
			terminal.sendInput(`\x1b[<0;${column};${row}M`);
			terminal.sendInput(`\x1b[<0;${column + word.length - 1};${row}m`);
			expect(ui.hasActiveSelection()).toBe(true);
			append(`${chunk}\n`);
			ui.renderNow();
			expect(screen()).toContain(chunk);
			expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
			expect(copySelection).toHaveBeenLastCalledWith(word);
		}
	} finally {
		finish.resolve();
		await running;
	}
});

function findWord(screen: string, word: string) {
	const lines = screen.split("\n");
	const row = lines.findIndex((line) => line.includes(word));
	expect(row).toBeGreaterThanOrEqual(0);
	return { column: lines[row].indexOf(word) + 1, row: row + 1 };
}

it("rebuildChatFromMessages_delayedUser_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("User"));

it("rebuildChatFromMessages_delayedCustom_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("Custom"));

it("rebuildChatFromMessages_delayedHiddenCustom_showsOnlyTheFinalPrompt", () => checkDelayedPrompt("HiddenCustom"));

it("rebuildChatFromMessages_selfUnsubscribingHandler_showsOnlyTheFinalPrompt", () =>
	checkDelayedPrompt("User", "once"));

it("handleEvent_delayedUnchangedSkill_keepsClickedExpansion", () => checkDelayedSkill("noResult"));

it("handleEvent_delayedPassThroughSkill_keepsClickedExpansion", () => checkDelayedSkill("passThrough"));

it("handleEvent_delayedUnchangedUserCopy_keepsClickedSkillExpanded", () => checkDelayedSkill("copy"));

it("handleEvent_delayedUserCopyWithEditedPrompt_refreshesTextBelowSkill", () => checkDelayedSkill("editPrompt"));

async function checkDelayedSkill(handlerResult: "noResult" | "passThrough" | "copy" | "editPrompt") {
	const skill = '<skill name="demo" location="demo.md">\nskill body\n</skill>';
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { emit, ui, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.on("message_end", async ({ message }) => {
					paused.resolve();
					await release.promise;
					if (handlerResult === "passThrough") return { message };
					if (handlerResult === "copy") return { message: { ...message } };
					if (handlerResult === "editPrompt" && message.role === "user") {
						return { message: { ...message, content: `${skill}\n\nedited prompt` } };
					}
				});
			},
		],
	});
	const message = { ...prompts[0], content: handlerResult === "editPrompt" ? `${skill}\n\noriginal prompt` : skill };
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	try {
		await paused.promise;
		ui.renderNow();
		expect(screen()).not.toContain("skill body");
		if (handlerResult === "editPrompt") expect(screen()).toContain("original prompt");
		click("[skill]");
		ui.renderNow();
		expect(screen()).toContain("skill body");
	} finally {
		release.resolve();
		await ending;
	}
	ui.renderNow();
	expect(screen().match(/\[skill\]/g)).toHaveLength(1);
	if (handlerResult === "editPrompt") {
		expect(screen()).not.toContain("original prompt");
		expect(screen().match(/edited prompt/g)).toHaveLength(1);
	} else {
		expect(screen().match(/skill body/g)).toHaveLength(1);
	}
}

const renderProgress: MessageRenderer<{ status: string; values?: number[] }> = ({ content, details }) => {
	const block: (ImageContent & { caption?: string }) | undefined =
		typeof content === "string" ? undefined : content.find((part) => part.type === "image");
	const last = details?.values?.at(-1);
	const status = `Status: ${block?.caption ?? details?.status}${last === undefined ? "" : ` ${last}`}`;
	let isOpen = false;
	return {
		render: () => (isOpen ? [status, "Individual detail"] : [status]),
		invalidate: () => {},
		handleMouse(event) {
			if (event.type === "click") isOpen = !isOpen;
			return { handled: true };
		},
	};
};

for (const edit of ["details", "imageCaption", "unchanged"] as const) {
	const outcome = edit === "unchanged" ? "keepsCurrentStatusAndLocalExpansion" : "refreshesStatus";
	it(`handleEvent_${edit}CustomPassThrough_${outcome}`, async () => {
		const details = { status: "pending" };
		const { image, read } = brokenImageFixture();
		const picture = Object.assign(image, { caption: "pending" });
		const message: CustomMessage = {
			role: "custom",
			customType: "progress",
			content: edit === "imageCaption" ? [picture] : "Progress",
			details,
			display: true,
			timestamp: 0,
		};
		const { emit, mode, ui, screen, click } = await liveHistoryFixture({
			extensionFactories: [
				(pi) => {
					pi.registerMessageRenderer("progress", renderProgress);
					pi.on("message_end", ({ message }) => {
						if (edit === "details") details.status = "complete";
						if (edit === "imageCaption") picture.caption = "complete";
						return { message };
					});
				},
			],
		});
		await emit({ type: "message_start", message });
		ui.renderNow();
		expect(screen()).toContain("Status: pending");
		if (edit === "unchanged") {
			click("Status: pending");
			ui.renderNow();
			expect(screen()).toContain("Individual detail");
		}
		await emit({ type: "message_end", message });
		const expected = edit === "unchanged" ? "Status: pending" : "Status: complete";
		ui.renderNow();
		expect(screen().match(/Status: \w+/g)).toEqual([expected]);
		if (edit === "unchanged") expect(screen()).toContain("Individual detail");
		mode.rebuildChatFromMessages();
		ui.renderNow();
		expect(screen().match(/Status: \w+/g)).toEqual([expected]);
		expect(read).not.toHaveBeenCalled();
	});
}

it("handleEvent_unchanged1024Values_keepsOpenDetail", () => checkDelayedProgress(1024, "unchanged"));

it("handleEvent_editedLastOf1024Values_refreshesStatus", () => checkDelayedProgress(1024, "editLast"));

it("handleEvent_unchangedCustomCopy_keepsOpenDetail", () => checkDelayedProgress(1024, "copy"));

it("handleEvent_customCopyWithEditedLastValue_refreshesStatus", () => checkDelayedProgress(1024, "copyEditLast"));

function sessionImageFixture() {
	const data = "A".repeat(100_000);
	const [entry] = entries({ role: "user", content: [{ type: "image", mimeType: "image/png", data }], timestamp: 0 });
	const saved = new SessionImages().store(entry, data.length);
	assert(saved.type === "message" && saved.message.role === "user" && typeof saved.message.content !== "string");
	const [image] = saved.message.content;
	assert(image.type === "image");
	const descriptor = Object.getOwnPropertyDescriptor(image, "data");
	assert.isDefined(descriptor);
	const reader = sessionImageReader(image, descriptor);
	assert(reader?.kind === "snapshot");
	return { image, read: vi.spyOn(reader, "read") };
}

it("handleEvent_copiedCustomContent_keepsWarningAfterRebuild", { skip: process.platform === "win32" }, () =>
	checkCopiedCustomWarning("array"),
);

it("handleEvent_copiedCustomImage_keepsWarningAfterRebuild", { skip: process.platform === "win32" }, () =>
	checkCopiedCustomWarning("image"),
);

async function checkCopiedCustomWarning(copy: "array" | "image") {
	const { image, read } = sessionImageFixture();
	read.mockImplementationOnce(() => {
		throw new Error("snapshot read failed");
	});
	const open = vi.fn<(length: number) => void>();
	const { preview, message } = imagePreview((picture, event) => {
		if (event === "click") open(picture.data.length);
	});
	const original = [image];
	message.content = original;
	const { mode, session, emit, ui, terminal, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.registerMessageRenderer(message.customType, preview);
				pi.on("message_end", ({ message }) => {
					if (message.role !== "custom") return;
					const content =
						copy === "array"
							? message.content.slice()
							: [Object.defineProperties({}, Object.getOwnPropertyDescriptors(image)) as ImageContent];
					return { message: { ...message, content } };
				});
			},
		],
	});
	session.settingsManager.setShowImages(false);
	await emit({ type: "message_start", message });
	ui.renderNow();
	const row = ui.getScreenLines().findIndex((line) => line.includes("open preview")) + 1;
	expect(row).toBeGreaterThan(0);
	terminal.sendInput(`\x1b[<0;2;${row}M`);
	await emit({ type: "message_end", message });
	ui.renderNow();
	const recorded = session.sessionManager.getLeafEntry();
	assert(recorded?.type === "custom_message");
	expect(recorded.content === original).toBe(false);
	expect(recorded.content[0] === image).toBe(copy === "array");
	expect(read).not.toHaveBeenCalled();
	terminal.sendInput(`\x1b[<0;2;${row}m`);
	ui.renderNow();
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(open).not.toHaveBeenCalled();
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).toContain("open preview");
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("1/1");
	expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
	expect(read).toHaveBeenCalledOnce();
	click("open preview");
	ui.renderNow();
	expect(read).toHaveBeenCalledTimes(2);
	expect(open).toHaveBeenCalledExactlyOnceWith(100_000);
	expect(screen()).not.toContain("[Image unavailable]");
	expect(screen()).toContain("No matches");
}

it("handleEvent_statusEditedWithCopiedContent_keepsPendingImageWarning", { skip: process.platform === "win32" }, () =>
	checkEditedStatusWarning("same"),
);

it("handleEvent_statusEditedWithNewImage_dropsPendingImageWarning", { skip: process.platform === "win32" }, () =>
	checkEditedStatusWarning("replacement"),
);

async function checkEditedStatusWarning(source: "same" | "replacement") {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { image, read } = sessionImageFixture();
	read.mockImplementationOnce(() => {
		throw new Error("snapshot read failed");
	});
	const replacement = brokenImageFixture();
	const { preview, message } = imagePreview((picture, event) => {
		if (event === "click") void picture.data;
	});
	message.content = [image];
	message.details = { status: "pending" };
	const { mode, session, emit, ui, terminal, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.registerMessageRenderer<{ status: string }>(message.customType, (current, options) => {
					const row = preview(current, options);
					row.addChild(new Text(`Status: ${current.details?.status}`, 0, 0));
					return row;
				});
				pi.on("message_end", async ({ message }) => {
					if (message.role !== "custom") return;
					paused.resolve();
					await release.promise;
					const content = source === "same" ? message.content.slice() : [replacement.image];
					return { message: { ...message, content, details: { status: "complete" } } };
				});
			},
		],
	});
	session.settingsManager.setShowImages(false);
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	try {
		await paused.promise;
		ui.renderNow();
		expect(screen()).toContain("Status: pending");
		expect(read).not.toHaveBeenCalled();
		click("open preview");
		ui.renderNow();
		expect(screen().match(/\[Image unavailable\]/g)).toHaveLength(1);
		expect(read).toHaveBeenCalledOnce();
	} finally {
		release.resolve();
		await ending;
	}
	ui.renderNow();
	expect(screen().match(/Status: \w+/g)).toEqual(["Status: complete"]);
	expect(screen().match(/\[Image unavailable\]/g) ?? []).toHaveLength(source === "same" ? 1 : 0);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	searchHistory(terminal, "unavailable");
	ui.renderNow();
	expect(screen()).toContain("Status: complete");
	expect(screen()).toContain(source === "same" ? "1/1" : "No matches");
	expect(read).toHaveBeenCalledOnce();
	expect(replacement.read).not.toHaveBeenCalled();
}

it("handleEvent_largeList_keepsDetailWithoutImageRead", { skip: process.platform === "win32" }, async () => {
	const { image, read } = sessionImageFixture();
	await checkDelayedProgress(16_384, "unchanged", [image]);
	expect(read).not.toHaveBeenCalled();
});

async function checkDelayedProgress(
	count: number,
	edit: "unchanged" | "editLast" | "copy" | "copyEditLast",
	content: CustomMessage["content"] = "Progress",
) {
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const values = Array<number>(count).fill(0);
	const details = { status: "pending", values, shared: values };
	const message: CustomMessage = {
		role: "custom",
		customType: "progress",
		display: true,
		content,
		details,
		timestamp: 0,
	};
	const { emit, ui, screen, click } = await liveHistoryFixture({
		extensionFactories: [
			(pi) => {
				pi.registerMessageRenderer("progress", renderProgress);
				pi.on("message_end", async ({ message }) => {
					paused.resolve();
					await release.promise;
					if (edit === "copy") return { message: { ...message } };
					if (edit === "copyEditLast" && message.role === "custom") {
						const updated = values.with(-1, 1);
						return { message: { ...message, details: { ...details, values: updated, shared: updated } } };
					}
					if (edit === "editLast") details.shared[count - 1] = 1;
					return { message };
				});
			},
		],
	});
	await emit({ type: "message_start", message });
	const ending = emit({ type: "message_end", message });
	try {
		await paused.promise;
		ui.renderNow();
		click("Status: pending 0");
		ui.renderNow();
		expect(screen()).toContain("Individual detail");
	} finally {
		release.resolve();
		await ending;
	}
	ui.renderNow();
	const isUnchanged = edit === "unchanged" || edit === "copy";
	const expected = isUnchanged ? "Status: pending 0" : "Status: pending 1";
	expect(screen().match(/Status: pending \d/g)).toEqual([expected]);
	if (isUnchanged) expect(screen()).toContain("Individual detail");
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

it("rebuildChatFromMessages_linkUrlInsertedBeforeSelection_neverCopiesDifferentText", async () => {
	const { mode, ui, terminal, session, screen, copySelection } = historyFixture();
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	onTestFinished(resetCapabilitiesCache);
	const url = "https://example.com/guide";
	const message = assistant({ type: "text", text: `[Guide](${url}) next` });
	message.stopReason = "stop";
	const saved = entries(...prompts, message);
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	mode.renderSessionEntries(saved);
	ui.renderNow();
	const lines = screen().split("\n");
	const row = lines.findIndex((line) => line.includes("Guide next"));
	expect(row).toBeGreaterThanOrEqual(0);
	expect(getOsc8LinkAtColumn(ui.getScreenLines()[row], lines[row].indexOf("Guide"))).toBe(url);
	const column = lines[row].indexOf("next") + 1;
	terminal.sendInput(`\x1b[<0;${column};${row + 1}M`);
	terminal.sendInput(`\x1b[<0;${column + 3};${row + 1}m`);
	expect(await ui.copyActiveSelectionToClipboard()).toBe(true);
	expect(copySelection).toHaveBeenCalledExactlyOnceWith("next");
	copySelection.mockClear();
	session.settingsManager.getShowLinkUrls.mockReturnValue(true);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen()).toContain(`Guide (${url}) next`);
	const isCopied = await ui.copyActiveSelectionToClipboard();
	expect(copySelection.mock.calls).toEqual(isCopied ? [["next"]] : []);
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

function expandedToolFixture() {
	const fixture = historyFixture();
	const { mode, ui, terminal, screen, getTool } = fixture;
	const { content, read } = brokenImageFixture();
	getTool.mockImplementation((name) => {
		if (name !== pictureCall.name) return;
		return {
			renderShell: "self",
			renderResult({ content }, { expanded }) {
				if (expanded) return new Text("expanded detail", 0, 0);
				const image = content.find((block) => block.type === "image");
				assert.isDefined(image);
				return new Text(image.data, 0, 0);
			},
		};
	});
	const tool = { toolCallId: pictureCall.id, toolName: pictureCall.name };
	const finish = () =>
		mode.handleEvent({
			type: "tool_execution_end",
			...tool,
			isError: false,
			result: { content, details: undefined },
		});
	function checkSearch() {
		searchHistory(terminal, "expanded detail");
		ui.renderNow();
		expect(screen()).toContain("1/1");
		terminal.sendInput("\x1b");
		ui.renderNow();
		expect(screen()).toContain("expanded detail");
		expect(screen()).not.toContain("[Image unavailable]");
		expect(read).not.toHaveBeenCalled();
	}
	return { ...fixture, content, read, finish, checkSearch };
}

it("setToolsExpanded_evictedRunningToolGetsPartialResult_skipsCollapsedImageRead", async () => {
	const { mode, ui, pages, tools, screen, content, read } = expandedToolFixture();
	mode.renderSessionEntries(entries(assistant(pictureCall), ...prompts));
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	const tool = { toolCallId: pictureCall.id, toolName: pictureCall.name, args: pictureCall.arguments };
	await mode.handleEvent({ type: "tool_execution_start", ...tool });
	const active = tools(pages()[0])[0];
	expect(active.isExpanded).toBe(false);
	ui.scrollToBottom();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	mode.setToolsExpanded(true);
	await mode.handleEvent({ type: "tool_execution_update", ...tool, partialResult: { content, details: undefined } });
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	expect(read).not.toHaveBeenCalled();
	ui.scrollToTop();
	ui.renderNow();
	expect(tools(pages()[0])[0]).toBe(active);
	expect(screen()).toContain("expanded detail");
	expect(screen()).not.toContain("[Image unavailable]");
	expect(read).not.toHaveBeenCalled();
});

it("rebuildChatFromMessages_expandedParallelResult_skipsCollapsedImageRead", async () => {
	const { mode, ui, session, screen, finish, checkSearch } = expandedToolFixture();
	const slow: ToolCall = { type: "toolCall", id: "slow", name: "slow", arguments: {} };
	mode.renderSessionEntries(entries(...prompts));
	session.sessionManager.buildContextEntries.mockReturnValue(entries(...prompts, assistant(pictureCall, slow)));
	mode.setToolsExpanded(true);
	for (const call of [pictureCall, slow]) {
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: {} });
	}
	await finish();
	ui.renderNow();
	expect(screen()).toContain("expanded detail");
	mode.rebuildChatFromMessages();
	ui.renderNow();
	checkSearch();
});

it("renderSessionEntries_expandedCallFinishesBeforeFirstMount_skipsCollapsedImageRead", async () => {
	const { mode, ui, pages, getTool, finish, checkSearch } = expandedToolFixture();
	mode.renderSessionEntries(entries(assistant(pictureCall), ...prompts));
	ui.renderNow();
	mode.setToolsExpanded(true);
	await finish();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	expect(getTool).not.toHaveBeenCalled();
	checkSearch();
});

it("renderSessionEntries_pendingToolEvictedBeforeStart_readsResultImageOnlyOnRemount", () =>
	checkEvictedPendingTool("paged"));

it("rebuildChatFromMessages_shortToolPromotedAndEvictedBeforeStart_readsResultImageOnlyOnRemount", () =>
	checkEvictedPendingTool("short"));

async function checkEvictedPendingTool(source: "paged" | "short") {
	const { mode, ui, pages, tools, screen, read, finish, session, pendingTools } = expandedToolFixture();
	read.mockReturnValue("QUJDRA==");
	const saved = entries(assistant(pictureCall), ...prompts);
	if (source === "short") {
		mode.renderSessionEntries(saved.slice(0, 1));
		ui.renderNow();
		expect(pages()).toHaveLength(0);
		expect(pendingTools.has(pictureCall.id)).toBe(true);
		session.sessionManager.buildContextEntries.mockReturnValue(saved);
		mode.rebuildChatFromMessages();
	} else mode.renderSessionEntries(saved);
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	const visited = tools(pages()[0])[0];
	assert.isDefined(visited);
	ui.scrollToBottom();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	await mode.handleEvent({
		type: "tool_execution_start",
		toolCallId: pictureCall.id,
		toolName: pictureCall.name,
		args: pictureCall.arguments,
	});
	await finish();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	expect(read).not.toHaveBeenCalled();
	ui.scrollToTop();
	ui.renderNow();
	expect(tools(pages()[0])[0]).not.toBe(visited);
	expect(screen()).toContain("QUJDRA==");
	expect(read).toHaveBeenCalledOnce();
}

it("rebuildChatFromMessages_argsCompleteBeforeStart_keepsCallPreview", async () => {
	const { mode, ui, emit, getTool, screen, pages, tools } = await resumedHistoryFixture();
	getTool.mockReturnValue({
		renderCall: (_args, _theme, { argsComplete }) => new Text(argsComplete ? "call preview" : "partial call", 0, 0),
	});
	const message = assistant();
	await emit({ type: "message_start", message });
	message.content.push(pictureCall);
	await emit({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: message },
	});
	ui.renderNow();
	expect(screen()).toContain("partial call");
	await emit({ type: "message_end", message });
	ui.renderNow();
	expect(screen()).toContain("call preview");
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(pages().flatMap(tools)).toHaveLength(1);
	expect(screen()).toContain("call preview");
	expect(screen()).not.toContain("partial call");
});

it("rebuildChatFromMessages_parallelToolStillRunning_keepsCompletedResultUntilPersistence", () =>
	checkParallelToolResult("copy"));

it("rebuildChatFromMessages_laterEntryReusesToolCallObject_keepsEarlierResult", () =>
	checkParallelToolResult("shared"));

async function checkParallelToolResult(repeatedCall: "copy" | "shared") {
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
	const repeated = repeatedCall === "shared" ? first : { ...first };
	session.sessionManager.buildContextEntries.mockReturnValue(
		entries(...prompts, message, firstResult, secondResult, assistant(repeated)),
	);
	mode.rebuildChatFromMessages();
	ui.renderNow();
	expect(screen().match(/fast output/g)).toHaveLength(1);
	expect(screen()).toContain("slow output");
	expect([...pendingTools.keys()]).toEqual([first.id]);
}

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

it("setToolsExpanded_conditionalRebuild_keepsActivePreviewInputUntilEviction", async () => {
	const { mode, ui, terminal, session, getTool, pages, tools, screen } = historyFixture();
	const events: PreviewEvent[] = [];
	getTool.mockReturnValue({
		renderShell: "self",
		renderResult: (_result, _options, _theme, { lastComponent }) =>
			lastComponent ?? previewControl(false, (event) => events.push(event)),
	});
	session.extensionRunner.getEntryRenderer.mockReturnValue(renderConditionalEntry);
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant(pictureCall));
	manager.appendCustomEntry("note");
	for (const prompt of prompts) manager.appendMessage(prompt);
	mode.renderSessionEntries(manager.buildContextEntries());
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	const tool = { toolCallId: pictureCall.id, toolName: pictureCall.name, args: pictureCall.arguments };
	await mode.handleEvent({ type: "tool_execution_start", ...tool });
	await mode.handleEvent({
		type: "tool_execution_update",
		...tool,
		partialResult: { content: result(pictureCall, "partial").content, details: undefined },
	});
	ui.renderNow();
	const active = tools(pages()[0])[0];
	const drag = startPreviewDrag(ui, terminal);
	expect(events).toEqual(["input", "drag"]);
	events.length = 0;
	mode.setToolsExpanded(true);
	terminal.sendInput("k");
	terminal.sendInput(`\x1b[<32;5;${drag.row}M`);
	expect(events).toEqual(["input", "drag"]);
	ui.renderNow();
	expect(screen()).toContain("conditional");
	expect(tools(pages()[0])[0]).toBe(active);
	expect(ui.getFocusedComponent()).toBe(drag.focus);
	drag.finish();
	expect(events).toEqual(["input", "drag", "input", "drag", "release"]);

	events.length = 0;
	const interrupted = startPreviewDrag(ui, terminal);
	expect(events).toEqual(["input", "drag"]);
	events.length = 0;
	ui.scrollToBottom();
	ui.renderNow();
	expect(pages()[0].isMounted).toBe(false);
	ui.scrollToTop();
	ui.renderNow();
	expect(tools(pages()[0])[0]).toBe(active);
	expect(ui.getFocusedComponent()).not.toBe(interrupted.focus);
	interrupted.finish();
	expect(events).toEqual([]);
});

it("rebuildChatFromMessages_shortToolPromoted_rejectsNewClickUntilRepaint", () => checkToolPromotion("short"));

it("rebuildChatFromMessages_tailToolPromoted_rejectsNewClickUntilRepaint", () => checkToolPromotion("tail"));

async function checkToolPromotion(source: "short" | "tail") {
	const { mode, ui, terminal, getTool, chat, pages, tools, session, click } = historyFixture();
	const events: string[] = [];
	const preview: Component = {
		render: () => ["open preview"],
		invalidate: () => {},
		handleInput: (key) => events.push(key),
		handleMouse(event) {
			events.push(event.type);
			return event.type === "press" ? { focus: true, capture: true } : { handled: true };
		},
	};
	getTool.mockReturnValue({ renderShell: "self", renderCall: () => preview });
	const initial = source === "short" ? [prompts[0]] : prompts;
	mode.renderSessionEntries(entries(...initial));
	expect(pages().length > 0).toBe(source === "tail");
	await mode.handleEvent({
		type: "tool_execution_start",
		toolCallId: pictureCall.id,
		toolName: pictureCall.name,
		args: pictureCall.arguments,
	});
	ui.renderNow();
	const active = chat.children.at(-1);
	assert.instanceOf(active, ToolExecutionComponent);
	const drag = startPreviewDrag(ui, terminal);
	const saved = entries(...initial, prompts[1], assistant(pictureCall), prompts[2]);
	session.sessionManager.buildContextEntries.mockReturnValue(saved);
	mode.rebuildChatFromMessages();
	const destination = pages().at(-1);
	assert.isDefined(destination);
	expect(destination.isMounted).toBe(false);
	drag.finish();
	expect(events).toEqual(["press", "p", "drag", "q", "drag", "release"]);
	events.length = 0;
	click("open preview");
	expect(events).toEqual([]);
	ui.renderNow();
	expect(tools(destination)[0]).toBe(active);
	expect(ui.getScreenLines()[drag.row - 1]).not.toContain("open preview");
	expect(ui.getFocusedComponent()).toBe(drag.focus);
	click("open preview");
	expect(events).toEqual(["press", "release", "click"]);
}

it("setToolsExpanded_freshPressBeforeConditionalRepaint_skipsStalePage", async () => {
	const { mode, ui, session, getTool, pages, tools, click } = historyFixture();
	const events: string[] = [];
	const preview: Component = {
		render: () => ["open preview"],
		invalidate: () => {},
		handleMouse(event) {
			events.push(event.type);
			return event.type === "release" ? undefined : { handled: true };
		},
	};
	getTool.mockReturnValue({ renderShell: "self", renderCall: () => preview });
	session.extensionRunner.getEntryRenderer.mockReturnValue(renderConditionalEntry);
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant(pictureCall));
	manager.appendCustomEntry("note");
	for (const prompt of prompts) manager.appendMessage(prompt);
	mode.renderSessionEntries(manager.buildContextEntries());
	await mode.handleEvent({
		type: "tool_execution_start",
		toolCallId: pictureCall.id,
		toolName: pictureCall.name,
		args: pictureCall.arguments,
	});
	ui.renderNow();
	ui.scrollToTop();
	ui.renderNow();
	const stale = pages()[0];
	const active = tools(stale)[0];
	mode.setToolsExpanded(true);
	expect(pages()[0]).not.toBe(stale);
	expect(pages()[0].isMounted).toBe(false);
	click("open preview");
	expect(events).toEqual([]);
	ui.renderNow();
	expect(tools(pages()[0])[0]).toBe(active);
	click("open preview");
	expect(events).toEqual(["press", "release", "click"]);
});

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
