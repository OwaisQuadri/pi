/**
 * Minimal TUI implementation with differential rendering
 */

import { performance } from "node:perf_hooks";
import { isKeyRelease, matchesKey } from "./keys.ts";
import type { Terminal } from "./terminal.ts";
import {
	parseOscColorResponse,
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
	type TerminalColors,
} from "./terminal-colors.ts";
import {
	getCapabilities,
	getImageLineExtent,
	getMaxKittyImageRows,
	isImageLine,
	setCellDimensions,
	stripImageSequences,
} from "./terminal-image.ts";
import {
	extractAnsiCode,
	extractSegments,
	getGraphemeSegmenter,
	normalizeTerminalOutput,
	sliceByColumn,
	sliceWithWidth,
	stripTerminalSequences,
	visibleWidth,
} from "./utils.ts";

/**
 * Component interface - all components must implement this
 */
export type TuiMouseEventType = "press" | "release" | "move" | "drag" | "click" | "wheel";
export type TuiMouseButton = "left" | "middle" | "right" | "none";

/** Normalized cell-based mouse event. Coordinates are zero-based. */
export interface TuiMouseEvent {
	type: TuiMouseEventType;
	button: TuiMouseButton;
	/** Coordinates local to the receiving component. */
	x: number;
	y: number;
	/** Absolute terminal coordinates. */
	screenX: number;
	screenY: number;
	/** Current component bounds. */
	width: number;
	height: number;
	shift: boolean;
	alt: boolean;
	ctrl: boolean;
	/** Logical lines. Negative values scroll up. */
	wheelDelta?: number;
	/** Consecutive click count when type is click. */
	clickCount?: number;
}

export interface TuiMouseEventResult {
	/** Stop propagation and suppress renderer-level fallback behavior. */
	handled?: boolean;
	/** Route subsequent drag/release events to this component. Implies handled. */
	capture?: boolean;
	/** Give keyboard focus to this component. Implies handled. */
	focus?: boolean;
	/**
	 * Explicitly request or suppress a render. Move and release default to false;
	 * press, click, drag, and wheel default to true.
	 */
	render?: boolean;
}

/** Internal target metadata used by containers and alternate-screen dispatch. */
export interface TuiMouseDispatchTarget {
	component: Component;
	originX: number;
	originY: number;
	width: number;
	height: number;
}

/** Result of dispatching to a concrete component. */
export interface TuiMouseDispatchResult extends TuiMouseEventResult {
	handled: true;
	target: TuiMouseDispatchTarget;
	forwardingHosts?: readonly Component[];
	/** Keyboard focus target, which may be a delegating parent container. */
	focusTarget?: Component;
	focusFallback?: KeyboardFallback;
}

interface KeyboardFallback {
	host: WeakRef<Component>;
	childHost?: WeakRef<Component>;
	target: WeakRef<Component>;
	next?: KeyboardFallback;
}

export const TRANSPARENT_KEYBOARD_GUARD = Symbol("transparentKeyboardGuard");

export function ownsKeyboardInput(component: Component): boolean {
	return keyboardInputKind(component) !== undefined;
}

function keyboardInputKind(component: Component): "getter" | "method" | undefined {
	for (let owner: object | null = component; owner; owner = Reflect.getPrototypeOf(owner)) {
		const descriptor = Reflect.getOwnPropertyDescriptor(owner, "handleInput");
		if (!descriptor) continue;
		if (component[TRANSPARENT_KEYBOARD_GUARD]) return undefined;
		if (descriptor.get) return "getter";
		return typeof descriptor.value === "function" ? "method" : undefined;
	}
	return undefined;
}

export function forwardMouseResult(
	component: Component,
	event: TuiMouseEvent,
	result: TuiMouseDispatchResult,
	childHost?: Component,
): TuiMouseDispatchResult {
	if (event.type !== "press" && !result.focus && !result.capture) return result;
	const forwarded = { ...result, forwardingHosts: [...(result.forwardingHosts ?? []), component] };
	const target = result.focusTarget ?? result.target.component;
	if (!result.focus || target === component) return forwarded;
	const kind = keyboardInputKind(component);
	if (!kind) return forwarded;
	let focusFallback: KeyboardFallback | undefined;
	if (kind === "getter") {
		focusFallback = {
			host: new WeakRef(component),
			childHost: childHost && !getRenderedHosts(component) ? new WeakRef(childHost) : undefined,
			target: new WeakRef(target),
			next: result.focusFallback,
		};
	}
	return { ...forwarded, focusTarget: component, focusFallback };
}

/**
 * Dispatch an event to a component and retain the exact target and coordinate
 * transform. Containers use this when forwarding events to nested children.
 */
export function dispatchMouseEvent(component: Component, event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
	const result = component.handleMouse?.(event);
	if (!result) return undefined;
	if ("target" in result) {
		// The component forwarded the event to a child it hosts. Like a delegating container, it routes
		// keys to that child itself, so it keeps keyboard focus. Focusing the child directly would leave
		// focus on a detached component once the host removes it, e.g. a closed settings submenu.
		const forwarded = result as TuiMouseDispatchResult;
		const childHost = forwarded.forwardingHosts?.at(-1);
		if (childHost === component) return forwarded;
		return forwardMouseResult(component, event, forwarded, childHost);
	}
	if (!result.handled && !result.capture && !result.focus) return undefined;
	return {
		...result,
		handled: true,
		...(result.focus ? { focusTarget: component } : {}),
		target: {
			component,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		},
	};
}

/** Recreate local coordinates for a previously dispatched mouse target. */
export function retargetMouseEvent(event: TuiMouseEvent, target: TuiMouseDispatchTarget): TuiMouseEvent {
	return {
		...event,
		x: event.screenX - target.originX,
		y: event.screenY - target.originY,
		width: target.width,
		height: target.height,
	};
}

export const PRESERVES_CHILD_LAYOUT = Symbol("preservesChildLayout");
export const VERTICAL_REGIONS = Symbol("verticalRegions");
export const HORIZONTAL_REGIONS = Symbol("horizontalRegions");
export const SELECTION_ROWS = Symbol("selectionRows");
export const LITERAL_TEXT = Symbol("literalText");

export interface SelectionRow {
	readonly prefixes: readonly number[];
	readonly quoteContentStart?: number;
	readonly generatedSeparatorColumns?: readonly number[];
	readonly paddingBeforeSeparator?: readonly number[];
	readonly tableSeparatorsBefore?: number;
	readonly isDecoration: boolean;
}

type VerticalRegion = { component: Component; x?: number; y: number; height: number; slot?: number };

type HorizontalRegion = VerticalRegion & { x: number; width: number };

export interface Component {
	readonly [TRANSPARENT_KEYBOARD_GUARD]?: boolean;
	readonly [PRESERVES_CHILD_LAYOUT]?: boolean;
	[VERTICAL_REGIONS]?(height: number): readonly VerticalRegion[] | undefined;
	[HORIZONTAL_REGIONS]?():
		| { width: number; children: readonly Component[]; regions: readonly HorizontalRegion[] }
		| undefined;
	[SELECTION_ROWS]?: ReadonlyMap<number, SelectionRow>;
	readonly [LITERAL_TEXT]?: boolean;

	/**
	 * Render the component to lines for the given viewport width
	 * @param width - Current viewport width
	 * @returns Lines to draw. Components may return a cached array: callers must not modify it.
	 */
	render(width: number): readonly string[];

	/** Optional handler for keyboard input when component has focus. */
	handleInput?(data: string): void;

	/** Optional normalized mouse handler. */
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;

	/**
	 * If true, component receives key release events (Kitty protocol).
	 * Default is false - release events are filtered out.
	 */
	wantsKeyRelease?: boolean;

	/**
	 * If true while focused, fullscreen viewport keys (`tui.altScreen.*` scrolling and prompt jumps) go to this
	 * component instead of scrolling the transcript, as they do for a focused overlay. Default is false.
	 */
	capturesViewportInput?: boolean;

	/**
	 * Invalidate any cached rendering state.
	 * Called when theme changes or when component needs to re-render from scratch.
	 */
	invalidate(): void;
}

export type TuiInputListenerResult = { consume?: boolean; data?: string } | undefined;
export type TuiInputListener = (data: string) => TuiInputListenerResult;
type PendingTerminalColorQuery = {
	foreground?: RgbColor;
	background?: RgbColor;
	palette: Array<RgbColor | undefined>;
	/** Targets that already replied, so duplicates do not count twice. */
	replied: Set<string>;
	/**
	 * Receives the result: the promise's resolve until the timeout, then `onLateReply`. Unset once the
	 * query completed (on the DA1 reply or once every color replied); later replies are ignored.
	 */
	deliver: ((colors: TerminalColors) => void) | undefined;
	timer: NodeJS.Timeout | undefined;
};

const TERMINAL_PALETTE_SIZE = 16;
/** OSC 10 and 11 plus OSC 4 for every palette color. */
const TERMINAL_COLOR_REPLY_COUNT = 2 + TERMINAL_PALETTE_SIZE;
/**
 * Default colors, palette colors 0-15, and a trailing primary device attributes (DA1) request.
 * Every terminal answers DA1 and terminals answer in order, so the DA1 reply marks the end of
 * the color replies, including for terminals that ignore the color queries.
 */
