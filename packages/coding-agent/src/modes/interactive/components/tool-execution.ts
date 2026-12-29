import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	MouseRegion,
	PRESERVES_CHILD_LAYOUT,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
	VERTICAL_REGIONS,
} from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import {
	formatToolCallWithArgs,
	getTextOutput,
	getToolOutput,
	imagesForDisplay,
	RendererRow,
	readImageForDisplay,
	type ToolContent,
	type ToolRenderResultLike,
	UNAVAILABLE_IMAGE,
} from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

const FALLBACK_PREVIEW_LINES = 10;

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export class ToolExecutionComponent extends Container {
	private contentBox: Box;
	private contentText: Text;
	private contentTextRegion: MouseRegion;
	private selfRenderContainer: Container;
	private selfRenderHeight = 0;
	private selfRegions?: { component: Component; y: number; height: number }[];
	// Self-rendered output for the content lines it was built from, so an unchanged tool returns the same array.
	private selfLines?: { source: readonly string[]; lines: readonly string[] };
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private readonly callFallback = new Text("", 0, 0);
	private readonly resultFallback = new Text("", 0, 0);
	private readonly rendererState = {};
	private readonly row = new RendererRow();
	private imageComponents: (Image | Text)[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number } | undefined> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private readonly toolDefinition?: ToolRenderers;
	private readonly renderShell: "default" | "self";
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: {
		content: ToolContent[];
		isError: boolean;
		details?: any;
		durationMs?: number;
	};
	private hideComponent = false;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		this.addChild(new Spacer(1));

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentTextRegion = this.createResultRegion(this.contentText);
		this.selfRenderContainer = new Container();

		try {
			this.renderShell = toolDefinition?.renderShell ?? "default";
		} catch {
			this.renderShell = "default";
		}
		if (this.hasRendererDefinition()) {
			this.addChild(this.renderShell === "self" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentTextRegion);
		}

		this.updateDisplay();
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private updateCallFallback(): Component {
		this.callFallback.setText(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded));
		return this.callFallback;
	}

	private updateResultFallback(content: ToolContent[]): Component | undefined {
		const output = getToolOutput(content, this.showImages);
		if (!output.text && !output.indicators.length) return undefined;

		const lines = output.text ? output.text.split("\n") : [];
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		let ordinaryLines = lines.length;
		for (const indicator of output.indicators) {
			if (indicator.kind === "available") ordinaryLines++;
			if (this.expanded || indicator.kind === "unavailable" || ordinaryLines <= FALLBACK_PREVIEW_LINES) {
				displayLines.push(indicator.text);
			}
		}
		const remaining = this.expanded ? 0 : Math.max(0, ordinaryLines - FALLBACK_PREVIEW_LINES);
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		}
		this.resultFallback.setText(text);
		return this.resultFallback;
	}

	private createResultRegion(component: Component, previous?: Component): MouseRegion {
		if (previous instanceof MouseRegion && previous.child === component) return previous;
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		this.args = args;
		this.argsPending = true;
		this.ui.requestRender();
	}

	get isExecutionStarted(): boolean {
		return this.executionStarted;
	}

	get isArgsComplete(): boolean {
		return this.argsComplete;
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: ToolContent[];
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		const content = this.row.contentForRenderer(result.content, result);
		this.result = content === result.content ? result : { ...result, content };
		this.isPartial = isPartial;
		this.updateDisplay();
	}

	get isExpanded(): boolean {
		return this.expanded;
	}

	setDisplayOptions(options: Required<ToolExecutionOptions>, expanded: boolean): void {
		this.showImages = options.showImages;
		this.imageWidthCells = options.imageWidthCells;
		this.outputPad = options.outputPad;
		this.expanded = expanded;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	releaseControls(): void {
		this.row.revokeGuards();
	}

	private get isImageFallbackPending(): boolean {
		return (
			this.row.isFallback && (this.callRendererComponent !== undefined || this.resultRendererComponent !== undefined)
		);
	}

	override invalidate(): void {
		if (!this.isImageFallbackPending) super.invalidate();
		this.updateDisplay();
	}

	get [PRESERVES_CHILD_LAYOUT](): boolean {
		return this.renderShell !== "self";
	}

	[VERTICAL_REGIONS]() {
		return this.selfRegions;
	}

	override render(width: number): readonly string[] {
		if (this.argsPending || this.isImageFallbackPending) this.updateDisplay();
		let lines = this.renderOutput(width);
		if (this.isImageFallbackPending) {
			this.updateDisplay();
			lines = this.renderOutput(width);
		}
		this.row.isLayoutPending = false;
		return lines;
	}

	private renderOutput(width: number): readonly string[] {
		if (this.hideComponent) {
			this.selfRegions = undefined;
			this.selfLines = undefined;
			return [];
		}

		if (this.renderShell === "self") {
			const contentLines = this.selfRenderContainer.render(width);
			this.selfRenderHeight = contentLines.length;
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				this.selfRegions = [];
				this.selfLines = undefined;
				return [];
			}
			if (this.imageComponents.length === 0 && this.selfLines?.source === contentLines) return this.selfLines.lines;

			const lines: string[] = [];
			this.selfRegions = [];
			if (contentLines.length > 0) {
				lines.push("");
				this.selfRegions.push({ component: this.selfRenderContainer, y: 1, height: this.selfRenderHeight });
				// Append in a loop: spreading hundreds of thousands of wrapped lines exceeds V8's argument limit.
				for (const line of contentLines) lines.push(line);
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				for (const component of [this.imageSpacers[i], this.imageComponents[i]]) {
					if (!component) continue;
					const output = component.render(width);
					this.selfRegions.push({ component, y: lines.length, height: output.length });
					lines.push(...output);
				}
			}
			// Image lines depend on the image components, not on contentLines, so they are not kept.
			this.selfLines = this.imageComponents.length === 0 ? { source: contentLines, lines } : undefined;
			return lines;
		}

		return super.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const pending = this.row.pendingPress(event);
		if (pending) return pending;
		if (this.renderShell !== "self") return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.selfRenderContainer.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(): void {
		this.argsPending = false;
		const bgFn = this.isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: this.result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		const content = this.result?.content;
		const isInline = content && this.showImages && getCapabilities().images;
		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.renderShell === "self" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
				renderContainer.setPaddingX(this.outputPad);
			}
			const [previousCall, previousResult] = renderContainer.children;
			renderContainer.clear();

			const isFallback = this.row.isFallback;
			if (!isFallback) {
				try {
					const callRenderer = this.toolDefinition?.renderCall;
					this.callRendererComponent = callRenderer?.(
						this.args,
						theme,
						this.getRenderContext(this.callRendererComponent),
					);
				} catch {
					this.callRendererComponent = undefined;
				}
			}

			if (content && !isFallback) {
				this.row.isRenderingResult = true;
				try {
					const resultRenderer = this.toolDefinition?.renderResult;
					this.resultRendererComponent = resultRenderer?.(
						{ content: content as ToolRenderResultLike<unknown>["content"], details: this.result?.details },
						{ expanded: this.expanded, isPartial: this.isPartial },
						theme,
						this.getRenderContext(this.resultRendererComponent),
					);
				} catch {
					this.resultRendererComponent = undefined;
				} finally {
					this.row.isRenderingResult = false;
				}
			}

			let call = this.row.guardComponent("call", this.callRendererComponent);
			let result = this.row.guardComponent("result", this.resultRendererComponent);
			if (this.row.isFallback) {
				this.row.revokeGuards();
				this.callRendererComponent = undefined;
				this.resultRendererComponent = undefined;
				call = undefined;
				result = undefined;
			}
			renderContainer.addChild(this.createResultRegion(call ?? this.updateCallFallback(), previousCall));
			hasContent = true;
			if (content) {
				const component = result ?? this.updateResultFallback(content);
				if (component) renderContainer.addChild(this.createResultRegion(component, previousResult));
				if (this.row.warningCount && (this.row.isFallback || (result && !isInline))) {
					const notice: Component = {
						render: (width) => this.row.renderWarnings(width, theme, "toolOutput"),
						invalidate: () => {},
					};
					renderContainer.addChild(this.createResultRegion(notice));
				}
			}
		} else {
			this.contentText.setCustomBgFn(bgFn);
			this.contentText.setPaddingX(this.outputPad);
			this.contentText.setText(this.formatToolExecution());
			hasContent = true;
		}

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (content && isInline) {
			for (const img of imagesForDisplay(content)) {
				if (!img.mimeType) continue;
				const read = readImageForDisplay(img);
				if (read.kind === "available" && !read.data) continue;
				const spacer = new Spacer(1);
				this.addChild(spacer);
				this.imageSpacers.push(spacer);
				if (read.kind === "unavailable") {
					const indicator = new Text(theme.fg("toolOutput", UNAVAILABLE_IMAGE), 0, 0);
					this.imageComponents.push(indicator);
					this.imageSources.push(undefined);
					this.addChild(indicator);
					continue;
				}
				const source = { data: read.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
				const index = this.imageComponents.length;
				const previous = previousSources[index];
				const imageComponent =
					previous?.data === source.data &&
					previous.mimeType === source.mimeType &&
					previous.widthCells === source.widthCells
						? previousImages[index]
						: new Image(
								source.data,
								source.mimeType,
								{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
								{ maxWidthCells: source.widthCells },
							);
				if (source.mimeType !== "image/png") {
					ensurePngTranscoder(() => {
						this.invalidate();
						this.ui.requestRender();
					});
				}
				this.imageComponents.push(imageComponent);
				this.imageSources.push(source);
				this.addChild(imageComponent);
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = getTextOutput(this.result, this.showImages);
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
