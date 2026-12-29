import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	Markdown,
	type MarkdownTheme,
	PRESERVES_CHILD_LAYOUT,
	Spacer,
	Text,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, MessageRenderer } from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import { SETTINGS_DEFAULTS } from "../../../core/settings-defaults.ts";
import {
	getCustomMessageText,
	getImageIndicator,
	imagesForDisplay,
	RendererRow,
	readImageForDisplay,
	UNAVAILABLE_IMAGE,
} from "../../../core/tools/render-utils.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private customComponent?: Component;
	private readonly row = new RendererRow();
	private showImages: boolean;
	private imageWidthCells: number;
	private markdownTheme: MarkdownTheme;
	private _expanded: boolean;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;

	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		imageOptions: { showImages: boolean; imageWidthCells: number } = SETTINGS_DEFAULTS.terminal,
		isExpanded = false,
		warningIdentity: object = message,
	) {
		super();
		this._expanded = isExpanded;
		let content = message.content;
		if (typeof content !== "string") {
			if (customRenderer) content = this.row.contentForRenderer(content, warningIdentity);
			else this.row.restoreWarnings(content, warningIdentity);
		}
		this.message = content === message.content ? message : { ...message, content };
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.showImages = imageOptions.showImages;
		this.imageWidthCells = imageOptions.imageWidthCells;

		this.addChild(new Spacer(1));

		// Create box with purple background (used for default rendering)
		this.box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));

		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			if (this.customRenderer) this.rebuild();
		}
	}

	setShowLinkUrls(showLinkUrls: boolean): void {
		if (this.markdownTheme.showLinkUrls === showLinkUrls) return;
		this.markdownTheme = { ...this.markdownTheme, showLinkUrls };
		if (!this.customComponent) this.rebuild();
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		if (this.row.isFallback) this.rebuild();
	}

	setImageWidthCells(width: number): void {
		if (this.imageWidthCells === width) return;
		this.imageWidthCells = width;
		if (this.row.isFallback) this.rebuild();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) {
			this.outputPad = outputPad;
			if (this.customRenderer) this.rebuild();
			else this.box.setPaddingX(outputPad);
		}
	}

	releaseControls(): void {
		this.row.revokeGuards();
	}

	override invalidate(): void {
		if (!this.customComponent || !this.row.isFallback) super.invalidate();
		this.rebuild();
	}

	readonly [PRESERVES_CHILD_LAYOUT] = true;

	override render(width: number): readonly string[] {
		if (this.customComponent && this.row.isFallback) this.rebuild();
		let lines = super.render(width);
		if (this.customComponent && this.row.isFallback) {
			this.rebuild();
			lines = super.render(width);
		}
		this.row.isLayoutPending = false;
		if (!this.row.warningCount) return lines;
		return [...lines, ...this.row.renderWarnings(width, theme, "customMessageText")];
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		return this.row.pendingPress(event) ?? super.handleMouse(event);
	}

	private rebuild(): void {
		// Remove previous content component
		if (this.customComponent) {
			this.removeChild(this.customComponent);
			this.customComponent = undefined;
		}
		this.removeChild(this.box);

		// Try custom renderer first - it handles its own styling
		const { content } = this.message;
		if (this.customRenderer && !this.row.isFallback) {
			try {
				const component = this.customRenderer(
					this.message,
					{ expanded: this._expanded, outputPad: this.outputPad, keyText, keyHint },
					theme,
				);
				this.customComponent = this.row.guardComponent("custom", component);
				if (this.customComponent) {
					this.addChild(this.customComponent);
					return;
				}
			} catch {
				// Fall through to default rendering
			}
		}

		this.row.revokeGuards();

		// Default rendering uses our box
		this.addChild(this.box);
		this.box.clear();
		this.box.setPaddingX(this.outputPad);

		// Default rendering: label + content
		const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
		this.box.addChild(new Text(label, 0, 0));
		this.box.addChild(new Spacer(1));

		const color = (text: string) => theme.fg("customMessageText", text);
		this.box.addChild(
			new Markdown(
				getCustomMessageText(content),
				0,
				0,
				this.markdownTheme,
				{ color },
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);
		if (!this.row.isFallback || typeof content === "string") return;
		const isInline = this.showImages && getCapabilities().images;
		for (const block of imagesForDisplay(content)) {
			if (!isInline || !block.mimeType) {
				this.box.addChild(new Text(color(getImageIndicator(block)), 0, 0));
				continue;
			}
			const read = readImageForDisplay(block);
			this.box.addChild(
				read.kind === "unavailable"
					? new Text(color(UNAVAILABLE_IMAGE), 0, 0)
					: new Image(
							read.data,
							block.mimeType,
							{ fallbackColor: color },
							{ maxWidthCells: this.imageWidthCells },
						),
			);
		}
	}
}