const TERMINAL_COLOR_QUERY = `\x1b]10;?\x07\x1b]11;?\x07${Array.from(
	{ length: TERMINAL_PALETTE_SIZE },
	(_, index) => `\x1b]4;${index};?\x07`,
).join("")}\x1b[c`;
const DEVICE_ATTRIBUTES_RESPONSE_PATTERN = /^\x1b\[\?[\d;]*c$/;

/**
 * Interface for components that can receive focus and display a hardware cursor.
 * When focused, the component should emit CURSOR_MARKER at the cursor position
 * in its render output. TUI will find this marker and position the hardware
 * cursor there for proper IME candidate window positioning.
 */
export interface Focusable {
	/** Set by TUI when focus changes. Component should emit CURSOR_MARKER when true. */
	focused: boolean;
}

/** Type guard to check if a component implements Focusable */
export function isFocusable(component: Component | null): component is Component & Focusable {
	return component !== null && "focused" in component;
}

/**
 * Cursor position marker - APC (Application Program Command) sequence.
 * This is a zero-width escape sequence that terminals ignore.
 * Components emit this at the cursor position when focused.
 * TUI finds and strips this marker, then positions the hardware cursor there.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

/** Fake cursor markers - zero-width APC sequences around the text drawn as the cursor. See resolveFakeCursors(). */
export const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
export const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
// CURSOR_MARKER + FAKE_CURSOR_START + text + FAKE_CURSOR_END. Truncating the line right after the cursor cell drops the end.
const FOCUSED_FAKE_CURSOR = /(\x1b_pi:c\x07)\x1b_pi:fc\x07(.*?)(?:\x1b_pi:\/fc\x07|$)/s;

/** Wrap text in fake cursor markers. */
export function renderFakeCursor(text: string): string {
	return `${FAKE_CURSOR_START}${text}${FAKE_CURSOR_END}`;
}

export { visibleWidth };

/**
 * Anchor position for overlays
 */
export type OverlayAnchor =
	| "center"
	| "top-left"
	| "top-right"
	| "bottom-left"
	| "bottom-right"
	| "top-center"
	| "bottom-center"
	| "left-center"
	| "right-center";

/**
 * Margin configuration for overlays
 */
export interface OverlayMargin {
	top?: number;
	right?: number;
	bottom?: number;
	left?: number;
}

/** Value that can be absolute (number) or percentage (string like "50%") */
export type SizeValue = number | `${number}%`;

/** Parse a SizeValue into absolute value given a reference size */
function parseSizeValue(value: SizeValue | undefined, referenceSize: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return value;
	// Parse percentage string like "50%"
	const match = value.match(/^(\d+(?:\.\d+)?)%$/);
	if (match) {
		return Math.floor((referenceSize * parseFloat(match[1])) / 100);
	}
	return undefined;
}

/**
 * Options for overlay positioning and sizing.
 * Values can be absolute numbers or percentage strings (e.g., "50%").
 */
export interface OverlayOptions {
	// === Sizing ===
	/** Width in columns, or percentage of terminal width (e.g., "50%") */
	width?: SizeValue;
	/** Minimum width in columns */
	minWidth?: number;
	/** Maximum height in rows, or percentage of terminal height (e.g., "50%") */
	maxHeight?: SizeValue;

	// === Positioning - anchor-based ===
	/** Anchor point for positioning (default: 'center') */
	anchor?: OverlayAnchor;
	/** Horizontal offset from anchor position (positive = right) */
	offsetX?: number;
	/** Vertical offset from anchor position (positive = down) */
	offsetY?: number;

	// === Positioning - percentage or absolute ===
	/** Row position: absolute number, or percentage (e.g., "25%" = 25% from top) */
	row?: SizeValue;
	/** Column position: absolute number, or percentage (e.g., "50%" = centered horizontally) */
	col?: SizeValue;

	// === Margin from terminal edges ===
	/** Margin from terminal edges. Number applies to all sides. */
	margin?: OverlayMargin | number;

	// === Visibility ===
	/**
	 * Control overlay visibility based on terminal dimensions.
	 * If provided, overlay is only rendered when this returns true.
	 * Called each render cycle with current terminal dimensions.
	 */
	visible?: (termWidth: number, termHeight: number) => boolean;
	/** If true, don't capture keyboard focus when shown */
	nonCapturing?: boolean;
}

/** Options for {@link OverlayHandle.unfocus}. */
export interface OverlayUnfocusOptions {
	/** Explicit target to focus after releasing this overlay. */
	target: Component | null;
}

/** Last rendered terminal-relative overlay rectangle. */
export interface OverlayBounds {
	row: number;
	col: number;
	width: number;
	height: number;
}

/**
 * Handle returned by showOverlay for controlling the overlay
 */
export interface OverlayHandle {
	/** Permanently remove the overlay (cannot be shown again) */
	hide(): void;
	/** Temporarily hide or show the overlay */
	setHidden(hidden: boolean): void;
	/** Check if overlay is temporarily hidden */
	isHidden(): boolean;
	/** Focus this overlay and bring it to the visual front */
	focus(): void;
	/** Release focus to the next visible capturing overlay or previous target, or to an explicit target when provided */
	unfocus(options?: OverlayUnfocusOptions): void;
	/** Check if this overlay currently has focus */
	isFocused(): boolean;
	/** Get the most recent rendered bounds for a visible overlay. */
	getBounds(): OverlayBounds | undefined;
}

type KeyboardFocus = {
	readonly component: Component | null;
	readonly fallback?: KeyboardFallback;
	readonly fallbackFrom?: KeyboardFallback;
};

type ResolvedKeyboardInput = {
	focus: KeyboardFocus;
	input: Component["handleInput"];
};

type OverlayStackEntry = {
	component: Component;
	options?: OverlayOptions;
	preFocus: KeyboardFocus;
	hidden: boolean;
	focusOrder: number;
	bounds?: OverlayBounds;
};

type RenderedOverlayLayout = {
	entry: OverlayStackEntry;
	row: number;
	col: number;
	width: number;
	height: number;
};

type OverlayBlockedFocusResume = { status: "restore-overlay" } | { status: "focus-target"; target: Component | null };
type EligibleOverlayFocusRestoreState = { status: "eligible"; overlay: OverlayStackEntry };
type BlockedOverlayFocusRestoreState = {
	status: "blocked";
	overlay: OverlayStackEntry;
	blockedBy: Component;
	resume: OverlayBlockedFocusResume;
};
type ActiveOverlayFocusRestoreState = EligibleOverlayFocusRestoreState | BlockedOverlayFocusRestoreState;
type OverlayFocusRestoreState = { status: "inactive" } | ActiveOverlayFocusRestoreState;
type OverlayFocusRestorePolicy = "clear" | "preserve";

/** Container's method that renders its children without joining their lines, see Container[RENDER_CHILD_LINES]. */
const RENDER_CHILD_LINES = Symbol("renderChildLines");

/** Container's method that returns the child lines of its last render, see getRenderedChildLines. */
const RENDERED_CHILD_LINES = Symbol("renderedChildLines");

/**
 * One child's output in a container's {@link ChildLines}: the lines a component rendered, or the child lines of a
 * nested plain container, which are not joined on their own.
 */
type ChildEntry =
	| ({ kind: "lines" } & SelectionLines)
	| HorizontalLines
	| { kind: "nested"; childLines: ChildLines; readonly lines?: readonly string[] };

interface SelectionLines {
	lines: readonly string[];
	selectionX?: number;
}

interface SelectionSource extends SelectionLines {
	rows: Component[typeof SELECTION_ROWS];
}

interface HorizontalLines extends SelectionLines {
	kind: "columns";
	children: readonly Component[];
	columns: readonly HorizontalRegion[];
}

function columnEntry({ lines }: HorizontalLines, { component, x, y, width, height }: HorizontalRegion): ChildEntry {
	const part = lines.slice(y, y + height).map((line) => sliceByColumn(line, x, width, true));
	return renderedEntry(component, width, part);
}

type ParentPath = readonly { component: WeakRef<Component>; occurrence: number }[];

function childOccurrence(children: readonly Component[], index: number): number {
	let occurrence = 0;
	for (let sibling = 0; sibling < index; sibling++) {
		if (children[sibling] === children[index]) occurrence++;
	}
	return occurrence;
}

/**
 * Child output of a container, kept across frames. The lines are joined only when asked for (joinLines()): a plain
 * container nested in another is read through its parent, so only the outermost one joins, once, instead of every
 * level copying all lines.
 */
export class ChildLines {
	readonly kind = "rows";
	readonly width: number;
	readonly children: readonly Component[];
	/** Each child's output. An unchanged child's entry takes the array it returned last, see renderChildLines. */
	readonly entries: ChildEntry[];
	/** Number of lines. */
	readonly height: number;
	private joined: readonly string[] | undefined;

	constructor(width: number, children: readonly Component[], entries: ChildEntry[]) {
		this.width = width;
		this.children = children;
		this.entries = entries;
		let height = 0;
		for (const entry of entries) height += entryHeight(entry);
		this.height = height;
	}

	/** The children's lines as one array. The first call copies every line, through nested containers; later calls return the same array. */
	joinLines(): readonly string[] {
		if (!this.joined) {
			const lines: string[] = new Array(this.height);
			appendEntries(this.entries, lines, 0);
			this.joined = lines;
		}
		return this.joined;
	}

	regions(y: number, x = 0): VerticalRegion[] {
		return this.children.map((component, index) => {
			const height = entryHeight(this.entries[index]);
			const region = { component, x, y, height };
			y += height;
			return region;
		});
	}

	/** The place `row` shows, kept in a form that finds it again in these children's lines at another width. */
	anchorAt(row: number, cell?: ChildLinesCell): ChildLinesAnchor | undefined {
		const path: number[] = [];
		let current: ChildLines | HorizontalLines = this;
		const parent: ParentPath[number][] = [];
		let offset = row;
		let column: HorizontalRegion | undefined;
		let columnStart = 0;
		let columnDepth = 0;
		let marginCol: number | undefined;
		while (true) {
			let index = 0;
			let entry: ChildEntry;
			if (current.kind === "rows") {
				while (index < current.entries.length && offset >= entryHeight(current.entries[index])) {
					offset -= entryHeight(current.entries[index]);
					index++;
				}
				entry = current.entries[index];
			} else {
				if (column?.slot === undefined) return undefined;
				index = column.slot;
				entry = columnEntry(current, column);
			}
			if (!entry) return undefined;
			path.push(index);
			const component = current.children[index];
			const occurrence = childOccurrence(current.children, index);
			if (entry.kind === "nested") {
				parent.push({ component: new WeakRef(component), occurrence });
				current = entry.childLines;
				continue;
			}
			if (cell && entry.kind === "columns") {
				const col = cell.col - columnStart - (cell.boundary ? 1 : 0);
				column = cell.sourceStart
					? undefined
					: entry.columns.findLast(
							({ x, y, width, height }) => width > 0 && col >= x && offset >= y && offset < y + height,
						);
				if (!column) {
					const line = entry.lines[offset];
					const following = entry.columns.filter(
						({ x, y, width, height }) => width > 0 && x + width > col && offset >= y && offset < y + height,
					);
					column = following.find(
						({ x, width }) => stripTerminalSequences(sliceByColumn(line, x, width, true)).trim() !== "",
					);
					if (!cell.sourceStart) {
						if (!cell.boundary) column ??= following[0];
						if (column) {
							marginCol ??= cell.col;
							cell.boundary = false;
						}
					}
					if (column) cell.col = columnStart + Math.max(col, column.x);
				}
				if (column) {
					const line = sliceByColumn(entry.lines[offset], column.x, column.width, true);
					const end = column.x + (visibleWidth(stripTerminalSequences(line).trimEnd()) || column.width);
					if (col >= end) {
						const right = entry.columns.find(
							({ x, y, width, height }) => width > 0 && x > col && offset >= y && offset < y + height,
						);
						cell.col = columnStart + end;
						cell.boundary = true;
						if (right) cell.columnGapEnd = columnStart + right.x;
					}
					parent.push({ component: new WeakRef(component), occurrence });
					current = entry;
					offset -= column.y;
					columnStart += column.x;
					columnDepth = path.length + 1;
					continue;
				}
			}
			if (cell) {
				const origin = columnStart + (entry.selectionX ?? 0);
				const metadata = component[SELECTION_ROWS]?.get(offset);
				if (cell.sourceStart || marginCol !== undefined) {
					const line = stripTerminalSequences(entry.lines[offset]);
					const start = selectionSourceStart(line, cell.col - columnStart, metadata, entry.selectionX);
					if (start !== undefined) cell.col = columnStart + start;
				}
				normalizeCellPadding(cell, origin, metadata);
				const target = selectionPosition(component, entry, {
					kind: "column",
					row: offset,
					cell: { col: cell.col - columnStart, boundary: cell.boundary },
				});
				if (!target) return undefined;
				const { place } = target;
				place.resolved.origin = origin;
				if (column) {
					place.resolved.column = {
						x: columnStart,
						width: column.width,
						descendants: path.length - columnDepth,
					};
				}
				if (place.kind === "cell" && place.cellOffset < 0 && place.resolved.col !== undefined) {
					cell.col = columnStart + place.resolved.col;
					cell.boundary = true;
				}
				if (marginCol !== undefined) {
					cell.leadingGap = cell.col - marginCol;
					cell.boundary = true;
				}
				return { path, component, parent, occurrence, ...target };
			}
			let textBefore = 0;
			for (let line = 0; line < offset; line++) textBefore += countText(entry.lines[line]);
			let place: ChildLinesAnchor["place"] = { kind: "text" };
			if (countText(entry.lines[offset]) === 0) {
				let blankRowsAbove = 0;
				while (blankRowsAbove < offset && countText(entry.lines[offset - blankRowsAbove - 1]) === 0) {
					blankRowsAbove++;
				}
				place = { kind: "blank", blankRowsAbove };
			}
			return { path, component, parent, occurrence, textBefore, place };
		}
	}

	/** The row that shows `anchor` in these lines. Undefined when another component is at the anchor's path. */
	rowOf(anchor: ChildLinesAnchor): number | undefined {
		const found = followPath(this, anchor.path, anchor.component);
		if (!found) return undefined;
		return found.lines.length ? this.resolvePlace(anchor, found)?.row : found.row;
	}

	positionOfPlace(
		anchor: Omit<ChildLinesAnchor, "component">,
		component?: Component,
	): { row: number; col?: number; component: Component; path?: readonly number[]; parent?: ParentPath } | undefined {
		const found = followPath(this, anchor.path, component, anchor);
		if (!found?.lines.length) return undefined;
		const position = this.resolvePlace(anchor, found, component === undefined);
		if (!position || !found.path) return position;
		return { ...position, path: found.path, parent: found.parent };
	}

	private resolvePlace(anchor: Omit<ChildLinesAnchor, "component">, found: ChildLinesLeaf, isRebuilt = false) {
		const { lines, component } = found;
		const { place, textBefore } = anchor;
		if (place.kind === "cell" || place.kind === "empty" || place.kind === "prefix") {
			if (place.resolved.lines.deref() !== lines) {
				const target = selectionPosition(component, found, { kind: "place", textBefore, place });
				if (!target || target.place.prefixHash !== place.prefixHash) return undefined;
				if (isRebuilt && !hasSameSpacing(place, target.place, component[LITERAL_TEXT])) return undefined;
				place.resolved = target.place.resolved;
			}
			place.resolved.origin = found.col + (found.selectionX ?? 0);
			place.resolved.column = found.column;
			const { row, col } = place.resolved;
			return { row: found.row + row, col: col === undefined ? undefined : found.col + col, component };
		}
		let index = 0;
		let count = 0;
		if (place.kind === "text") {
			// The row holding the first character after the text above.
			while (index < lines.length) {
				const next = count + countText(lines[index]);
				if (next > textBefore) break;
				count = next;
				index++;
			}
		} else {
			// The first row after the text above, then as many blank rows on as were above the anchor.
			while (index < lines.length && count < textBefore) count += countText(lines[index++]);
			for (let blank = 0; blank < place.blankRowsAbove && index + 1 < lines.length; blank++) {
				if (countText(lines[index + 1]) > 0) break;
				index++;
			}
		}
		// Text cut off at this width (code blocks, tool output) can leave less text than was above the anchor.
		return { row: found.row + Math.min(index, lines.length - 1), component };
	}
}

/**
 * A place in a container's output that survives rewrapping. The leaf child is found by its index path, so repeated
 * instances of one component stay apart. Inside it the place is the visible text above it, which rewrapping does
 * not change.
 */
export interface ChildLinesAnchor {
	readonly path: readonly number[];
	readonly occurrence?: number;
	readonly parent?: ParentPath;
	readonly component: Component;
	/** Visible characters of the leaf child above the place, see countText. */
	readonly textBefore: number;
	/**
	 * A row with text is found as the row holding the next character. A row without text, such as a blank line between
	 * paragraphs, is found as the first row after the text above it, plus the blank rows that were above it.
	 */
	readonly place:
		| { readonly kind: "text" }
		| { readonly kind: "blank"; readonly blankRowsAbove: number }
		| SelectionPlace;
}

export interface ChildLinesCell {
	col: number;
	boundary?: boolean;
	columnGapEnd?: number;
	/** Cells between a press in the margin before a stack row and `col`, the row's first source character. */
	leadingGap?: number;
	sourceStart?: boolean;
}

interface TableCell {
	readonly row: number;
	readonly column: number;
}

interface SelectionColumn {
	x: number;
	width: number;
	descendants: number;
}

type SelectionPlace = {
	readonly tableCell?: TableCell;
	readonly prefixHash: number;
	readonly source: SelectionSource;
	resolved: {
		lines: WeakRef<readonly string[]>;
		row: number;
		col?: number;
		isMissing?: boolean;
		origin?: number;
		column?: SelectionColumn;
	};
} & (
	| {
			readonly kind: "cell";
			readonly cellOffset: number;
			readonly runOffset: number;
			readonly spanningRun?: { firstRowLength: number; length: number };
	  }
	| { readonly kind: "prefix"; readonly index: number; readonly cellOffset: number; readonly blankRowsAbove: number }
	| { readonly kind: "empty"; readonly blankRowsAbove: number }
);

export function tableCellColumns(row: SelectionRow, index: number, origin: number) {
	const separators = row.generatedSeparatorColumns;
	if (!separators || index < 0 || index > separators.length) return undefined;
	return {
		start: origin + (index > 0 ? separators[index - 1] + 2 : 0),
		end: origin + (separators[index] ?? Number.POSITIVE_INFINITY) - (row.paddingBeforeSeparator?.[index] ?? 0),
	};
}

function normalizeCellPadding(cell: ChildLinesCell, origin: number, metadata: SelectionRow | undefined): void {
	if (cell.boundary || !metadata?.generatedSeparatorColumns) return;
	const index = metadata.generatedSeparatorColumns.findIndex((separator) => origin + separator > cell.col);
	const current = tableCellColumns(metadata, index, origin);
	if (!current || cell.col < current.end) return;
	cell.col = current.end;
	cell.boundary = true;
	if (index + 1 < metadata.generatedSeparatorColumns.length) {
		const next = tableCellColumns(metadata, index + 1, origin);
		if (next && next.start < next.end) cell.columnGapEnd = next.start;
	}
}

export function selectionSourceStart(line: string, from: number, row?: SelectionRow, origin = 0): number | undefined {
	const bars = selectionBarIndices(line, row, origin);
	let col = 0;
	let index = 0;
	for (const { segment } of getGraphemeSegmenter().segment(line)) {
		const count = segment.replace(/\s/g, "").length;
		if (col >= from && count && !bars.includes(index)) return col;
		index += count;
		col += visibleWidth(segment);
	}
	return undefined;
}

const noSelectionBars: readonly number[] = [];

function selectionBarIndices(line: string, metadata: SelectionRow | undefined, selectionX = 0): readonly number[] {
	if (!metadata?.generatedSeparatorColumns?.length) return metadata?.prefixes ?? noSelectionBars;
	const indices = [...metadata.prefixes];
	let separator = 0;
	let col = -selectionX;
	let textBefore = 0;
	for (const { segment } of getGraphemeSegmenter().segment(line)) {
		if (col === metadata.generatedSeparatorColumns[separator]) {
			indices.push(textBefore);
			if (++separator === metadata.generatedSeparatorColumns.length) break;
		}
		col += visibleWidth(segment);
		textBefore += segment.replace(/\s/g, "").length;
	}
	return indices;
}

interface SelectionSpan {
	tableCell?: TableCell;
	row: number;
	line: string;
	text: string;
	barIndices: readonly number[];
	firstBar: number;
	start: number;
	end: number;
}

function* selectionSpansInSourceOrder(
	{ lines, selectionX }: SelectionLines,
	rows: Component[typeof SELECTION_ROWS],
): Generator<SelectionSpan> {
	let cells: (SelectionSpan[] | undefined)[] | undefined;
	let tableRow = 0;
	for (let row = 0; row < lines.length; row++) {
		const line = stripTerminalSequences(lines[row]);
		const text = line.replace(/\s/g, "");
		const metadata = rows?.get(row);
		const barIndices = selectionBarIndices(line, metadata, selectionX);
		const continues =
			row + 1 < lines.length && metadata?.generatedSeparatorColumns && rows?.get(row + 1)?.generatedSeparatorColumns;
		if (!metadata?.generatedSeparatorColumns) {
			yield { row, line, text, barIndices, firstBar: 0, start: 0, end: text.length };
			continue;
		}

		cells ??= [];
		let cell = metadata.tableSeparatorsBefore ?? 0;
		let firstBar = 0;
		let start = 0;
		for (let bar = metadata.prefixes.length; bar <= barIndices.length; bar++) {
			const end = barIndices[bar] ?? text.length;
			if (end > start) {
				const fragments = cells[cell] ?? [];
				fragments.push({ row, line, text, barIndices, firstBar, start, end });
				cells[cell] = fragments;
			}
			cell++;
			start = end;
			firstBar = bar;
		}
		if (!continues) {
			for (const [column, fragments] of cells.entries()) {
				if (!fragments) continue;
				const tableCell = { row: tableRow, column };
				for (const fragment of fragments) {
					fragment.tableCell = tableCell;
					yield fragment;
				}
			}
			tableRow++;
			cells = undefined;
		}
	}
}

function selectionPosition(
	component: Component,
	output: SelectionLines,
	target:
		| { kind: "column"; row: number; cell: ChildLinesCell }
		| { kind: "place"; textBefore: number; place: SelectionPlace },
): { textBefore: number; place: SelectionPlace } | undefined {
	let textBefore = 0;
	let prefixHash = 0x811c9dc5;
	let previous = 0;
	let runOffset = 0;
	let firstRowLength = 0;
	let targetOffset = target.kind === "place" && target.place.kind === "cell" ? target.place.runOffset : 0;
	let blankRowsAbove = 0;
	const { lines, selectionX } = output;
	const rows = component[SELECTION_ROWS];
	const source: SelectionSource = { lines, selectionX, rows };
	const isLiteral = component[LITERAL_TEXT];
	const savedCell = target.kind === "place" ? target.place.tableCell : undefined;
	const inTable = target.kind === "column" ? !!rows?.get(target.row)?.generatedSeparatorColumns : !!savedCell;
	let previousCell: TableCell | undefined;
	let hit: ReturnType<typeof textCell> | undefined;
	const isDivider = target.kind === "place" && target.place.kind === "prefix";
	const limit =
		target.kind === "place" ? target.textBefore + Number(target.place.kind === "cell") : Number.POSITIVE_INFINITY;
	let last: SelectionSpan | undefined;
	let lastIndex = 0;
	spans: for (const span of selectionSpansInSourceOrder(output, rows)) {
		const { row, line, text, barIndices, firstBar, start, end, tableCell } = span;
		if (inTable) {
			if (!tableCell) continue;
			if (savedCell && (savedCell.row !== tableCell.row || savedCell.column !== tableCell.column)) continue;
			if (previousCell !== tableCell) {
				previousCell = tableCell;
				textBefore = 0;
				previous = 0;
				blankRowsAbove = 0;
				prefixHash = 0x811c9dc5;
			}
		}
		const cell = target.kind === "column" && row === target.row ? target.cell : undefined;
		const metadata = rows?.get(row);
		if (cell && !hit) {
			hit = textCell(line, { kind: "column", col: cell.boundary ? cell.col - 1 : cell.col });
			if (!cell.boundary && cell.col === hit.col + 1 && barIndices.includes(hit.textBefore)) {
				const next = textCell(line, { kind: "text", textBefore: hit.textBefore + hit.length });
				if (next.col > hit.col && !barIndices.includes(next.textBefore)) hit = next;
			}
		}
		const selected = cell && hit;
		const isDecoration = !isLiteral || metadata?.isDecoration;
		if (isLiteral) previous = 0;
		let bars = firstBar;
		for (let index = start; index < end; index++) {
			if (barIndices[bars] === index) {
				const prefixIndex =
					metadata?.generatedSeparatorColumns && bars >= metadata.prefixes.length
						? bars + (metadata.tableSeparatorsBefore ?? 0)
						: index;
				bars++;
				const saved =
					target.kind === "place" &&
					target.place.kind === "prefix" &&
					target.textBefore === textBefore &&
					target.place.blankRowsAbove === blankRowsAbove
						? target.place
						: undefined;
				if (saved ? saved.index !== prefixIndex : selected?.textBefore !== index) {
					if (isDivider) {
						last = span;
						lastIndex = index;
					}
					continue;
				}
				const position = selected ?? textCell(line, { kind: "text", textBefore: index });
				const cellOffset = cell ? cell.col - position.col : (saved?.cellOffset ?? 0);
				const resolved = { lines: new WeakRef(lines), row, col: Math.max(0, position.col + cellOffset) };
				return {
					textBefore,
					place: {
						kind: "prefix",
						index: prefixIndex,
						cellOffset,
						blankRowsAbove,
						tableCell,
						prefixHash,
						source,
						resolved,
					},
				};
			}
			blankRowsAbove = 0;
			const code = text.charCodeAt(index);
			if (isDecoration && code === previous && code >= 0x2500 && code <= 0x259f) {
				runOffset++;
			} else {
				if (textBefore === limit) break spans;
				previous = code;
				runOffset = 0;
				firstRowLength = text.length - index;
				prefixHash = Math.imul(prefixHash ^ code, 0x01000193);
				textBefore++;
			}
			let cellOffset: number;
			if (target.kind === "column") {
				if (selected?.textBefore !== index) continue;
				cellOffset = target.cell.col - selected.col;
			} else {
				last = span;
				lastIndex = index;
				if (textBefore - 1 !== target.textBefore || target.place.kind !== "cell") continue;
				const saved = target.place.spanningRun;
				if (runOffset === 0 && saved && firstRowLength !== saved.firstRowLength) {
					targetOffset += remainingRun(output, rows, row, text, index) - saved.length;
				}
				if (runOffset !== targetOffset) continue;
				cellOffset = target.place.cellOffset;
			}
			const position = selected ?? textCell(line, { kind: "text", textBefore: index });
			if (position.textBefore !== index) return undefined;
			for (let i = 1; i < position.length; i++) {
				prefixHash = Math.imul(prefixHash ^ text.charCodeAt(index + i), 0x01000193);
			}
			const spanningRun =
				target.kind === "column" && runOffset > index - bars
					? { firstRowLength, length: runOffset + remainingRun(output, rows, row, text, index) }
					: undefined;
			const offset = index === 0 ? cellOffset : Math.max(0, cellOffset);
			const resolved = { lines: new WeakRef(lines), row, col: Math.max(0, position.col + offset) };
			return {
				textBefore: textBefore - 1,
				place: { kind: "cell", cellOffset, runOffset, spanningRun, tableCell, prefixHash, source, resolved },
			};
		}
		if (end === text.length && text.length === barIndices.length) {
			const isBlankTarget =
				target.kind === "place" &&
				target.place.kind === "empty" &&
				target.textBefore === textBefore &&
				target.place.blankRowsAbove === blankRowsAbove;
			if (cell || isBlankTarget) {
				const resolved = { lines: new WeakRef(lines), row };
				return { textBefore, place: { kind: "empty", blankRowsAbove, tableCell, prefixHash, source, resolved } };
			}
		}
		if (bars - firstBar === end - start) {
			blankRowsAbove++;
			previous = 0;
		}
	}
	if (target.kind !== "place" || !last || textBefore !== limit) return undefined;
	const { place } = target;
	if (place.kind === "empty" || (place.kind === "cell" && place.spanningRun)) return undefined;
	const { row, line, text, end } = last;
	if (isDivider && !savedCell && !rows?.get(row)?.prefixes.length) return undefined;
	const isFollowed = isDivider && lastIndex + 1 < end;
	const nearest = textCell(line, { kind: "text", textBefore: isFollowed ? lastIndex + 1 : lastIndex });
	let { col } = nearest;
	if (place.kind === "cell") col += Math.max(0, place.cellOffset);
	else if (!isFollowed) {
		col += visibleWidth(text.slice(nearest.textBefore, nearest.textBefore + nearest.length));
	}
	const resolved = { lines: new WeakRef(lines), row, col, isMissing: isDivider };
	return { textBefore: target.textBefore, place: { ...place, prefixHash, source, resolved } };
}

function hasSameSpacing(saved: SelectionPlace, rebuilt: SelectionPlace, isLiteral = false): boolean {
	const before = spacedText(saved, isLiteral);
	const after = spacedText(rebuilt, isLiteral);
	let from = 0;
	let to = 0;
	while (from < before.length && to < after.length) {
		if (before[from] === after[to]) {
			from++;
			to++;
			continue;
		}
		const isRowBreak = before[from] === "\n" || after[to] === "\n";
		while (/\s/.test(before[from])) from++;
		while (/\s/.test(after[to])) to++;
		if (!isRowBreak) return before[from] !== after[to];
	}
	return true;
}

function spacedText({ source, tableCell }: SelectionPlace, isLiteral: boolean): string {
	let content = "";
	for (const span of selectionSpansInSourceOrder(source, source.rows)) {
		if (tableCell && (span.tableCell?.row !== tableCell.row || span.tableCell.column !== tableCell.column)) continue;
		const isDecoration = !isLiteral || source.rows?.get(span.row)?.isDecoration;
		let gap = "\n";
		let textBefore = 0;
		for (let index = 0; index < span.line.length && textBefore < span.end; index++) {
			const char = span.line[index];
			if (/\s/.test(char)) {
				if (gap !== "\n") gap = isLiteral ? gap + char : " ";
				continue;
			}
			const position = textBefore++;
			if (position < span.start) continue;
			if (span.barIndices.includes(position) || (isDecoration && char >= "\u2500" && char <= "\u259f")) {
				gap = "\n";
				continue;
			}
			content += gap + char;
			gap = "";
		}
	}
	return content;
}

function remainingRun(
	{ lines, selectionX }: SelectionLines,
	rows: Component[typeof SELECTION_ROWS],
	row: number,
	text: string,
	index: number,
): number {
	const code = text.charCodeAt(index);
	let length = 0;
	while (index < text.length) {
		while (index < text.length && text.charCodeAt(index) === code) {
			index++;
			length++;
		}
		if (index < text.length || ++row >= lines.length) break;
		const line = stripTerminalSequences(lines[row]);
		text = line.replace(/\s/g, "");
		index = 0;
		const barIndices = selectionBarIndices(line, rows?.get(row), selectionX);
		while (barIndices[index] === index) index++;
	}
	return length;
}

function textCell(line: string, target: { kind: "column"; col: number } | { kind: "text"; textBefore: number }) {
	let col = 0;
	let textBefore = 0;
	const cell = { col, textBefore, length: 0 };
	for (const { segment } of getGraphemeSegmenter().segment(line)) {
		const count = segment.replace(/\s/g, "").length;
		if (count) {
			if (target.kind === "column" && col > target.col && textBefore > 0) break;
			cell.col = col;
			cell.textBefore = textBefore;
			cell.length = count;
			textBefore += count;
			if (target.kind === "text" && textBefore > target.textBefore) break;
		}
		col += visibleWidth(segment);
	}
	return cell;
}

interface ChildLinesLeaf extends SelectionLines {
	column?: SelectionColumn;
	parent?: ParentPath;
	path?: readonly number[];
	row: number;
	col: number;
	component: Component;
}

/** The first row and lines of the leaf child at `path`, when it is `component`. */
function followPath(
	childLines: ChildLines,
	path: readonly number[],
	component: Component | undefined,
	anchor?: Omit<ChildLinesAnchor, "component">,
): ChildLinesLeaf | undefined {
	let current: ChildLines | HorizontalLines = childLines;
	const rebound: ParentPath[number][] | undefined = component ? undefined : [];
	let moved: number[] | undefined;
	let row = 0;
	let col = 0;
	let column: SelectionColumn | undefined;
	for (let depth = 0; depth < path.length; depth++) {
		const isLeaf = depth === path.length - 1;
		let index = path[depth];
		if (component && anchor && depth > 0) {
			const parent = anchor.parent?.[depth];
			const expected = isLeaf ? component : parent?.component.deref();
			const occurrence = isLeaf ? anchor.occurrence : parent?.occurrence;
			if (!expected || occurrence === undefined) return undefined;
			index = current.children.indexOf(expected);
			for (let skip = 0; skip < occurrence && index >= 0; skip++) {
				index = current.children.indexOf(expected, index + 1);
			}
			if (index !== path[depth]) {
				moved ??= path.slice();
				moved[depth] = index;
			}
		}
		let entry: ChildEntry;
		if (current.kind === "columns") {
			const region = current.columns.find(({ slot }) => slot === index);
			if (!region || !region.width || !region.height) return undefined;
			row += region.y;
			col += region.x;
			column = { x: col, width: region.width, descendants: path.length - depth - 1 };
			entry = columnEntry(current, region);
		} else {
			entry = current.entries[index];
			if (!entry) return undefined;
			for (let previous = 0; previous < index; previous++) row += entryHeight(current.entries[previous]);
		}
		const child = current.children[index];
		if (isLeaf) {
			if (entry.kind === "nested" || (component && child !== component)) return undefined;
			return {
				row,
				col,
				lines: entry.lines,
				selectionX: entry.selectionX,
				column,
				component: child,
				path: rebound ? path : moved,
				parent: rebound ?? anchor?.parent,
			};
		}
		if (entry.kind === "lines") return undefined;
		rebound?.push({ component: new WeakRef(child), occurrence: childOccurrence(current.children, index) });
		current = entry.kind === "columns" ? entry : entry.childLines;
	}
	return undefined;
}

/**
 * Number of visible characters in a rendered line that keep their count at any width: escape sequences, spaces and
 * box-drawing and block characters (rules, borders, quote bars, whose length or number follows the width) are skipped.
 */
function countText(line: string): number {
	let count = 0;
	for (let index = 0; index < line.length; index++) {
		const code = line.charCodeAt(index);
		if (code === 0x1b) {
			const ansi = extractAnsiCode(line, index);
			if (ansi) index += ansi.length - 1;
		} else if (code > 0x20 && code !== 0xa0 && (code < 0x2500 || code > 0x259f)) {
			count++;
		}
	}
	return count;
}

function entryHeight(entry: ChildEntry): number {
	return entry.kind === "nested" ? entry.childLines.height : entry.lines.length;
}

/** Copy the lines of `entries` into `into` from `at` on, through nested containers; returns the next index. */
function appendEntries(entries: readonly ChildEntry[], into: string[], at: number): number {
	for (const entry of entries) {
		const part = entry.lines;
		if (part) {
			for (let index = 0; index < part.length; index++) into[at++] = part[index];
		} else if (entry.kind === "nested") {
			at = appendEntries(entry.childLines.entries, into, at);
		}
	}
	return at;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}

/**
 * A container whose render() is Container's own. Its output is exactly its children's lines, so a parent can take
 * them without joining them at this level. A subclass or instance with its own render(), or a render() patched onto
 * Container.prototype later (instrumentation), is read through render().
 */
export function isPlainContainer(component: Component): component is Container {
	return component instanceof Container && component.render === containerRender;
}

/**
 * The child lines a container kept from its last render, undefined for any other component. They describe what
 * render() returned only when nothing changed its output; callers check that the height matches what they laid out.
 */
export function getRenderedChildLines(component: Component): ChildLines | undefined {
	return component instanceof Container ? component[RENDERED_CHILD_LINES]() : undefined;
}

/**
 * Render children and keep their output.
 *
 * Returns `previous` unchanged when the children and their lines are unchanged. Unchanged subtrees
 * then keep array identity, so every ancestor container skips its copy too. Without this, each
 * frame of a long fullscreen transcript copied every rendered line once per nesting level.
 * Callers must treat the returned lines as read-only, like any component's cached render output.
 *
 * Every child is rendered once per call, in order. An unchanged container allocates nothing: most
 * containers of a long transcript are unchanged in a frame. A child that returns a new array with
 * the same lines replaces its entry in `previous.entries`, so the next frame compares it by identity
 * instead of line by line. A nested plain container is kept as its own child lines, unchanged while
 * it returns the same ones.
 */
export function renderChildLines(
	children: readonly Component[],
	width: number,
	previous: ChildLines | undefined,
): ChildLines {
	const count = children.length;
	const reusable = previous?.width === width && previous.children.length === count ? previous : undefined;
	// Collected from the first changed child on; before it, reusable.entries holds this frame's output.
	let entries: ChildEntry[] | undefined = reusable ? undefined : [];
	for (let index = 0; index < count; index++) {
		const child = children[index]!;
		const entry = renderEntry(
			child,
			width,
			reusable?.children[index] === child ? reusable.entries[index] : undefined,
		);
		if (entries) {
			entries.push(entry);
			continue;
		}
		const previousEntry = reusable!.entries[index]!;
		if (entry === previousEntry) continue;
		if (
			child === reusable!.children[index] &&
			entry.kind === "lines" &&
			previousEntry.kind === "lines" &&
			sameLines(entry.lines, previousEntry.lines)
		) {
			reusable!.entries[index] = entry;
			continue;
		}
		entries = reusable!.entries.slice(0, index);
		entries.push(entry);
	}
	if (!entries) return reusable!;
	return new ChildLines(width, children.slice(), entries);
}

interface HostOutput {
	host: WeakRef<Component>;
	lines: WeakRef<readonly string[]>;
	width: number;
}

interface RenderOutput {
	host: Component;
	lines: readonly string[];
}

interface RenderedHost {
	host: WeakRef<Component>;
	/** Row of the component's output where the host starts. */
	y: number;
	/** The host's lines are the component's whole output. */
	isWhole: boolean;
}

interface ReturnedHosts {
	hosts: readonly RenderedHost[];
	renderedOutputs: readonly { host: WeakRef<Component>; lines: WeakRef<readonly string[]> }[];
}

const outputHosts = new WeakMap<readonly string[], WeakRef<Component>>();
const renderedHosts = new WeakMap<Component, readonly RenderedHost[]>();
const returnedHosts = new WeakMap<Component, WeakMap<readonly string[], ReturnedHosts>>();
const candidateOutputs = new WeakMap<Component, readonly HostOutput[]>();
const renderOutputs: RenderOutput[] = [];
let renderDepth = 0;

export function recordHostOutput<Lines extends readonly string[]>(host: Component, lines: Lines): Lines {
	if (outputHosts.get(lines)?.deref() !== host) outputHosts.set(lines, new WeakRef(host));
	return recordRenderOutput(host, lines);
}

/** Record `host` for the component rendering it, without taking the array over from the child that made it. */
export function recordRenderOutput<Lines extends readonly string[]>(host: Component, lines: Lines): Lines {
	if (renderDepth) renderOutputs.push({ host, lines });
	return lines;
}

/** Keep the private outputs `component` rendered, to recognize a cached one when its host is not rendered again. */
function rememberCandidates(component: Component, width: number, start: number): void {
	const known = candidateOutputs.get(component);
	const added: HostOutput[] = [];
	for (let index = start; index < renderOutputs.length; index++) {
		const { host, lines } = renderOutputs[index];
		if (host === component) continue;
		if (
			known?.some(
				(candidate) =>
					candidate.width === width && candidate.lines.deref() === lines && candidate.host.deref() === host,
			)
		) {
			continue;
		}
		added.push({ host: new WeakRef(host), lines: new WeakRef(lines), width });
	}
	if (!added.length) return;
	const rendered = new Set(renderOutputs.slice(start).map(({ lines }) => lines));
	const kept = (known ?? []).filter((candidate) => {
		const host = candidate.host.deref();
		const lines = candidate.lines.deref();
		if (!host || !lines) return false;
		if (candidate.width !== width || rendered.has(lines)) return true;
		return !added.some((output) => output.host.deref() === host);
	});
	candidateOutputs.set(component, [...kept, ...added]);
}

function visibleText(lines: readonly string[]): string {
	return `\n${lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n")}\n`;
}

type ReadText = (lines: readonly string[]) => string;

function memoizeVisibleText(): ReadText {
	const texts = new Map<readonly string[], string>();
	return (lines) => {
		const known = texts.get(lines);
		if (known !== undefined) return known;
		const text = visibleText(lines);
		texts.set(lines, text);
		return text;
	};
}

/** The host whose lines are the whole output: empty when several match, undefined when none does. */
function findWholeHost(
	component: Component,
	text: string,
	height: number,
	outputs: readonly RenderOutput[],
	readText: ReadText,
): readonly RenderedHost[] | undefined {
	const hosts = new Set<Component>();
	for (const { host, lines } of outputs) {
		if (lines.length === height && readText(lines) === text) hosts.add(host);
	}
	if (!hosts.size) return undefined;
	const [host] = hosts;
	return hosts.size > 1 || host === component ? [] : [{ host: new WeakRef(host), y: 0, isWhole: true }];
}

/**
 * The hosts whose lines are part of the output. Hosts with the same text count only when it appears once for each of
 * them, and a slice shared by different hosts belongs to none.
 */
function findHostSlices(
	component: Component,
	text: string,
	outputs: readonly RenderOutput[],
	readText: ReadText,
): RenderedHost[] {
	const hostsByText = new Map<string, Set<Component>>();
	for (const { host, lines } of outputs) {
		const part = readText(lines);
		if (!part.trim()) continue;
		const hosts = hostsByText.get(part);
		if (hosts) hosts.add(host);
		else hostsByText.set(part, new Set([host]));
	}
	const slices: { host?: Component; from: number; to: number }[] = [];
	for (const [part, hosts] of hostsByText) {
		const starts: number[] = [];
		for (let from = text.indexOf(part); from >= 0; from = text.indexOf(part, from + 1)) starts.push(from);
		const ordered = hosts.size === starts.length ? [...hosts] : [];
		for (const [index, from] of starts.entries()) {
			slices.push({ host: ordered[index], from, to: from + part.length - 1 });
		}
	}
	const found: RenderedHost[] = [];
	for (const { host, from, to } of slices) {
		if (!host || host === component) continue;
		if (slices.some((other) => other.host !== host && other.from < to && other.to > from)) continue;
		found.push({ host: new WeakRef(host), y: text.slice(0, from).split("\n").length - 1, isWhole: false });
	}
	return found;
}

function findRenderedHosts(
	component: Component,
	lines: readonly string[],
	start: number,
	returned: readonly RenderedHost[] | undefined,
): readonly RenderedHost[] | undefined {
	let owner: Component | undefined;
	for (let index = renderOutputs.length - 1; index >= start && !owner; index--) {
		if (renderOutputs[index].lines === lines) owner = renderOutputs[index].host;
	}
	owner ??= outputHosts.get(lines)?.deref();
	if (owner) return owner === component ? undefined : [{ host: new WeakRef(owner), y: 0, isWhole: true }];
	// Without any host rendered, equal text alone could be a replacement that is not a host.
	if (renderOutputs.length === start || !lines.length) return undefined;
	const remembered = candidateOutputs.get(component);
	if (!remembered) return undefined;
	const readText = memoizeVisibleText();
	const text = readText(lines);
	const rendered = renderOutputs.slice(start);
	const whole = findWholeHost(component, text, lines.length, rendered, readText);
	if (whole) return whole;
	const slices = findHostSlices(component, text, rendered, readText);
	if (!slices.length && returned?.length) return returned;
	const cached = remembered.flatMap((output) => {
		const host = output.host.deref();
		const cachedLines = output.lines.deref();
		return host && cachedLines ? [{ host, lines: cachedLines }] : [];
	});
	return findWholeHost(component, text, lines.length, cached, readText) ?? slices;
}

function hasNoNewOutput({ renderedOutputs }: ReturnedHosts, start: number): boolean {
	const count = renderOutputs.length - start;
	if (!count) return true;
	return (
		renderedOutputs.length === count &&
		renderedOutputs.every(({ host, lines }, index) => {
			const output = renderOutputs[start + index];
			return host.deref() === output.host && lines.deref() === output.lines;
		})
	);
}

function updateRenderedHosts(component: Component, lines: readonly string[], start: number): void {
	let returned = returnedHosts.get(component);
	const saved = returned?.get(lines);
	const isUnchanged = !!saved && hasNoNewOutput(saved, start);
	const hosts = isUnchanged ? saved.hosts : findRenderedHosts(component, lines, start, saved?.hosts);
	if (hosts?.length) renderedHosts.set(component, hosts);
	else renderedHosts.delete(component);
	if (isUnchanged || !hosts) return;
	if (!returned) {
		returned = new WeakMap();
		returnedHosts.set(component, returned);
	}
	const renderedOutputs = renderOutputs
		.slice(start)
		.map((output) => ({ host: new WeakRef(output.host), lines: new WeakRef(output.lines) }));
	returned.set(lines, { hosts, renderedOutputs });
}

export function renderComponent(component: Component, width: number): readonly string[] {
	const start = renderOutputs.length;
	renderDepth++;
	try {
		const lines = component.render(width);
		rememberCandidates(component, width, start);
		updateRenderedHosts(component, lines, start);
		return lines;
	} finally {
		if (renderOutputs.length !== start) renderOutputs.length = start;
		renderDepth--;
	}
}

/** The private hosts whose lines are in the output `component` returned last. */
export function getRenderedHosts(component: Component): readonly RenderedHost[] | undefined {
	return renderedHosts.get(component);
}

/** Render one child into an entry, returning `previous` when its output is the same object as then. */
function renderEntry(child: Component, width: number, previous: ChildEntry | undefined): ChildEntry {
	if (isPlainContainer(child)) {
		const childLines = child[RENDER_CHILD_LINES](width);
		return previous?.kind === "nested" && previous.childLines === childLines
			? previous
			: { kind: "nested", childLines };
	}
	const lines = renderComponent(child, width);
	if (previous?.lines === lines) return previous;
	const entry = renderedEntry(child, width, lines, previous);
	if (entry.kind !== "nested") return entry;
	if (entry === previous && entry.lines && sameLines(entry.lines, lines)) return entry;
	return { kind: "nested", childLines: entry.childLines, lines };
}

function renderedEntry(
	child: Component,
	width: number,
	lines: readonly string[],
	previous?: ChildEntry,
	selectionX = 0,
): ChildEntry {
	const horizontal = child[HORIZONTAL_REGIONS]?.();
	if (horizontal) {
		const { children, regions } = horizontal;
		const padding = Math.max(0, Math.floor((width - horizontal.width) / 2));
		if (
			previous?.kind === "columns" &&
			previous.children.length === children.length &&
			previous.columns.length === regions.length &&
			children.every((component, index) => previous.children[index] === component) &&
			regions.every(({ component, slot, x, y, width, height }, index) => {
				const old = previous.columns[index];
				return (
					old.component === component &&
					old.slot === slot &&
					old.x === x + padding &&
					old.y === y &&
					old.width === width &&
					old.height === height
				);
			}) &&
			sameLines(previous.lines, lines)
		) {
			return previous;
		}
		const columns = regions.map((region) => (padding ? { ...region, x: region.x + padding } : region));
		return { kind: "columns", lines, children: children.slice(), columns };
	}
	if (!lines.length) return { kind: "lines", lines };
	const isLayoutPreserved = child[PRESERVES_CHILD_LAYOUT];
	const cached = isLayoutPreserved || isPlainContainer(child) ? getRenderedChildLines(child) : undefined;
	if (
		cached?.width === width &&
		cached.height === lines.length &&
		(isLayoutPreserved || sameLines(cached.joinLines(), lines))
	) {
		return previous?.kind === "nested" && previous.childLines === cached
			? previous
			: { kind: "nested", childLines: cached };
	}
	const regions = cached?.regions(0) ?? child[VERTICAL_REGIONS]?.(lines.length);
	if (!regions?.length) return { kind: "lines", lines, selectionX };
	const prior = previous?.kind === "nested" ? previous.childLines : undefined;
	const children: Component[] = [];
	const entries: ChildEntry[] = [];
	const top = regions[0]?.y ?? 0;
	if (top > 0) {
		children.push(child);
		entries.push({ kind: "lines", lines: lines.slice(0, top) });
	}
	for (const [index, { component, x = 0, y, height, slot }] of regions.entries()) {
		const end = Math.min(y + height, lines.length);
		const old = prior?.children[children.length] === component ? prior.entries[children.length] : undefined;
		children.push(component);
		entries.push(renderedEntry(component, width, lines.slice(y, end), old, selectionX + x));
		const next = Math.min(regions[index + 1]?.y ?? lines.length, lines.length);
		if (slot !== undefined || next > end) {
			children.push(child);
			entries.push({ kind: "lines", lines: lines.slice(end, next) });
		}
	}
	if (
		previous &&
		prior &&
		prior.children.length === children.length &&
		entries.every((entry, index) => {
			const old = prior.entries[index];
			return (
				children[index] === prior.children[index] &&
				(entry === old ||
					(entry.kind === "lines" &&
						old.kind === "lines" &&
						entry.selectionX === old.selectionX &&
						sameLines(entry.lines, old.lines)))
			);
		})
	) {
		return previous;
	}
	return { kind: "nested", childLines: new ChildLines(width, children, entries) };
}

/** Dispatch a mouse event to the child of a vertical child layout that covers its row. */
export function dispatchMouseToChildLines(
	layout: ChildLines,
	event: TuiMouseEvent,
	host?: Component & { children: readonly Component[] },
): TuiMouseDispatchResult | undefined {
	const children = host?.children ?? layout.children;
	let childY = 0;
	for (let index = 0; index < layout.children.length; index++) {
		const childHeight = entryHeight(layout.entries[index]!);
		if (event.y >= childY && event.y < childY + childHeight) {
			const child = layout.children[index]!;
			if (children[index] !== child && !children.includes(child)) return undefined;
			const result = dispatchMouseEvent(child, { ...event, y: event.y - childY, height: childHeight });
			return host && result ? forwardMouseResult(host, event, result) : result;
		}
		childY += childHeight;
	}
	return undefined;
}

/**
 * Container - a component that contains other components
 */
export class Container implements Component {
	children: Component[] = [];
	private childLines?: ChildLines;

	addChild(component: Component): void {
		this.children.push(component);
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
		}
	}

	clear(): void {
		this.children = [];
	}

	invalidate(): void {
		for (const child of this.children) {
			child.invalidate?.();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (event.y < 0 || event.y >= event.height) return undefined;
		const layout =
			this.childLines?.width === event.width
				? this.childLines
				: renderChildLines(this.children, event.width, undefined);
		return dispatchMouseToChildLines(layout, event, this);
	}

	render(width: number): readonly string[] {
		return recordHostOutput(this, this[RENDER_CHILD_LINES](width).joinLines());
	}

	/**
	 * Render the children and keep their output without joining it. A parent container calls this instead of render()
	 * on a nested plain container, so the lines are joined once, by the outermost container. Keyed by a module symbol, so
	 * it is not public and no subclass method can take its place by name.
	 */
	[RENDER_CHILD_LINES](width: number): ChildLines {
		this.childLines = renderChildLines(this.children, width, this.childLines);
		return this.childLines;
	}

	/** The child lines of the last render, read by getRenderedChildLines. */
	[RENDERED_CHILD_LINES](): ChildLines | undefined {
		return this.childLines;
	}
}

// The render() plain containers have; compared by identity, so a later patch of Container.prototype.render counts as
// a render() of their own.
const containerRender = Container.prototype.render;

/** Ends every text line written to the terminal, so styles and hyperlinks never carry into the next line. */
export const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

/** Composite overlay content into a terminal line at a fixed column. */
export function compositeTuiLine(
	baseLine: string,
	overlayLine: string,
	startCol: number,
	overlayWidth: number,
	totalWidth: number,
): string {
	if (isImageLine(baseLine)) return baseLine;

	const afterStart = startCol + overlayWidth;
	const base = extractSegments(baseLine, startCol, afterStart, totalWidth - afterStart, true);
	const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);
	const beforePad = Math.max(0, startCol - base.beforeWidth);
	const overlayPad = Math.max(0, overlayWidth - overlay.width);
	const actualBeforeWidth = Math.max(startCol, base.beforeWidth);
	const actualOverlayWidth = Math.max(overlayWidth, overlay.width);
	const afterTarget = Math.max(0, totalWidth - actualBeforeWidth - actualOverlayWidth);
	const afterPad = Math.max(0, afterTarget - base.afterWidth);
	const result =
		base.before +
		" ".repeat(beforePad) +
		SEGMENT_RESET +
		overlay.text +
		" ".repeat(overlayPad) +
		SEGMENT_RESET +
		base.after +
		" ".repeat(afterPad);

	return visibleWidth(result) <= totalWidth ? result : sliceByColumn(result, 0, totalWidth, true);
}

