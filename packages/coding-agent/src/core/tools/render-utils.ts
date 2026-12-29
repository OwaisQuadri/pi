import { pathToFileURL } from "node:url";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	containsRenderedTarget,
	dispatchMouseEvent,
	type Focusable,
	getCapabilities,
	getImageDimensions,
	getRenderedHosts,
	hyperlink,
	imageFallback,
	isFocusable,
	MouseRegion,
	ScrollPage,
	Spacer,
	Text,
	TRANSPARENT_KEYBOARD_GUARD,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	VERTICAL_REGIONS,
} from "@earendil-works/pi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { resolvePath, shortenHomePath } from "../../utils/paths.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import type { ToolRenderContext } from "../extensions/types.ts";
import { sessionImageReader } from "../session-image.ts";

export function shortenPath(path: unknown): string {
	if (typeof path !== "string") return "";
	return shortenHomePath(path);
}

export function linkPath(styledText: string, rawPath: string, cwd: string): string {
	if (!getCapabilities().hyperlinks) return styledText;
	const absolutePath = resolvePath(rawPath, cwd);
	return hyperlink(styledText, pathToFileURL(absolutePath).href);
}

export function str(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value == null) return "";
	return null;
}

function parseLineNumber(value: unknown): number | undefined {
	if (typeof value === "string" && value.trim() !== "") value = Number(value);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Format finite numbers or numeric strings as a read line range, omitting malformed ranges. */
export function formatReadLineRange(offset: unknown, limit: unknown): string {
	// Strict schemas represent omitted optional arguments as null.
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : parseLineNumber(offset);
	if (start === undefined) return "";
	if (limit == null) return `:${start}`;
	const count = parseLineNumber(limit);
	if (count === undefined) return "";
	const end = start + count - 1;
	return `:${start}${end ? `-${end}` : ""}`;
}

export function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

export function normalizeDisplayText(text: string): string {
	return text.replace(/\r/g, "");
}

export const UNAVAILABLE_IMAGE = "[Image unavailable]";

const imageReader = Symbol("imageReader");
const unavailableImageError = new Error(UNAVAILABLE_IMAGE);

type RendererSlot = "call" | "result" | "custom";

type KeyboardFallback = NonNullable<TuiMouseDispatchResult["focusFallback"]>;

type ImageRead = { kind: "available"; data: string } | { kind: "unavailable" };
type ImageReader = { read: () => ImageRead; outcome?: ImageRead; row: RendererRow };

export type ToolContent = {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
	[imageReader]?: ImageReader;
};

type ImageKey = ToolContent | (() => string);
type ImageResult = { content: string | ToolContent[] };

function deferredImageKey(block: ToolContent): ImageKey | undefined {
	if (block.type !== "image") return undefined;
	const data = Object.getOwnPropertyDescriptor(block, "data");
	if (!data?.get) return undefined;
	const image = sessionImageReader(block, data);
	return image?.kind === "snapshot" ? image.read : block;
}

export class RendererRow {
	private static readonly failedImagesByResult = new WeakMap<object, WeakSet<ImageKey>>();
	private readers?: WeakMap<ImageKey, ImageReader>;
	private isReaderExposed = false;
	private fallback?: "current" | "earlier";
	private guardedComponents?: Partial<Record<RendererSlot, ImageRendererPage>>;
	isRenderingResult = false;
	isLayoutPending = false;
	private failureCount = 0;

	get isFallback(): boolean {
		return this.fallback !== undefined;
	}

	get warningCount(): number {
		if (this.fallback) return this.fallback === "earlier" ? 1 : 0;
		return this.failureCount;
	}

	renderWarnings(width: number, theme: Theme, color: "customMessageText" | "toolOutput"): readonly string[] {
		const count = this.warningCount;
		if (!count) return [];
		const warnings = UNAVAILABLE_IMAGE + `\n${UNAVAILABLE_IMAGE}`.repeat(count - 1);
		return new Text(theme.fg(color, warnings), 0, 0).render(width);
	}

	private static failedImages(identity: object): WeakSet<ImageKey> {
		let failed = RendererRow.failedImagesByResult.get(identity);
		if (!failed) {
			failed = new WeakSet();
			RendererRow.failedImagesByResult.set(identity, failed);
		}
		return failed;
	}

	static shareWarnings(live: ImageResult, recorded: ImageResult): void {
		if (live === recorded || typeof live.content === "string" || typeof recorded.content === "string") return;
		let keys: Set<ImageKey> | undefined;
		for (const block of live.content) {
			const key = deferredImageKey(block);
			if (!key) continue;
			keys ??= new Set();
			keys.add(key);
		}
		if (!keys) return;
		for (const block of recorded.content) {
			const key = deferredImageKey(block);
			if (!key || !keys.has(key)) continue;
			RendererRow.failedImagesByResult.set(recorded, RendererRow.failedImages(live));
			return;
		}
	}

	restoreWarnings(content: ToolContent[], identity: object): void {
		const failed = RendererRow.failedImagesByResult.get(identity);
		if (!failed) return;
		const warnings = new Set<ImageKey>();
		for (const block of content) {
			const key = deferredImageKey(block);
			if (key && failed.has(key)) warnings.add(key);
		}
		this.failureCount = warnings.size;
	}

	contentForRenderer<T extends ToolContent>(content: T[], identity: object): T[] {
		const previousReaders = this.readers;
		this.failureCount = 0;
		this.readers = undefined;
		this.fallback = undefined;
		let display = content;
		for (let index = 0; index < content.length; index++) {
			const block = content[index];
			const key = deferredImageKey(block);
			if (!key) continue;
			if (display === content) display = content.slice();
			this.isReaderExposed = true;
			this.readers ??= new WeakMap();
			if (previousReaders?.get(key)?.outcome?.kind === "unavailable") RendererRow.failedImages(identity).add(key);
			const reader = this.readers.get(key) ?? this.createReader(block, key, identity);
			this.readers.set(key, reader);
			const descriptors = Object.getOwnPropertyDescriptors(block);
			display[index] = Object.create(Object.getPrototypeOf(block), {
				...descriptors,
				[imageReader]: { value: reader },
				data: {
					enumerable: descriptors.data?.enumerable,
					configurable: true,
					get: () => {
						const outcome = reader.read();
						if (outcome.kind === "available") return outcome.data;
						this.fallback ??= this.readers?.has(key) ? "current" : "earlier";
						throw unavailableImageError;
					},
				},
			});
		}
		return display;
	}

	private createReader(block: ToolContent, key: ImageKey, identity: object): ImageReader {
		const failed = RendererRow.failedImages(identity);
		const wasUnavailable = failed.has(key);
		if (wasUnavailable) this.failureCount++;
		let outcome: ImageRead | undefined;
		return {
			row: this,
			get outcome(): ImageRead | undefined {
				return outcome ?? (wasUnavailable ? { kind: "unavailable" } : undefined);
			},
			read() {
				const current = this.row.readers?.get(key);
				if (current && current !== this) return current.read();
				if (outcome) return outcome;
				outcome = readImageForDisplay(block);
				if (outcome.kind === "unavailable") {
					if (current && !wasUnavailable) this.row.failureCount++;
					failed.add(key);
				} else if (wasUnavailable) {
					if (current) this.row.failureCount--;
					failed.delete(key);
				}
				return outcome;
			},
		};
	}

	guardComponent(slot: RendererSlot, component: Component | undefined): Component | undefined {
		const existing = this.guardedComponents?.[slot];
		if (this.isFallback) component = undefined;
		if (existing) {
			this.isLayoutPending = true;
			if (existing.renderer === component) {
				existing.reconcileTargets(containsCurrentTarget);
				return existing;
			}
			existing.revoke();
			delete this.guardedComponents?.[slot];
		}
		if (!component) return undefined;
		if (
			!this.isReaderExposed &&
			Object.getPrototypeOf(component) === Text.prototype &&
			!("handleMouse" in component) &&
			!("handleInput" in component) &&
			!Object.hasOwn(component, "render") &&
			!Object.hasOwn(component, "invalidate")
		) {
			return component;
		}
		this.isLayoutPending = true;
		this.guardedComponents ??= {};
		const guard = new ImageRendererPage(component, this);
		this.guardedComponents[slot] = guard;
		return guard;
	}

	pendingPress(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (!this.isLayoutPending || event.type !== "press") return undefined;
		return {
			handled: true,
			capture: true,
			target: {
				component: new Spacer(0),
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}

	revokeGuards(): void {
		if (!this.guardedComponents) return;
		this.isLayoutPending = true;
		for (const guard of Object.values(this.guardedComponents)) guard?.revoke();
		this.guardedComponents = undefined;
	}
}

function containsInputTarget(root: Component, target: Component): boolean {
	return containsRenderedTarget(root, target, undefined, "input");
}

function containsCurrentTarget(root: Component, target: Component): boolean {
	return containsStructuralTarget(root, target) || containsInputTarget(root, target);
}

function containsStructuralTarget(root: Component, target: Component): boolean {
	if (root === target) return true;
	if (root instanceof MouseRegion) return containsStructuralTarget(root.child, target);
	if (root instanceof Container || root instanceof Box || root instanceof ScrollPage) {
		return root.children.some((child) => containsStructuralTarget(child, target));
	}
	return false;
}

type ContainsTarget = (root: Component, target: Component) => boolean;
type GuardedTarget = Component &
	Focusable & {
		reconcile: (contains: ContainsTarget) => boolean;
	};

interface GuardedFocus {
	source: GuardedTarget;
	keyboard: GuardedTarget;
	fallbacks?: WeakMap<Component, KeyboardFallback>;
}

class ImageRendererPage extends ScrollPage {
	readonly renderer: Component;
	private readonly row: RendererRow;
	private readonly targets = new WeakMap<Component, GuardedTarget>();
	private readonly components = new WeakMap<GuardedTarget, Component>();
	private readonly knownTargets = new WeakSet<Component>();
	private readonly rootRenderRegion: MouseRegion;
	private delegatedHosts?: WeakMap<Component, WeakRef<Component>>;
	private pressed?: GuardedTarget;
	private focus?: GuardedFocus;

	constructor(renderer: Component, row: RendererRow) {
		super(1, () => new Container());
		this.row = row;
		this.renderer = renderer;
		this.rootRenderRegion = new MouseRegion(renderer, () => undefined);
		this.mount().addChild(this.guardTarget(renderer));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (!this.isMounted) return undefined;
		const result = dispatchMouseEvent(this.children[0], event);
		if (result && (result.focus || result.capture || event.type === "press")) this.trackMouseTarget(result);
		return result;
	}

	[VERTICAL_REGIONS](height: number) {
		return [{ component: this.renderer, y: 0, height }];
	}

	override render(width: number): readonly string[] {
		if (!this.isMounted) return [];
		const lines = this.children[0].render(width);
		this.reconcileTargets(containsInputTarget);
		return lines;
	}

	revoke(): void {
		if (this.focus) this.focus.keyboard.focused = false;
		this.mount().clear();
		this.unmount();
	}

	reconcileTargets(contains: ContainsTarget): void {
		const { pressed, focus } = this;
		if (!pressed && !focus) return;
		if (pressed && !pressed.reconcile(contains)) this.pressed = undefined;
		if (focus) {
			const { source, keyboard } = focus;
			const attached = source === pressed ? this.pressed !== undefined : source.reconcile(contains);
			if (!attached || (keyboard !== source && !keyboard.reconcile(contains))) this.focus = undefined;
		}
		this.updateChildren();
	}

	private rememberStructure(component: Component): void {
		this.knownTargets.add(component);
		if (component instanceof MouseRegion) {
			this.rememberStructure(component.child);
			return;
		}
		const hosts = getRenderedHosts(component);
		for (const { host } of hosts ?? []) {
			const hosted = host.deref();
			if (hosted) this.rememberStructure(hosted);
		}
		if (hosts?.[0]?.isWhole) return;
		if (component instanceof Container || component instanceof Box || component instanceof ScrollPage) {
			for (const child of component.children) this.rememberStructure(child);
		}
	}

	override containsTarget(target: Component): boolean {
		const fallback = this.focus?.fallbacks?.get(target);
		if (!fallback) return super.containsTarget(target);
		const host = fallback.host.deref();
		const child = fallback.target.deref();
		const childHost = fallback.childHost ? fallback.childHost.deref() : host;
		return !!(
			this.isMounted &&
			host &&
			childHost &&
			child &&
			this.targets.get(child) === target &&
			this.isAttached(host, containsInputTarget) &&
			this.isAttached(child, containsInputTarget) &&
			containsInputTarget(host, childHost) &&
			containsInputTarget(childHost, child)
		);
	}

	private isFocusAttached(target: GuardedTarget): boolean {
		if (!this.isMounted || this.focus?.keyboard !== target) return false;
		this.reconcileTargets(containsCurrentTarget);
		return this.focus?.keyboard === target;
	}

	private isAttached(target: Component, contains: ContainsTarget): boolean {
		if (contains(this.renderer, target)) {
			this.knownTargets.add(target);
			return true;
		}
		if (this.knownTargets.has(target)) return false;
		const delegate = this.delegatedHosts?.get(target)?.deref();
		return !!delegate && contains(this.renderer, delegate);
	}

	private guardTarget(component: Component, host?: Component): GuardedTarget {
		if (host && host !== component && !this.knownTargets.has(component)) {
			this.delegatedHosts ??= new WeakMap();
			this.delegatedHosts.set(component, new WeakRef(host));
		}
		const existing = this.targets.get(component);
		if (existing) return existing;
		const page = new WeakRef(this);
		const run = <T>(callback: (target: Component, owner: ImageRendererPage) => T): T | undefined => {
			const owner = page.deref();
			if (!owner?.isMounted || owner.row.isFallback) return undefined;
			const target = owner.components.get(guarded);
			if (!target) return undefined;
			try {
				return callback(target, owner);
			} catch (error) {
				if (error !== unavailableImageError) throw error;
				return undefined;
			}
		};
		const focusOwner = (target: Component, owner: ImageRendererPage) => {
			if (isFocusable(target)) return target;
			const child = owner.focus?.keyboard === guarded && owner.components.get(owner.focus.source);
			return child && isFocusable(child) ? child : undefined;
		};
		const guarded: GuardedTarget = {
			reconcile: (contains) => {
				const isPresent = run((target, owner) => owner.isAttached(target, contains));
				if (isPresent) return true;
				const owner = page.deref();
				const current = owner?.components.get(guarded);
				if (owner && current) {
					owner.row.isLayoutPending = true;
					const focus = owner.focus;
					if (focus && (focus.keyboard === guarded || focus.source === guarded)) {
						focus.keyboard.focused = false;
					}
					owner.targets.delete(current);
					owner.components.delete(guarded);
				}
				return false;
			},
			render: (width) =>
				run((target, owner) => {
					if (target !== owner.renderer) return [];
					const lines = owner.rootRenderRegion.render(width);
					owner.rememberStructure(target);
					return lines;
				}) ?? [],
			invalidate: () =>
				run((target, owner) => {
					if (target === owner.renderer) target.invalidate();
				}),
			[TRANSPARENT_KEYBOARD_GUARD]: true,
			get handleInput(): Component["handleInput"] {
				const input = run((target, owner) => {
					if (!owner.isFocusAttached(guarded)) return undefined;
					const handler = target.handleInput;
					if (!handler && owner.isMounted) owner.reconcileTargets(containsCurrentTarget);
					return handler?.bind(target);
				});
				if (!input && !page.deref()?.row.isFallback) return undefined;
				return (data) =>
					run((_target, owner) => {
						if (!owner.isFocusAttached(guarded)) return;
						try {
							input?.(data);
						} finally {
							if (owner.isMounted) owner.reconcileTargets(containsCurrentTarget);
						}
					});
			},
			handleMouse: (event) => {
				const row = page.deref()?.row;
				if (!row || row.isFallback) return undefined;
				const warnings = row.warningCount;
				const result = run((target, owner) => owner.dispatchMouse(target, event));
				if (row.isFallback) return { handled: true, render: true };
				if (row.warningCount !== warnings) return { ...result, handled: true, render: true };
				return result;
			},
			get wantsKeyRelease() {
				return run((target) => target.wantsKeyRelease);
			},
			get capturesViewportInput() {
				return run((target) => target.capturesViewportInput);
			},
			get focused() {
				return run((target, owner) => focusOwner(target, owner)?.focused) ?? false;
			},
			set focused(value) {
				run((target, owner) => {
					if (value && owner.focus?.fallbacks?.has(guarded)) owner.focus.keyboard = guarded;
					const component = focusOwner(target, owner);
					if (component) component.focused = value;
				});
			},
		};
		this.components.set(guarded, component);
		this.targets.set(component, guarded);
		return guarded;
	}

	private guardFallback(
		focus: GuardedFocus,
		fallback: KeyboardFallback | undefined,
		host?: Component,
	): KeyboardFallback | undefined {
		const target = fallback?.target.deref();
		if (!fallback || !target) return undefined;
		const guarded = this.guardTarget(target, host);
		focus.fallbacks ??= new WeakMap();
		focus.fallbacks.set(guarded, fallback);
		return {
			host: new WeakRef(this),
			target: new WeakRef(guarded),
			next: this.guardFallback(focus, fallback.next, host),
		};
	}

	private dispatchMouse(component: Component, event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (component !== this.renderer && !this.isAttached(component, containsCurrentTarget)) {
			this.reconcileTargets(containsCurrentTarget);
			return undefined;
		}
		const result = dispatchMouseEvent(component, event);
		if (!this.isMounted) return undefined;
		this.reconcileTargets(containsCurrentTarget);
		if (!result) return undefined;
		const { handled, capture, focus, render, target, focusTarget, forwardingHosts } = result;
		const host =
			event.type === "press" || capture || focus
				? (forwardingHosts?.find((candidate) => this.knownTargets.has(candidate)) ?? component)
				: undefined;
		const child = this.guardTarget(target.component, host);
		const guardedTarget = { ...target, component: child };
		if (host && !child.reconcile(containsCurrentTarget)) return { handled: true, render, target: guardedTarget };
		if (event.type === "press" || capture) this.pressed = child;
		const keyboard = focusTarget ? this.guardTarget(focusTarget, host) : child;
		const isFocused = focus && (keyboard === child || keyboard.reconcile(containsCurrentTarget));
		let focusFallback: KeyboardFallback | undefined;
		if (isFocused) {
			if (this.focus && this.focus.source !== child) this.focus.keyboard.focused = false;
			this.focus = { source: child, keyboard };
			focusFallback = this.guardFallback(this.focus, result.focusFallback, host);
		}
		this.updateChildren();
		return {
			handled,
			capture,
			focus: isFocused,
			render,
			target: guardedTarget,
			focusTarget: isFocused ? keyboard : undefined,
			focusFallback,
		};
	}

	private updateChildren(): void {
		const { children } = this.mount();
		children.length = 1;
		if (this.pressed && this.pressed !== children[0]) children.push(this.pressed);
		if (this.focus && !children.includes(this.focus.keyboard)) children.push(this.focus.keyboard);
	}
}

export function* imagesForDisplay(content: ToolContent[]): Iterable<ToolContent> {
	let seen: Set<ImageReader> | undefined;
	for (const block of content) {
		if (block.type !== "image") continue;
		const reader = block[imageReader];
		if (reader) {
			if (seen?.has(reader) && reader.outcome?.kind === "unavailable") continue;
			seen ??= new Set();
			seen.add(reader);
		}
		yield block;
	}
}

export function readImageForDisplay(image: ToolContent): ImageRead {
	const reader = image[imageReader];
	if (reader) return reader.read();
	try {
		return { kind: "available", data: image.data ?? "" };
	} catch {
		return { kind: "unavailable" };
	}
}

export function getCustomMessageText(content: string | ToolContent[]): string {
	if (typeof content === "string") return content;
	const lines: string[] = [];
	for (const block of content) {
		if (block.type === "text") lines.push(block.text ?? "");
	}
	return lines.join("\n");
}

const IMAGE_DIMENSION_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function imageIndicator(image: ToolContent): { kind: ImageRead["kind"]; text: string } {
	const mimeType = image.mimeType ?? "image/unknown";
	const read = IMAGE_DIMENSION_MIME_TYPES.includes(mimeType)
		? readImageForDisplay(image)
		: image[imageReader]?.outcome;
	if (read?.kind === "unavailable") return { kind: read.kind, text: UNAVAILABLE_IMAGE };
	const dimensions = read?.data ? (getImageDimensions(read.data, mimeType) ?? undefined) : undefined;
	return { kind: "available", text: imageFallback(mimeType, dimensions) };
}

export function getImageIndicator(image: ToolContent): string {
	return imageIndicator(image).text;
}

export function getToolOutput(content: ToolContent[], showImages: boolean) {
	const text = content
		.filter((block) => block.type === "text")
		.map((block) => sanitizeBinaryOutput(stripAnsi(block.text || "")).replace(/\r/g, ""))
		.join("\n");
	const indicators: ReturnType<typeof imageIndicator>[] = [];
	if (!showImages || !getCapabilities().images) {
		for (const block of imagesForDisplay(content)) {
			const indicator = imageIndicator(block);
			if (indicator.kind === "unavailable" && block[imageReader]?.row.isRenderingResult) continue;
			indicators.push(indicator);
		}
	}
	return { text, indicators };
}

export function getTextOutput(result: { content: ToolContent[] } | undefined, showImages: boolean): string {
	if (!result) return "";
	const { text, indicators } = getToolOutput(result.content, showImages);
	if (!indicators.length) return text;
	const images = indicators.map((indicator) => indicator.text).join("\n");
	return text ? `${text}\n${images}` : images;
}

export type ToolRenderResultLike<TDetails> = {
	content: (TextContent | ImageContent)[];
	details: TDetails;
};

const COLLAPSED_ARGS_CHARS = 100;

/**
 * Generic tool call header: the title followed by the arguments. Collapsed, they are `key=value`
 * pairs on the title line, cut to {@link COLLAPSED_ARGS_CHARS}. Expanded, each is a `key: value`
 * line below the title, with strings shown raw and continuation lines indented.
 */
export function formatToolCallWithArgs(title: string, args: unknown, theme: Theme, expanded: boolean): string {
	const header = theme.fg("toolTitle", theme.bold(title));
	if (args == null) return header;
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args)
			: ([["args", args]] as [string, unknown][]);
	if (entries.length === 0) return header;
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${key}: ${replaceTabs(text).replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
	}
	const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return `${header} ${theme.fg("muted", preview)}`;
}

/** Duration as `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`. */
export function formatToolDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;

	const totalSeconds = Math.floor(seconds);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;

	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

/** Renderer state of {@link startToolTimer} and {@link toolTimerText}, kept in `ToolRenderContext.state`. */
interface ToolTimerState {
	startedAt?: number;
	endedAt?: number;
	interval?: ReturnType<typeof setInterval>;
}

/** Start the row's clock once execution starts. Call from `renderCall`. */
export function startToolTimer(context: ToolRenderContext<ToolTimerState>): void {
	const state = context.state;
	if (context.executionStarted && state.startedAt === undefined) {
		state.startedAt = Date.now();
		state.endedAt = undefined;
	}
}

/**
 * The row's timing line, from `renderResult`: `Elapsed 4.2s` while the result is partial, redrawn
 * every second, and `Took 4.2s` once it is final. Undefined when the row has no start time and no
 * recorded duration.
 */
export function toolTimerText(context: ToolRenderContext<ToolTimerState>, isPartial: boolean): string | undefined {
	const state = context.state;
	if (state.startedAt !== undefined && isPartial && !state.interval) {
		state.interval = setInterval(() => context.invalidate(), 1000);
	}
	if (!isPartial || context.isError) {
		state.endedAt ??= Date.now();
		if (state.interval) {
			clearInterval(state.interval);
			state.interval = undefined;
		}
	}
	// A final result's recorded duration wins: it is monotonic and survives reloads. The renderer's own clock is the
	// fallback for live progress and for results stored without one.
	if (!isPartial && context.durationMs !== undefined) return `Took ${formatToolDuration(context.durationMs)}`;
	if (state.startedAt === undefined) return undefined;
	const endTime = state.endedAt ?? Date.now();
	return `${isPartial ? "Elapsed" : "Took"} ${formatToolDuration(endTime - state.startedAt)}`;
}

export function invalidArgText(theme: Theme): string {
	return theme.fg("error", "[invalid arg]");
}

export function renderToolPath(
	rawPath: string | null,
	theme: Theme,
	cwd: string,
	options?: { emptyFallback?: string },
): string {
	if (rawPath === null) return invalidArgText(theme);
	const value = rawPath || options?.emptyFallback;
	if (!value) return theme.fg("toolOutput", "...");
	return linkPath(theme.fg("accent", shortenPath(value)), value, cwd);
}