/**
 * Drop image placements that intersect an overlay rectangle (`row` is viewport-relative).
 * Terminals draw images above text, so an overlay cannot paint over them. The renderers delete a
 * placement once its line changes and draw it again when the overlay no longer covers it.
 * Images beside the overlay stay; on the row holding such an image's sequence the overlay is not
 * drawn, because `compositeTuiLine` passes image lines through.
 */
function hideImagesUnderOverlay(lines: string[], overlay: OverlayBounds, viewportStart: number): void {
	if (overlay.height === 0) return;
	// Kitty images extend downward, so an image line above the viewport can still reach into it.
	for (let index = Math.max(0, viewportStart - getMaxKittyImageRows()); index < lines.length; index++) {
		const line = lines[index]!;
		const extent = getImageLineExtent(line);
		if (!extent) continue;
		const firstRow = index + extent.firstRow - viewportStart;
		const lastRow = index + extent.lastRow - viewportStart;
		if (
			firstRow < overlay.row + overlay.height &&
			lastRow >= overlay.row &&
			extent.startCol < overlay.col + overlay.width &&
			extent.endCol > overlay.col
		) {
			lines[index] = stripImageSequences(line);
		}
	}
}

export type TuiMode = "regular" | "fullscreen";

export interface TuiStopOptions {
	/** Leave renderer output in place for another TUI taking over the same terminal. */
	preserveScreen?: boolean;
}

export interface TUI extends Component {
	readonly mode: TuiMode;
	children: Component[];
	terminal: Terminal;
	onDebug?: () => void;
	readonly fullRedraws: number;
	addChild(component: Component): void;
	removeChild(component: Component): void;
	clear(): void;
	getShowHardwareCursor(): boolean;
	setShowHardwareCursor(enabled: boolean): void;
	getClearOnShrink(): boolean;
	setClearOnShrink(enabled: boolean): void;
	setFocus(component: Component | null): void;
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
	hideOverlay(): void;
	hasOverlay(): boolean;
	start(): void;
	stop(options?: TuiStopOptions): void;
	renderNow(force?: boolean): void;
	requestRender(force?: boolean): void;
	addInputListener(listener: TuiInputListener): () => void;
	removeInputListener(listener: TuiInputListener): void;
	onTerminalColorSchemeChange(listener: (scheme: TerminalColorScheme) => void): () => void;
	setTerminalColorSchemeNotifications(enabled: boolean): void;
	/**
	 * Sets the handler called on SIGTSTP while this TUI owns the terminal (from start() until stop()),
	 * or clears it with undefined.
	 * The listener is removed on stop(), so a child that owns the terminal afterwards is suspended normally.
	 */
	setSuspendSignalHandler(handler: (() => void) | undefined): void;
	queryTerminalColors(options: {
		timeoutMs: number;
		onLateReply?: (colors: TerminalColors) => void;
	}): Promise<TerminalColors>;
}

export const VIEWPORT_TUI = Symbol.for("@earendil-works/pi-tui/viewport");

export interface ViewportTUI extends TUI {
	readonly [VIEWPORT_TUI]: true;
	setLayoutRoot(component: Component | undefined): void;
}

export function isViewportTUI(tui: TUI): tui is ViewportTUI {
	return (tui as Partial<ViewportTUI>)[VIEWPORT_TUI] === true;
}

export abstract class TuiBase extends Container implements TUI {
	abstract readonly mode: TuiMode;
	public terminal: Terminal;
	private keyboardFocus: KeyboardFocus = { component: null };
	private inputListeners = new Set<TuiInputListener>();

	/** Global callback for debug key (Shift+Ctrl+D). Called before input is forwarded to focused component. */
	public onDebug?: () => void;
	private suspendSignalHandler: (() => void) | undefined;
	private readonly suspendSignalListener = (): void => this.suspendSignalHandler?.();
	// From start() until stop(). Unlike `stopped`, false before the first start().
	private ownsTerminal = false;
	private suspendSignalListening = false;
	private renderRequested = false;
	/**
	 * Whether a render request since the last frame may have changed component output. Only
	 * `requestViewRender()` leaves it false, so a renderer may reuse the previous frame's output.
	 */
	protected contentChanged = true;
	private immediateRenderScheduled = false;
	private renderTimer: NodeJS.Timeout | undefined;
	private lastRenderAt = 0;
	private static readonly MIN_RENDER_INTERVAL_MS = 16;
	// Frames that change content wait twice the median cost of the last five, so rendering a long transcript takes at
	// most about half a core; the median ignores a single slow frame (a GC pause, a resize). The cap keeps a slow frame
	// rate from lagging behind streamed text.
	private static readonly MAX_RENDER_INTERVAL_MS = 100;
	private static readonly FRAME_COST_SAMPLES = 5;
	private frameCosts: number[] = [];
	private frameCostIndex = 0;
	/** A scroll, selection or other view change is waiting for a frame; it renders at the minimum interval. */
	private viewChangeRequested = false;
	private showHardwareCursor = false;
	private clearOnShrink = false;
	protected fullRedrawCount = 0;
	protected stopped = false;
	/**
	 * Color queries waiting for their DA1 reply, oldest first. Terminals answer in order, so color
	 * replies belong to the oldest one. Queries stay here after a timeout to collect late replies.
	 */
	private pendingTerminalColorQueries: PendingTerminalColorQuery[] = [];
	private terminalColorSchemeListeners = new Set<(scheme: TerminalColorScheme) => void>();
	private terminalColorSchemeNotificationsEnabled = false;
	/** Directory for debug/crash logs. When undefined, debug logging is disabled and crash dumps fall back to the OS temp directory. */
	protected readonly logDirectory: string | undefined;

	// Overlay stack for modal components rendered on top of base content
	private focusOrderCounter = 0;
	private overlayStack: OverlayStackEntry[] = [];
	private renderedOverlayLayouts: RenderedOverlayLayout[] = [];

	get hasOverlayEntries(): boolean {
		return this.overlayStack.length > 0;
	}
	private overlayFocusRestore: OverlayFocusRestoreState = { status: "inactive" };

	constructor(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string) {
		super();
		this.terminal = terminal;
		this.logDirectory = logDirectory;
		if (showHardwareCursor !== undefined) {
			this.showHardwareCursor = showHardwareCursor;
		}
	}

	protected abstract doRender(): void;

	protected resetRenderState(): void {}

	protected beforeTerminalStart(): void {}

	protected afterTerminalStart(): void {}

	protected beforeTerminalStop(_options: TuiStopOptions): void {}

	protected afterTerminalStop(_options: TuiStopOptions): void {}

	/** Mode resets written before the terminal's own resets when the process exits without stop(). */
	protected getExitRestorePrefix(): string {
		return `${this.terminalColorSchemeNotificationsEnabled ? "\x1b[?2031l" : ""}\x1b[?25h`;
	}

	/** Mode resets written after the terminal's own resets when the process exits without stop(). */
	protected getExitRestoreSuffix(): string {
		return "";
	}

	/**
	 * Last-resort restore for exit paths that skip stop(), e.g. a direct process.exit() (#11170).
	 * Hard kills and native aborts run no JavaScript and cannot be covered.
	 */
	private readonly exitRestoreHandler = (): void => {
		if (this.stopped) return;
		try {
			this.terminal.restoreOnExit?.(this.getExitRestorePrefix(), this.getExitRestoreSuffix());
		} catch {
			// Never throw from an exit handler.
		}
	};

	get fullRedraws(): number {
		return this.fullRedrawCount;
	}

	getShowHardwareCursor(): boolean {
		return this.showHardwareCursor;
	}

	setShowHardwareCursor(enabled: boolean): void {
		if (this.showHardwareCursor === enabled) return;
		this.showHardwareCursor = enabled;
		if (!enabled) {
			this.hideTerminalCursor();
		}
		this.requestRender();
	}

	getClearOnShrink(): boolean {
		return this.clearOnShrink;
	}

	/**
	 * Set whether to trigger full re-render when content shrinks.
	 * When true, empty rows are cleared when content shrinks.
	 * When false (default), empty rows remain (reduces redraws on slower terminals).
	 */
	setClearOnShrink(enabled: boolean): void {
		this.clearOnShrink = enabled;
	}

	getFocusedComponent(): Component | null {
		return this.keyboardFocus.component;
	}

	setFocus(component: Component | null): void {
		this.setFocusInternal({ component });
	}

	protected isDetachedFocusTarget(_component: Component): boolean {
		return false;
	}

	protected setFocusInternal(focus: KeyboardFocus, overlayFocusRestore: OverlayFocusRestorePolicy = "clear"): void {
		// Focused components draw a cursor, so a focus change must not reuse earlier output.
		this.contentChanged = true;
		const previous = this.keyboardFocus;
		const previousFocus = previous.component;
		let nextFocus = focus.component;
		const previousFocusedOverlay = previousFocus
			? this.overlayStack.find((entry) => entry.component === previousFocus && this.isOverlayVisible(entry))
			: undefined;
		const nextFocusIsOverlay = nextFocus ? this.overlayStack.some((entry) => entry.component === nextFocus) : false;
		const restoreState = this.getVisibleOverlayFocusRestore();
		if (nextFocus && !nextFocusIsOverlay) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				if (restoreState.resume.status === "focus-target" || !this.isComponentMounted(restoreState.blockedBy)) {
					nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
				} else {
					this.overlayFocusRestore = {
						status: "blocked",
						overlay: restoreState.overlay,
						blockedBy: nextFocus,
						resume: restoreState.resume,
					};
				}
			} else if (
				previousFocusedOverlay &&
				restoreState.status !== "inactive" &&
				restoreState.overlay === previousFocusedOverlay &&
				!this.isOverlayFocusAncestor(previousFocusedOverlay, nextFocus)
			) {
				this.overlayFocusRestore = {
					status: "blocked",
					overlay: previousFocusedOverlay,
					blockedBy: nextFocus,
					resume: { status: "restore-overlay" },
				};
			}
		} else if (nextFocus === null) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
			} else if (overlayFocusRestore === "clear") {
				this.clearOverlayFocusRestore();
			}
		}

		if (isFocusable(previousFocus)) {
			previousFocus.focused = false;
		}

		if (nextFocus && this.isDetachedFocusTarget(nextFocus)) nextFocus = null;
		this.keyboardFocus = nextFocus === focus.component ? focus : { component: nextFocus };

		if (isFocusable(nextFocus)) {
			nextFocus.focused = true;
		}

		const focusedOverlay = nextFocus
			? this.overlayStack.find((entry) => entry.component === nextFocus && this.isOverlayVisible(entry))
			: undefined;
		if (focusedOverlay) {
			if (focusedOverlay.preFocus.component === previousFocus) focusedOverlay.preFocus = previous;
			this.overlayFocusRestore = { status: "eligible", overlay: focusedOverlay };
		}
	}

	private clearOverlayFocusRestore(): void {
		this.overlayFocusRestore = { status: "inactive" };
	}

	private clearOverlayFocusRestoreFor(overlay: OverlayStackEntry): void {
		if (this.overlayFocusRestore.status !== "inactive" && this.overlayFocusRestore.overlay === overlay) {
			this.clearOverlayFocusRestore();
		}
	}

	private resolveBlockedOverlayFocusResume(restoreState: BlockedOverlayFocusRestoreState): Component | null {
		if (restoreState.resume.status === "restore-overlay") return restoreState.overlay.component;
		this.clearOverlayFocusRestore();
		return restoreState.resume.target;
	}

	private getVisibleOverlayFocusRestore(): OverlayFocusRestoreState {
		const restoreState = this.overlayFocusRestore;
		if (restoreState.status === "inactive") return restoreState;
		if (!this.overlayStack.includes(restoreState.overlay) || !this.isOverlayVisible(restoreState.overlay)) {
			return { status: "inactive" };
		}
		return restoreState;
	}

	private isOverlayFocusAncestor(entry: OverlayStackEntry, component: Component): boolean {
		const visited = new Set<Component>();
		let current = entry.preFocus.component;
		while (current && !visited.has(current)) {
			visited.add(current);
			if (current === component) return true;
			current = this.overlayStack.find((overlay) => overlay.component === current)?.preFocus.component ?? null;
		}
		return false;
	}

	private retargetOverlayPreFocus(removed: OverlayStackEntry): void {
		for (const overlay of this.overlayStack) {
			if (overlay !== removed && overlay.preFocus.component === removed.component) {
				overlay.preFocus = removed.preFocus;
			}
		}
	}

	private restoreOverlayFocus(entry: OverlayStackEntry, policy: OverlayFocusRestorePolicy = "clear"): void {
		const topVisible = this.getTopmostVisibleOverlay();
		if (topVisible && topVisible !== entry) this.setFocus(topVisible.component);
		else if (this.isDetachedKeyboardFallback(entry.preFocus)) this.setFocusInternal({ component: null }, policy);
		else this.setFocusInternal(entry.preFocus, policy);
	}

	protected getMountedRoots(): readonly Component[] {
		return this.children;
	}

	private isComponentMounted(component: Component): boolean {
		return this.getMountedRoots().some((child) => this.containsComponent(child, component));
	}

	protected containsComponent(root: Component, target: Component, _height?: number): boolean {
		if (root === target) return true;
		if (!(root instanceof Container)) return false;
		return root.children.some((child) => this.containsComponent(child, target));
	}

	/**
	 * Show an overlay component with configurable positioning and sizing.
	 * Returns a handle to control the overlay's visibility.
	 */
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		const entry: OverlayStackEntry = {
			component,
			...(options === undefined ? {} : { options }),
			preFocus: this.keyboardFocus,
			hidden: false,
			focusOrder: ++this.focusOrderCounter,
		};
		this.overlayStack.push(entry);
		// Only focus if overlay is actually visible
		if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
			this.setFocus(component);
		}
		this.hideTerminalCursor();
		this.requestRender();

		// Return handle for controlling this overlay
		return {
			hide: () => {
				const index = this.overlayStack.indexOf(entry);
				if (index !== -1) {
					this.clearOverlayFocusRestoreFor(entry);
					this.retargetOverlayPreFocus(entry);
					this.overlayStack.splice(index, 1);
					// Restore focus if this overlay had focus
					if (this.keyboardFocus.component === component) this.restoreOverlayFocus(entry);
					if (this.overlayStack.length === 0) this.hideTerminalCursor();
					this.requestRender();
				}
			},
			setHidden: (hidden: boolean) => {
				if (entry.hidden === hidden) return;
				entry.hidden = hidden;
				// Update focus when hiding/showing
				if (hidden) {
					this.clearOverlayFocusRestoreFor(entry);
					// If this overlay had focus, move focus to next visible or preFocus
					if (this.keyboardFocus.component === component) this.restoreOverlayFocus(entry);
				} else {
					// Restore focus to this overlay when showing (if it's actually visible)
					if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
						entry.focusOrder = ++this.focusOrderCounter;
						this.setFocus(component);
					}
				}
				this.requestRender();
			},
			isHidden: () => entry.hidden,
			focus: () => {
				if (!this.overlayStack.includes(entry) || !this.isOverlayVisible(entry)) return;
				entry.focusOrder = ++this.focusOrderCounter;
				this.setFocus(component);
				this.requestRender();
			},
			unfocus: (unfocusOptions) => {
				const isFocused = this.keyboardFocus.component === component;
				const restoreState = this.overlayFocusRestore;
				const hasPendingRestore = restoreState.status !== "inactive" && restoreState.overlay === entry;
				if (!isFocused && !hasPendingRestore) return;
				if (
					restoreState.status === "blocked" &&
					restoreState.overlay === entry &&
					this.keyboardFocus.component === restoreState.blockedBy
				) {
					if (unfocusOptions) {
						this.overlayFocusRestore = {
							status: "blocked",
							overlay: entry,
							blockedBy: restoreState.blockedBy,
							resume: { status: "focus-target", target: unfocusOptions.target },
						};
					} else {
						this.clearOverlayFocusRestore();
					}
					this.requestRender();
					return;
				}
				this.clearOverlayFocusRestoreFor(entry);
				if (unfocusOptions) this.setFocus(unfocusOptions.target);
				else if (isFocused) this.restoreOverlayFocus(entry);
				this.requestRender();
			},
			isFocused: () => this.keyboardFocus.component === component,
			getBounds: () => {
				if (!this.overlayStack.includes(entry) || !this.isOverlayVisible(entry) || !entry.bounds) return undefined;
				return { ...entry.bounds };
			},
		};
	}

	/** Hide the topmost overlay and restore previous focus. */
	hideOverlay(): void {
		const overlay = this.overlayStack[this.overlayStack.length - 1];
		if (!overlay) return;
		this.clearOverlayFocusRestoreFor(overlay);
		this.retargetOverlayPreFocus(overlay);
		this.overlayStack.pop();
		if (this.keyboardFocus.component === overlay.component) this.restoreOverlayFocus(overlay);
		if (this.overlayStack.length === 0) this.hideTerminalCursor();
		this.requestRender();
	}

	/** Hide the cursor while running. After stop(), the shell owns the cursor and it must stay visible. */
	private hideTerminalCursor(): void {
		if (!this.stopped) this.terminal.hideCursor();
	}

	/** Check if there are any visible overlays */
	hasOverlay(): boolean {
		return this.overlayStack.some((o) => this.isOverlayVisible(o));
	}

	/** Check if the focused component is a visible overlay */
	protected isOverlayFocused(): boolean {
		return this.overlayStack.some(
			(entry) => entry.component === this.keyboardFocus.component && this.isOverlayVisible(entry),
		);
	}

	/** Keep overlay containers as keyboard focus owners when a nested control is clicked. */
	protected getVisibleOverlayOwner(component: Component): Component | undefined {
		for (let index = this.overlayStack.length - 1; index >= 0; index--) {
			const overlay = this.overlayStack[index]!;
			if (
				this.isOverlayVisible(overlay) &&
				this.containsComponent(overlay.component, component, overlay.bounds?.height)
			) {
				return overlay.component;
			}
		}
		return undefined;
	}

	/** Dispatch to the visually topmost overlay under the pointer. */
	protected dispatchMouseToOverlay(event: TuiMouseEvent): { hit: boolean; result?: TuiMouseDispatchResult } {
		for (let index = this.renderedOverlayLayouts.length - 1; index >= 0; index--) {
			const layout = this.renderedOverlayLayouts[index]!;
			if (!this.overlayStack.includes(layout.entry) || !this.isOverlayVisible(layout.entry)) continue;
			if (
				event.screenX < layout.col ||
				event.screenX >= layout.col + layout.width ||
				event.screenY < layout.row ||
				event.screenY >= layout.row + layout.height
			) {
				continue;
			}
			const result = dispatchMouseEvent(layout.entry.component, {
				...event,
				x: event.screenX - layout.col,
				y: event.screenY - layout.row,
				width: layout.width,
				height: layout.height,
			});
			return result
				? {
						hit: true,
						result: result.focus ? { ...result, focusTarget: layout.entry.component } : result,
					}
				: { hit: true };
		}
		return { hit: false };
	}

	/** Check if an overlay entry is currently visible */
	private isOverlayVisible(entry: OverlayStackEntry): boolean {
		if (entry.hidden) return false;
		if (entry.options?.visible) {
			return entry.options.visible(this.terminal.columns, this.terminal.rows);
		}
		return true;
	}

	/** Find the visual-frontmost visible capturing overlay, if any */
	private getTopmostVisibleOverlay(): OverlayStackEntry | undefined {
		let topmost: OverlayStackEntry | undefined;
		for (const overlay of this.overlayStack) {
			if (overlay.options?.nonCapturing || !this.isOverlayVisible(overlay)) continue;
			if (!topmost || overlay.focusOrder > topmost.focusOrder) {
				topmost = overlay;
			}
		}
		return topmost;
	}

	override invalidate(): void {
		for (const root of this.getMountedRoots()) root.invalidate();
		for (const overlay of this.overlayStack) overlay.component.invalidate();
	}

	start(): void {
		this.stopped = false;
		process.off("exit", this.exitRestoreHandler);
		process.on("exit", this.exitRestoreHandler);
		this.ownsTerminal = true;
		this.updateSuspendSignalListener();
		this.beforeTerminalStart();
		this.terminal.start(
			(data) => this.handleTerminalInput(data),
			() => this.requestRender(),
		);
		this.afterTerminalStart();
		this.terminal.hideCursor();
		if (this.terminalColorSchemeNotificationsEnabled) {
			this.terminal.write("\x1b[?2031h");
		}
		this.queryCellSize();
		this.requestRender();
	}

	addInputListener(listener: TuiInputListener): () => void {
		this.inputListeners.add(listener);
		return () => {
			this.inputListeners.delete(listener);
		};
	}

	removeInputListener(listener: TuiInputListener): void {
		this.inputListeners.delete(listener);
	}

	onTerminalColorSchemeChange(listener: (scheme: TerminalColorScheme) => void): () => void {
		this.terminalColorSchemeListeners.add(listener);
		return () => {
			this.terminalColorSchemeListeners.delete(listener);
		};
	}

	setTerminalColorSchemeNotifications(enabled: boolean): void {
		if (this.terminalColorSchemeNotificationsEnabled === enabled) {
			return;
		}
		this.terminalColorSchemeNotificationsEnabled = enabled;
		if (!this.stopped) {
			this.terminal.write(enabled ? "\x1b[?2031h" : "\x1b[?2031l");
		}
	}

	setSuspendSignalHandler(handler: (() => void) | undefined): void {
		this.suspendSignalHandler = handler;
		this.updateSuspendSignalListener();
	}

	// Listen only while the TUI owns the terminal. After stop(), a child (external editor,
	// interactive command) owns it, and a listener would keep SIGTSTP from stopping the process.
	// Only real changes touch the listener: removing the last one restores the default action,
	// so an off/on pair would let a SIGTSTP in between stop the process with the TUI running.
	private updateSuspendSignalListener(): void {
		const listen = this.ownsTerminal && this.suspendSignalHandler !== undefined;
		if (listen === this.suspendSignalListening) return;
		this.suspendSignalListening = listen;
		if (listen) process.on("SIGTSTP", this.suspendSignalListener);
		else process.off("SIGTSTP", this.suspendSignalListener);
	}

	private queryCellSize(): void {
		// Only query if terminal supports images (cell size is only used for image rendering)
		if (!getCapabilities().images) {
			return;
		}
		// Query terminal for cell size in pixels: CSI 16 t
		// Response format: CSI 6 ; height ; width t
		this.terminal.write("\x1b[16t");
	}

	stop(options: TuiStopOptions = {}): void {
		this.stopped = true;
		process.off("exit", this.exitRestoreHandler);
		this.cancelRenderTimer();
		if (this.terminalColorSchemeNotificationsEnabled) {
			this.terminal.write("\x1b[?2031l");
		}
		this.beforeTerminalStop(options);
		this.terminal.showCursor();
		this.terminal.stop();
		this.afterTerminalStop(options);
		// Last, so a SIGTSTP during the restore above is caught (and dropped when the listener
		// goes) instead of stopping the process with the terminal half restored.
		this.ownsTerminal = false;
		this.updateSuspendSignalListener();
	}

	renderNow(force = false): void {
		if (force) this.resetRenderState();
		this.contentChanged = true;
		this.renderRequested = false;
		this.cancelRenderTimer();
		this.renderFrame();
	}

	requestRender(force = false): void {
		if (force) {
			this.resetRenderState();
			this.requestImmediateRender();
			return;
		}
		this.contentChanged = true;
		this.requestFrame();
	}

	/**
	 * Request a frame for a change that leaves component output unchanged, such as a scroll position. It renders at
	 * the minimum interval, also when expensive content frames are spaced out.
	 */
	protected requestViewRender(): void {
		this.viewChangeRequested = true;
		if (this.renderTimer) {
			// The pending timer may wait for a content frame's longer interval.
			this.cancelRenderTimer();
			this.scheduleRender();
			return;
		}
		this.requestFrame();
	}

	private requestFrame(): void {
		if (this.renderRequested) return;
		this.renderRequested = true;
		process.nextTick(() => this.scheduleRender());
	}

	/** Render a frame and record its cost when it may have changed content. */
	private renderFrame(): void {
		const measured = this.contentChanged;
		this.viewChangeRequested = false;
		this.lastRenderAt = performance.now();
		this.doRender();
		if (!measured) return;
		this.frameCosts[this.frameCostIndex] = performance.now() - this.lastRenderAt;
		this.frameCostIndex = (this.frameCostIndex + 1) % TuiBase.FRAME_COST_SAMPLES;
	}

	private getRenderInterval(): number {
		if (this.viewChangeRequested || this.frameCosts.length === 0) return TuiBase.MIN_RENDER_INTERVAL_MS;
		const sorted = [...this.frameCosts].sort((a, b) => a - b);
		const interval = 2 * sorted[Math.floor(sorted.length / 2)]!;
		return Math.min(TuiBase.MAX_RENDER_INTERVAL_MS, Math.max(TuiBase.MIN_RENDER_INTERVAL_MS, interval));
	}

	private requestImmediateRender(): void {
		this.contentChanged = true;
		this.cancelRenderTimer();
		this.renderRequested = true;
		if (this.immediateRenderScheduled) return;
		this.immediateRenderScheduled = true;
		process.nextTick(() => {
			this.immediateRenderScheduled = false;
			if (this.stopped || !this.renderRequested) return;
			// A previously queued scheduleRender() can create a timer before this
			// callback runs. User input must preempt that throttled frame.
			this.cancelRenderTimer();
			this.renderRequested = false;
			this.renderFrame();
		});
	}

	private cancelRenderTimer(): void {
		if (!this.renderTimer) return;
		clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
	}

	private scheduleRender(): void {
		if (this.stopped || this.renderTimer || !this.renderRequested) {
			return;
		}
		const elapsed = performance.now() - this.lastRenderAt;
		const delay = Math.max(0, this.getRenderInterval() - elapsed);
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			if (this.stopped || !this.renderRequested) {
				return;
			}
			this.renderRequested = false;
			this.renderFrame();
			if (this.renderRequested) {
				this.scheduleRender();
			}
		}, delay);
	}

	protected handleViewportInput?(data: string, resolveKeyboardOwner: () => boolean): { consume?: boolean } | undefined;

	private handleTerminalInput(data: string): void {
		if (this.consumeTerminalColorResponse(data)) {
			return;
		}
		if (this.consumeTerminalColorSchemeReport(data)) {
			return;
		}

		let resolved: ResolvedKeyboardInput | undefined;
		const viewport = this.handleViewportInput?.(data, () => {
			if (this.keyboardFocus.fallback) {
				const release = isKeyRelease(data);
				const accepts = (owner: Component) => owner.capturesViewportInput && (!release || owner.wantsKeyRelease);
				if (!this.hasKeyboardCandidate(accepts)) return !release;
			}
			resolved = this.resolveKeyboardOwner();
			return !resolved || resolved.focus === this.keyboardFocus;
		});
		if (viewport?.consume) return;

		if (this.inputListeners.size > 0) {
			let current = data;
			for (const listener of this.inputListeners) {
				const result = listener(current);
				if (result?.consume) {
					return;
				}
				if (result?.data !== undefined) {
					current = result.data;
				}
			}
			if (current.length === 0) {
				return;
			}
			data = current;
		}

		// Consume terminal cell size responses without blocking unrelated input.
		if (this.consumeCellSizeResponse(data)) {
			return;
		}

		// Global debug key handler (Shift+Ctrl+D)
		if (matchesKey(data, "shift+ctrl+d") && this.onDebug) {
			this.onDebug();
			return;
		}

		// If focused component is an overlay, verify it's still visible
		// (visibility can change due to terminal resize or visible() callback)
		const focusedOverlay = this.overlayStack.find((o) => o.component === this.keyboardFocus.component);
		if (focusedOverlay && !this.isOverlayVisible(focusedOverlay)) {
			this.restoreOverlayFocus(focusedOverlay, "preserve");
		}

		const focusIsOverlay = this.overlayStack.some((o) => o.component === this.keyboardFocus.component);
		if (!focusIsOverlay) {
			const restoreState = this.getVisibleOverlayFocusRestore();
			if (restoreState.status === "eligible") {
				this.setFocus(restoreState.overlay.component);
			} else if (restoreState.status === "blocked" && restoreState.blockedBy !== this.keyboardFocus.component) {
				if (restoreState.resume.status === "restore-overlay") {
					this.setFocus(restoreState.overlay.component);
				} else {
					this.clearOverlayFocusRestore();
					this.setFocus(restoreState.resume.target);
				}
			}
		}

		const release = isKeyRelease(data);
		if (release && this.keyboardFocus.fallback && !this.hasKeyboardCandidate((owner) => owner.wantsKeyRelease))
			return;
		resolved = this.resolveKeyboardOwner(resolved);
		if (resolved && resolved.focus !== this.keyboardFocus) return;
		const focused = this.keyboardFocus.component;
		if (!focused || (release && !focused.wantsKeyRelease)) return;
		const input = resolved ? resolved.input : focused.handleInput;
		if (input) {
			input.call(focused, data);
			// Keyboard input is latency-sensitive. Avoid the throttled timer path,
			// where even setTimeout(0) can take a full 16 ms tick on Windows.
			this.requestImmediateRender();
		}
	}

	private hasKeyboardCandidate(accepts: (owner: Component) => boolean | undefined): boolean {
		const { component, fallback } = this.keyboardFocus;
		if (component && accepts(component)) return true;
		for (let link = fallback; link; link = link.next) {
			const target = link.target.deref();
			if (!target || !this.isKeyboardChild(link, target)) break;
			if (accepts(target)) return true;
		}
		return false;
	}

	private resolveKeyboardOwner(resolved?: ResolvedKeyboardInput): ResolvedKeyboardInput | undefined {
		while (true) {
			const focus = this.keyboardFocus;
			const { component, fallback } = focus;
			if (!component) return undefined;
			if (this.isDetachedFocusTarget(component) || this.isDetachedKeyboardFallback(focus)) {
				this.setFocus(null);
				return undefined;
			}
			if (!fallback) return undefined;
			if (resolved?.focus === focus) return resolved;
			const input = component.handleInput;
			if (input || this.keyboardFocus !== focus) return { focus, input };
			const child = fallback.target.deref();
			if (!child || !this.isKeyboardChild(fallback, child)) {
				this.setFocus(null);
				return undefined;
			}
			this.setFocusInternal({ component: child, fallbackFrom: fallback, fallback: fallback.next });
			if (this.keyboardFocus.component !== child) return undefined;
		}
	}

	private isDetachedKeyboardFallback({ component, fallback, fallbackFrom }: KeyboardFocus): boolean {
		if (fallbackFrom) return !component || !this.isKeyboardChild(fallbackFrom, component);
		return !!fallback && !!component && !this.isComponentMounted(component);
	}

	private isKeyboardChild(fallback: KeyboardFallback, child: Component): boolean {
		const host = fallback.host.deref();
		if (!host || !this.isComponentMounted(host)) return false;
		const childHost = fallback.childHost ? fallback.childHost.deref() : host;
		if (!childHost || (childHost !== host && !this.containsComponent(host, childHost))) return false;
		return this.containsComponent(childHost, child) && this.isComponentMounted(child);
	}

	private consumeTerminalColorResponse(data: string): boolean {
		const query = this.pendingTerminalColorQueries[0];
		if (!query) {
			return false;
		}
		if (DEVICE_ATTRIBUTES_RESPONSE_PATTERN.test(data)) {
			this.pendingTerminalColorQueries.shift();
			this.completeTerminalColorQuery(query);
			return true;
		}

		const response = parseOscColorResponse(data);
		if (!response) {
			return false;
		}
		const { target, rgb } = response;
		const key = String(target);
		if (!query.deliver || query.replied.has(key)) {
			return true;
		}
		query.replied.add(key);
		if (target === "foreground") {
			query.foreground = rgb;
		} else if (target === "background") {
			query.background = rgb;
		} else if (target < TERMINAL_PALETTE_SIZE) {
			query.palette[target] = rgb;
		}
		if (query.replied.size === TERMINAL_COLOR_REPLY_COUNT) {
			this.completeTerminalColorQuery(query);
		}
		return true;
	}

	private terminalColorQueryResult(query: PendingTerminalColorQuery): TerminalColors {
		const palette = query.palette.every((color) => color !== undefined) ? (query.palette as RgbColor[]) : undefined;
		return { foreground: query.foreground, background: query.background, palette };
	}

	private completeTerminalColorQuery(query: PendingTerminalColorQuery): void {
		const deliver = query.deliver;
		query.deliver = undefined;
		clearTimeout(query.timer);
		deliver?.(this.terminalColorQueryResult(query));
	}

	private consumeTerminalColorSchemeReport(data: string): boolean {
		const scheme = parseTerminalColorSchemeReport(data);
		if (!scheme) {
			return false;
		}

		for (const listener of this.terminalColorSchemeListeners) {
			listener(scheme);
		}
		return true;
	}

	private consumeCellSizeResponse(data: string): boolean {
		// Response format: ESC [ 6 ; height ; width t
		const match = data.match(/^\x1b\[6;(\d+);(\d+)t$/);
		if (!match) {
			return false;
		}

		const heightPx = parseInt(match[1], 10);
		const widthPx = parseInt(match[2], 10);
		if (heightPx <= 0 || widthPx <= 0) {
			return true;
		}

		setCellDimensions({ widthPx, heightPx });
		// Invalidate all components so images re-render with correct dimensions.
		this.invalidate();
		this.requestRender();
		return true;
	}

	/**
	 * Resolve overlay layout from options.
	 * Returns { width, row, col, maxHeight } for rendering.
	 */
	private resolveOverlayLayout(
		options: OverlayOptions | undefined,
		overlayHeight: number,
		termWidth: number,
		termHeight: number,
	): { width: number; row: number; col: number; maxHeight: number | undefined } {
		const opt = options ?? {};

		// Parse margin (clamp to non-negative)
		const margin =
			typeof opt.margin === "number"
				? { top: opt.margin, right: opt.margin, bottom: opt.margin, left: opt.margin }
				: (opt.margin ?? {});
		const marginTop = Math.max(0, margin.top ?? 0);
		const marginRight = Math.max(0, margin.right ?? 0);
		const marginBottom = Math.max(0, margin.bottom ?? 0);
		const marginLeft = Math.max(0, margin.left ?? 0);

		// Available space after margins
		const availWidth = Math.max(1, termWidth - marginLeft - marginRight);
		const availHeight = Math.max(1, termHeight - marginTop - marginBottom);

		// === Resolve width ===
		let width = parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth);
		// Apply minWidth
		if (opt.minWidth !== undefined) {
			width = Math.max(width, opt.minWidth);
		}
		// Clamp to available space
		width = Math.max(1, Math.min(width, availWidth));

		// === Resolve maxHeight ===
		let maxHeight = parseSizeValue(opt.maxHeight, termHeight);
		// Clamp to available space
		if (maxHeight !== undefined) {
			maxHeight = Math.max(1, Math.min(maxHeight, availHeight));
		}

		// Effective overlay height (may be clamped by maxHeight)
		const effectiveHeight = maxHeight !== undefined ? Math.min(overlayHeight, maxHeight) : overlayHeight;

		// === Resolve position ===
		let row: number;
		let col: number;

		if (opt.row !== undefined) {
			if (typeof opt.row === "string") {
				// Percentage: 0% = top, 100% = bottom (overlay stays within bounds)
				const match = opt.row.match(/^(\d+(?:\.\d+)?)%$/);
				if (match) {
					const maxRow = Math.max(0, availHeight - effectiveHeight);
					const percent = parseFloat(match[1]) / 100;
					row = marginTop + Math.floor(maxRow * percent);
				} else {
					// Invalid format, fall back to center
					row = this.resolveAnchorRow("center", effectiveHeight, availHeight, marginTop);
				}
			} else {
				// Absolute row position
				row = opt.row;
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			row = this.resolveAnchorRow(anchor, effectiveHeight, availHeight, marginTop);
		}

		if (opt.col !== undefined) {
			if (typeof opt.col === "string") {
				// Percentage: 0% = left, 100% = right (overlay stays within bounds)
				const match = opt.col.match(/^(\d+(?:\.\d+)?)%$/);
				if (match) {
					const maxCol = Math.max(0, availWidth - width);
					const percent = parseFloat(match[1]) / 100;
					col = marginLeft + Math.floor(maxCol * percent);
				} else {
					// Invalid format, fall back to center
					col = this.resolveAnchorCol("center", width, availWidth, marginLeft);
				}
			} else {
				// Absolute column position
				col = opt.col;
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			col = this.resolveAnchorCol(anchor, width, availWidth, marginLeft);
		}

		// Apply offsets
		if (opt.offsetY !== undefined) row += opt.offsetY;
		if (opt.offsetX !== undefined) col += opt.offsetX;

		// Clamp to terminal bounds (respecting margins)
		row = Math.max(marginTop, Math.min(row, termHeight - marginBottom - effectiveHeight));
		col = Math.max(marginLeft, Math.min(col, termWidth - marginRight - width));

		return { width, row, col, maxHeight };
	}

	private resolveAnchorRow(anchor: OverlayAnchor, height: number, availHeight: number, marginTop: number): number {
		switch (anchor) {
			case "top-left":
			case "top-center":
			case "top-right":
				return marginTop;
			case "bottom-left":
			case "bottom-center":
			case "bottom-right":
				return marginTop + availHeight - height;
			case "left-center":
			case "center":
			case "right-center":
				return marginTop + Math.floor((availHeight - height) / 2);
		}
	}

	private resolveAnchorCol(anchor: OverlayAnchor, width: number, availWidth: number, marginLeft: number): number {
		switch (anchor) {
			case "top-left":
			case "left-center":
			case "bottom-left":
				return marginLeft;
			case "top-right":
			case "right-center":
			case "bottom-right":
				return marginLeft + availWidth - width;
			case "top-center":
			case "center":
			case "bottom-center":
				return marginLeft + Math.floor((availWidth - width) / 2);
		}
	}

	/** Composite all overlays into content lines (sorted by focusOrder, higher = on top). */
	protected compositeOverlays(lines: string[], termWidth: number, termHeight: number): string[] {
		if (this.overlayStack.length === 0) {
			this.renderedOverlayLayouts = [];
			return lines;
		}
		const result = [...lines];

		for (const entry of this.overlayStack) entry.bounds = undefined;

		// Pre-render all visible overlays and calculate positions
		const rendered: { entry: OverlayStackEntry; overlayLines: string[]; row: number; col: number; w: number }[] = [];
		let minLinesNeeded = result.length;

		const visibleEntries = this.overlayStack.filter((e) => this.isOverlayVisible(e));
		visibleEntries.sort((a, b) => a.focusOrder - b.focusOrder);
		for (const entry of visibleEntries) {
			const { component, options } = entry;

			// Get layout with height=0 first to determine width and maxHeight
			// (width and maxHeight don't depend on overlay height)
			const { width, maxHeight } = this.resolveOverlayLayout(options, 0, termWidth, termHeight);

			// Render component at calculated width
			let overlayLines = this.resolveFakeCursors(renderComponent(component, width));

			// Apply maxHeight if specified
			if (maxHeight !== undefined && overlayLines.length > maxHeight) {
				overlayLines = overlayLines.slice(0, maxHeight);
			}

			// Get final row/col with actual overlay height
			const { row, col } = this.resolveOverlayLayout(options, overlayLines.length, termWidth, termHeight);
			entry.bounds = { row, col, width, height: overlayLines.length };

			rendered.push({ entry, overlayLines, row, col, w: width });
			minLinesNeeded = Math.max(minLinesNeeded, row + overlayLines.length);
		}
		this.renderedOverlayLayouts = rendered.map(({ entry, row, col, w, overlayLines }) => ({
			entry,
			row,
			col,
			width: w,
			height: overlayLines.length,
		}));

		// Pad to at least terminal height so overlays have screen-relative positions.
		// Excludes maxLinesRendered: the historical high-water mark caused self-reinforcing
		// inflation that pushed content into scrollback on terminal widen.
		const workingHeight = Math.max(result.length, termHeight, minLinesNeeded);

		// Extend result with empty lines if content is too short for overlay placement or working area
		while (result.length < workingHeight) {
			result.push("");
		}

		const viewportStart = Math.max(0, workingHeight - termHeight);

		// Composite each overlay, back to front. Hiding images per overlay also hides images drawn by overlays below it.
		for (const { overlayLines, row, col, w } of rendered) {
			hideImagesUnderOverlay(result, { row, col, width: w, height: overlayLines.length }, viewportStart);
			for (let i = 0; i < overlayLines.length; i++) {
				const idx = viewportStart + row + i;
				if (idx >= 0 && idx < result.length) {
					// Defensive: truncate overlay line to declared width before compositing
					// (components should already respect width, but this ensures it)
					const truncatedOverlayLine =
						visibleWidth(overlayLines[i]) > w ? sliceByColumn(overlayLines[i], 0, w, true) : overlayLines[i];
					result[idx] = this.compositeLineAt(result[idx], truncatedOverlayLine, col, w, termWidth);
				}
			}
		}

		return result;
	}

	protected applyLineResets(lines: string[]): string[] {
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (!isImageLine(line)) lines[i] = this.prepareTextLine(line) + SEGMENT_RESET;
		}
		return lines;
	}

	/**
	 * Make a text line ready for the terminal, except for the SEGMENT_RESET that ends it: drop cursor
	 * markers and normalize it. Returns the same string when there is nothing to change.
	 */
	protected prepareTextLine(line: string): string {
		// Cursor markers are internal render metadata and must never reach terminal output.
		return normalizeTerminalOutput(line.includes(CURSOR_MARKER) ? line.replaceAll(CURSOR_MARKER, "") : line);
	}

	private compositeLineAt(
		baseLine: string,
		overlayLine: string,
		startCol: number,
		overlayWidth: number,
		totalWidth: number,
	): string {
		return compositeTuiLine(baseLine, overlayLine, startCol, overlayWidth, totalWidth);
	}

	/**
	 * Find and extract cursor position from rendered lines.
	 * Searches for CURSOR_MARKER, calculates its position, and strips it from the output.
	 * Only scans the bottom terminal height lines (visible viewport).
	 * @param lines - Rendered lines to search
	 * @param height - Terminal height (visible viewport size)
	 * @returns Cursor position { row, col } or null if no marker found
	 */
	protected extractCursorPosition(lines: string[], height: number): { row: number; col: number } | null {
		// Only scan the bottom `height` lines (visible viewport)
		const viewportTop = Math.max(0, lines.length - height);
		for (let row = lines.length - 1; row >= viewportTop; row--) {
			const line = lines[row];
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				// Calculate visual column (width of text before marker)
				const beforeMarker = line.slice(0, markerIndex);
				const col = visibleWidth(beforeMarker);

				// Strip all markers from the selected line. The first marker determines the
				// hardware cursor position; any others are stale internal sentinels.
				lines[row] = line.replaceAll(CURSOR_MARKER, "");

				return { row, col };
			}
		}
		return null;
	}

	/**
	 * Resolve fake cursor markers to reverse video. When the hardware cursor is shown, a fake cursor
	 * directly after CURSOR_MARKER is dropped because the terminal cursor is drawn there. Fake cursors
	 * of components without focus have no CURSOR_MARKER and stay visible.
	 */
	protected resolveFakeCursors(lines: readonly string[]): string[] {
		return lines.map((line) => this.resolveFakeCursor(line));
	}

	/** Resolve the fake cursor markers of one line; see resolveFakeCursors(). */
	protected resolveFakeCursor(line: string): string {
		if (!line.includes(FAKE_CURSOR_START)) return line;
		const resolved = this.showHardwareCursor ? line.replace(FOCUSED_FAKE_CURSOR, "$1$2") : line;
		return resolved.replaceAll(FAKE_CURSOR_START, "\x1b[7m").replaceAll(FAKE_CURSOR_END, "\x1b[27m");
	}

	/**
	 * Query the terminal's theme colors: the default foreground (OSC 10), the default background
	 * (OSC 11), and ANSI colors 0-15 (OSC 4), followed by a DA1 request that marks the end of the
	 * replies. Resolves when the DA1 reply or all color replies arrive, or when the timeout expires.
	 * Colors the terminal did not report are undefined; the palette is only set when all 16 arrived.
	 * @param timeoutMs Query timeout in milliseconds, for terminals that do not answer DA1 either.
	 * @param onLateReply Receives the replies if the query completes after the timeout, e.g. over slow links.
	 */
	queryTerminalColors({
		timeoutMs,
		onLateReply,
	}: {
		timeoutMs: number;
		onLateReply?: (colors: TerminalColors) => void;
	}): Promise<TerminalColors> {
		return new Promise((resolve) => {
			const query: PendingTerminalColorQuery = {
				palette: Array.from({ length: TERMINAL_PALETTE_SIZE }, () => undefined),
				replied: new Set(),
				deliver: resolve,
				timer: undefined,
			};
			// Resolve with the replies so far, and keep collecting late replies for `onLateReply`.
			query.timer = setTimeout(() => {
				query.deliver = onLateReply;
				resolve(this.terminalColorQueryResult(query));
			}, timeoutMs);
			this.pendingTerminalColorQueries.push(query);
			this.terminal.write(TERMINAL_COLOR_QUERY);
		});
	}
}
