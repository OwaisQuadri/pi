import type { AltScreenSearchIndex } from "../alt-screen-search.ts";
import {
	type ChildLines,
	type ChildLinesAnchor,
	type ChildLinesCell,
	type Component,
	Container,
	dispatchMouseEvent,
	dispatchMouseToChildLines,
	getRenderedChildLines,
	getRenderedHosts,
	isPlainContainer,
	PRESERVES_CHILD_LAYOUT,
	renderChildLines,
	SELECTION_ROWS,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	tableCellColumns,
	VERTICAL_REGIONS,
} from "../tui.ts";
import { Box } from "./box.ts";
import { MouseRegion } from "./mouse-region.ts";
import { Stack } from "./stack.ts";

const RELEASE_PAGE = Symbol("releasePage");
const pageOwners = new WeakMap<ScrollPage, WeakRef<PagedDocument>>();
const pageTargets = new WeakSet<Component>();
const mountedTargets = new WeakMap<ScrollPage, WeakSet<Component>>();
const privateDelegates = new WeakMap<
	Component,
	{ mount: WeakRef<WeakSet<Component>>; host: WeakRef<Component>; childHost?: WeakRef<Component> }
>();

export function isPageTarget(component: Component): boolean {
	return pageTargets.has(component);
}

export function containsInputTarget(root: Component, target: Component, height?: number): boolean {
	return containsTarget(root, target, height, "input");
}

export function containsTarget(
	root: Component,
	target: Component,
	height = Number.POSITIVE_INFINITY,
	scope: "structure" | "input" = "structure",
): boolean {
	if (root === target) return true;
	if (root instanceof ScrollPage) return root.containsTarget(target);
	if (root instanceof PagedDocument) return root.containsTarget(target, height);
	if (root instanceof MouseRegion) return containsTarget(root.child, target, height, scope);
	const hosts = scope === "input" ? getRenderedHosts(root) : undefined;
	if (hosts) {
		const isInHost = hosts.some(({ host, y }) => {
			const component = host.deref();
			return !!component && y < height && containsInputTarget(component, target, height - y);
		});
		if (isInHost || hosts[0].isWhole) return isInHost;
	}
	let regions = root instanceof Stack ? root.childRegions : root[VERTICAL_REGIONS]?.(height);
	const container =
		root instanceof Stack ||
		root instanceof Box ||
		(root[PRESERVES_CHILD_LAYOUT] && root instanceof Container) ||
		isPlainContainer(root)
			? root
			: undefined;
	if (!regions && container) regions = getRenderedChildLines(container)?.regions(0);
	if (regions) {
		return regions.some(({ component, height: childHeight, y }) => {
			const visibleHeight = Math.min(childHeight, height - y);
			if (visibleHeight <= 0 || !containsTarget(component, target, visibleHeight, scope)) return false;
			return !container || ownsChild(container.children, component, target);
		});
	}
	if (root instanceof Container || root instanceof Box) {
		return root.children.some((child) => containsTarget(child, target, undefined, scope));
	}
	return false;
}

/** Whether `target` is in a child added since its parent was painted. Such a child has no region until the next paint. */
export function containsPendingTarget(root: Component, target: Component): boolean {
	if (root instanceof ScrollPage || root instanceof PagedDocument) return root.containsPendingTarget(target);
	if (root instanceof MouseRegion) return containsPendingTarget(root.child, target);
	const hosts = getRenderedHosts(root);
	const isInHost = hosts?.some(({ host }) => {
		const component = host.deref();
		return !!component && containsPendingTarget(component, target);
	});
	if (isInHost) return true;
	const regions =
		root instanceof Stack
			? root.childRegions
			: (getRenderedChildLines(root)?.regions(0) ?? root[VERTICAL_REGIONS]?.(0));
	if (hosts?.[0].isWhole || !(root instanceof Container || root instanceof Box)) return false;
	const painted = regions && new Set(regions.map(({ component }) => component));
	return root.children.some((child) => {
		if (painted && !painted.has(child)) {
			if (root instanceof Stack && root.hasVisibilityOption(child)) return false;
			if (containsInputTarget(child, target)) return true;
		}
		return containsPendingTarget(child, target);
	});
}

function ownsChild(children: readonly Component[], component: Component, target: Component): boolean {
	return (
		children.includes(component) ||
		(component instanceof MouseRegion &&
			component !== target &&
			children.some((child) => child instanceof MouseRegion && child.child === component.child))
	);
}

function trackInputTargets(component: Component, targets?: WeakSet<Component>): void {
	if ("handleInput" in component) pageTargets.add(component);
	targets?.add(component);
	if (component instanceof MouseRegion) {
		trackInputTargets(component.child, targets);
		return;
	}
	const hosts = getRenderedHosts(component);
	for (const { host } of hosts ?? []) {
		const hosted = host.deref();
		if (hosted) trackInputTargets(hosted, targets);
	}
	if (!hosts?.[0].isWhole && (component instanceof Container || component instanceof Box)) {
		for (const child of component.children) trackInputTargets(child, targets);
	}
}

export class ScrollPage implements Component {
	readonly estimatedHeight: number;
	private readonly create: () => Container;
	private content?: Container;
	private delegatedChildren?: WeakSet<Component>;

	constructor(estimatedHeight: number, create: () => Container) {
		this.estimatedHeight = Number.isFinite(estimatedHeight) ? Math.max(1, Math.floor(estimatedHeight)) : 1;
		this.create = create;
	}

	getItemKey?(childIndex: number): string | undefined;
	mayContainItemKey?(key: string): boolean;

	get children(): readonly Component[] {
		return this.content?.children ?? [];
	}

	get isMounted(): boolean {
		return this.content !== undefined;
	}

	containsTarget(target: Component): boolean {
		if (!this.content) return false;
		const mounted = mountedTargets.get(this);
		if (!mounted?.has(target)) {
			if (this.delegatedChildren?.has(target)) return this.content.children.includes(target);
			const delegate = privateDelegates.get(target);
			if (mounted && delegate?.mount.deref() === mounted) {
				const host = delegate.host.deref();
				if (!host || !containsInputTarget(this.content, host)) return false;
				if (!delegate.childHost) return true;
				const childHost = delegate.childHost.deref();
				return !!childHost && containsInputTarget(host, childHost) && containsInputTarget(childHost, target);
			}
		}
		return containsInputTarget(this.content, target);
	}

	containsPendingTarget(target: Component): boolean {
		return this.content !== undefined && containsPendingTarget(this.content, target);
	}

	private trackMouseComponent(component: Component, forwardingHosts?: readonly Component[]): void {
		pageTargets.add(component);
		privateDelegates.delete(component);
		this.delegatedChildren?.delete(component);
		if (!this.content) return;
		const mounted = mountedTargets.get(this);
		if (mounted?.has(component) || containsInputTarget(this.content, component)) return;
		if (this.content.children.includes(component)) {
			this.delegatedChildren ??= new WeakSet();
			this.delegatedChildren.add(component);
		} else if (mounted && forwardingHosts) {
			const index = forwardingHosts.findIndex((candidate) => mounted.has(candidate));
			if (index < 0) return;
			const childHost = forwardingHosts[index - 1];
			privateDelegates.set(component, {
				mount: new WeakRef(mounted),
				host: new WeakRef(forwardingHosts[index]),
				childHost: childHost && new WeakRef(childHost),
			});
		}
	}

	trackMouseTarget(result: TuiMouseDispatchResult): void {
		this.trackMouseComponent(result.target.component, result.forwardingHosts);
		if (result.focusTarget && result.focusTarget !== result.target.component) {
			this.trackMouseComponent(result.focusTarget, result.forwardingHosts);
		}
	}

	mount(): Container {
		if (!this.content) {
			const content = this.create();
			if (this.getItemKey && !isPlainContainer(content)) {
				throw new Error("A keyed ScrollPage factory must return a plain Container");
			}
			this.content = content;
		}
		return this.content;
	}

	unmount(): void {
		if (this.content) {
			pageOwners.get(this)?.deref()?.[RELEASE_PAGE](this, this.content);
			pageOwners.delete(this);
			trackInputTargets(this.content);
			mountedTargets.delete(this);
		}
		this.delegatedChildren = undefined;
		this.content = undefined;
	}

	invalidate(): void {
		this.content?.invalidate();
	}

	render(width: number): readonly string[] {
		const wasMounted = this.content !== undefined;
		try {
			return this.mount().render(width);
		} finally {
			if (!wasMounted) this.unmount();
		}
	}
}

interface InputOwner {
	readonly active?: Component;
}

interface PageHeight {
	estimate: number | undefined;
	height: number;
}

interface Page extends PageHeight {
	source: ScrollPage | readonly Component[];
	top: number;
	emptyGeneration?: number;
	output?: ChildLines;
	mount?: WeakSet<Component>;
}

interface Position {
	index: number;
	row: number;
}

type MarkerUse = "viewport" | "highlight" | "temporary";

export interface PageMarker extends Position {
	col?: number;
	anchor: Omit<ChildLinesAnchor, "component">;
	leaf: WeakRef<Component>;
	displayedChildren?: WeakSet<Component>;
	item:
		| { kind: "page"; source: WeakRef<ScrollPage>; root: WeakRef<Component>; key?: string }
		| { kind: "ordinary"; source: WeakRef<Component>; occurrence: number; key?: string }
		| { kind: "relocating"; source: WeakRef<ScrollPage>; key: string }
		| { kind: "removed" };
}

export interface SelectionColumnRows {
	start: number;
	end: number;
	lineAt(row: number): string;
	anchorAt(row: number, cell: ChildLinesCell): PageMarker | undefined;
}

export function selectionColumnBreak(marker: PageMarker, side: "before" | "after") {
	const { place } = marker.anchor;
	if (place.kind === "text" || place.kind === "blank") return undefined;
	const { column, origin = 0, row } = place.resolved;
	if (place.tableCell) {
		const metadata = marker.leaf.deref()?.[SELECTION_ROWS]?.get(row);
		const index = place.tableCell.column - (metadata?.tableSeparatorsBefore ?? 0);
		const separator = metadata?.generatedSeparatorColumns?.[side === "before" ? index - 1 : index];
		if (separator !== undefined) return { col: origin + separator, width: 1 };
	}
	if (column) return { col: side === "before" ? column.x : column.x + column.width, width: 0 };
	return undefined;
}

function sharedPathLength(from: readonly number[], to: readonly number[]): number {
	let shared = 0;
	while (shared < from.length && from[shared] === to[shared]) shared++;
	return shared;
}

export function selectionCrossesColumns(start: PageMarker, end: PageMarker): boolean {
	if (start.index !== end.index) return false;
	const first = start.anchor.place;
	const last = end.anchor.place;
	if (first.kind === "text" || first.kind === "blank" || last.kind === "text" || last.kind === "blank") {
		return false;
	}
	const from = start.anchor.path;
	const to = end.anchor.path;
	const column = first.resolved.column;
	if (column && last.resolved.column && column.x !== last.resolved.column.x) {
		return start.row === end.row || sharedPathLength(from, to) === from.length - column.descendants - 1;
	}
	return (
		first.tableCell !== undefined &&
		first.tableCell.row === last.tableCell?.row &&
		(first.tableCell.column !== last.tableCell.column || (last.kind === "prefix" && start.row !== end.row)) &&
		from.length === to.length &&
		sharedPathLength(from, to) === from.length
	);
}

export function selectionSourceColumns(start: PageMarker, end: PageMarker, rowOffset: number) {
	if (start.index !== end.index) return undefined;
	const first = start.anchor.place;
	const last = end.anchor.place;
	if (first.kind === "text" || first.kind === "blank" || last.kind === "text" || last.kind === "blank") {
		return undefined;
	}
	const { column, origin = 0 } = first.resolved;
	const rows = start.leaf.deref()?.[SELECTION_ROWS];
	if (!column && !first.tableCell && !rows) return undefined;
	const from = start.anchor.path;
	const to = end.anchor.path;
	const shared = sharedPathLength(from, to);
	const bounds =
		column && shared >= from.length - column.descendants
			? { start: column.x, end: column.x + column.width }
			: undefined;
	if (shared !== from.length || shared !== to.length || last.kind !== "cell") return bounds;
	const row = rows?.get(first.resolved.row + rowOffset);
	const cell = first.tableCell;
	if (cell && cell.row === last.tableCell?.row && cell.column === last.tableCell.column) {
		const index = cell.column - (row?.tableSeparatorsBefore ?? 0);
		const span = row && tableCellColumns(row, index, origin);
		if (!span) return { start: 0, end: 0 };
		if (!rowOffset && first.kind === "prefix") span.start = start.col ?? span.start;
		if (bounds) span.end = Math.min(span.end, bounds.end);
		return span;
	}
	if (
		row?.quoteContentStart &&
		rows?.get(first.resolved.row)?.quoteContentStart &&
		rows.get(last.resolved.row)?.quoteContentStart
	) {
		return {
			start: rowOffset ? origin + row.quoteContentStart : (bounds?.start ?? 0),
			end: bounds?.end ?? Number.POSITIVE_INFINITY,
		};
	}
	return bounds;
}

function stackRows(output: ChildLines, row: number, start = 0): { start: number; end: number } | undefined {
	for (const entry of output.entries) {
		const height = entry.kind === "nested" ? entry.childLines.height : entry.lines.length;
		if (row < start + height) {
			if (entry.kind === "columns") return { start, end: start + height - 1 };
			if (entry.kind === "nested") return stackRows(entry.childLines, row, start);
			return undefined;
		}
		start += height;
	}
	return undefined;
}

function columnRows(output: ChildLines, marker: PageMarker) {
	const { place } = marker.anchor;
	if (place.kind === "text" || place.kind === "blank") return undefined;
	if (place.resolved.column) return stackRows(output, marker.row);
	if (!place.tableCell) return undefined;
	const rows = marker.leaf.deref()?.[SELECTION_ROWS];
	const { row, lines } = place.resolved;
	const height = lines.deref()?.length ?? 0;
	let first = row;
	let last = row;
	while (first > 0 && rows?.get(first - 1)?.generatedSeparatorColumns) first--;
	while (last + 1 < height && rows?.get(last + 1)?.generatedSeparatorColumns) last++;
	return { start: marker.row - row + first, end: marker.row - row + last };
}

function displayedChildren({ parent }: PageMarker["anchor"]): WeakSet<Component> {
	const displayed = new WeakSet<Component>();
	for (const { component } of parent ?? []) {
		const host = component.deref();
		if (!(host instanceof Container || host instanceof Box)) continue;
		for (const child of host.children) displayed.add(child);
	}
	return displayed;
}

function placeInRebuiltRow(
	output: ChildLines,
	place: PageMarker["anchor"],
	leaf: Component,
): PageMarker["anchor"] | undefined {
	if (!place.parent) return undefined;
	const parent = place.parent.slice();
	let current = output;
	for (let depth = 0; depth < parent.length; depth++) {
		const index = place.path[depth];
		const entry = current.entries[index];
		if (entry?.kind !== "nested") return undefined;
		const component = current.children[index];
		const occurrence = current.children.slice(0, index).filter((child) => child === component).length;
		parent[depth] = { component: new WeakRef(component), occurrence };
		current = entry.childLines;
		const saved = depth + 1 < parent.length ? parent[depth + 1].component.deref() : leaf;
		if (saved && current.children.includes(saved)) return { ...place, parent };
	}
	return undefined;
}

function leadsToDisplayedSibling(
	{ displayedChildren: displayed, anchor, leaf }: PageMarker,
	found: { component: Component; parent?: PageMarker["anchor"]["parent"] },
): boolean {
	if (!displayed) return false;
	if (found.component !== leaf.deref() && displayed.has(found.component)) return true;
	return !!found.parent?.some(({ component }, depth) => {
		const host = component.deref();
		return !!host && host !== anchor.parent?.[depth]?.component.deref() && displayed.has(host);
	});
}

function keyedSlot(source: ScrollPage, key: string, index: number): number {
	if (index < source.children.length && source.getItemKey?.(index) === key) return index;
	return source.children.findIndex((_, i) => source.getItemKey?.(i) === key);
}

export class PagedDocument extends Container {
	private readonly header: readonly Component[];
	private readonly body: Container;
	private pages: Page[] = [];
	private width = 0;
	private lastChildren: readonly Component[] = [];
	private topMarker?: PageMarker;
	private resizeMarker?: { width: number; marker: PageMarker };
	private lastTop = 0;
	private fullOutput?: ChildLines;
	private height = 0;
	private revision = 0;
	private generation = 0;
	private firstChangedHeight?: number;
	private savedHeights?: PageHeight[];
	private search?: WeakRef<AltScreenSearchIndex>;
	private readonly owner = new WeakRef(this);
	private readonly mounted = new Map<ScrollPage, number>();
	private painted?: WeakSet<ScrollPage>;
	private inputTransfers?: WeakMap<Component, { owner: InputOwner; destination: ScrollPage }>;
	private jump?: (PageMarker & { atEnd?: boolean; prompt?: { pattern: RegExp; pageHeight: number } }) | "end";
	readonly selectionMarkers = new Set<PageMarker>();
	private readonly replaced = new Set<ScrollPage>();

	constructor(header: readonly Component[], body: Container) {
		super();
		this.header = header;
		this.body = body;
		this.children = [...header, body];
	}

	getItemKey?(component: Component): string | undefined;

	get renderedChildren(): ChildLines | undefined {
		return this.fullOutput;
	}

	transferInputUntilLayout(owner: InputOwner, destination: ScrollPage): void {
		if (!owner.active) return;
		this.inputTransfers ??= new WeakMap();
		this.inputTransfers.set(owner.active, { owner, destination });
	}

	private isInputTransferred(row: Component): boolean {
		const transfer = this.inputTransfers?.get(row);
		return transfer?.owner.active === row && this.body.children.includes(transfer.destination);
	}

	containsTarget(target: Component, height: number): boolean {
		const inGroup = (output: ChildLines, top: number) =>
			output.regions(top).some(({ component, y, height: childHeight }) => {
				const visibleHeight = Math.min(childHeight, height - y);
				if (visibleHeight <= 0 || !containsInputTarget(component, target, visibleHeight)) return false;
				return (
					this.header.includes(component) ||
					ownsChild(this.body.children, component, target) ||
					this.isInputTransferred(component)
				);
			});
		if (this.fullOutput) return inGroup(this.fullOutput, 0);
		return this.pages.some(({ source, output, top }) => {
			if (!output?.height || top >= height) return false;
			if (!(source instanceof ScrollPage)) return inGroup(output, top);
			if (!containsInputTarget(source, target)) return false;
			if (this.body.children.includes(source)) return true;
			return source.children.some((row) => this.isInputTransferred(row) && containsInputTarget(row, target));
		});
	}

	containsPendingTarget(target: Component): boolean {
		if (!this.pages.length && !this.fullOutput) return false;
		const painted = this.fullOutput?.children ?? this.lastChildren;
		return (
			this.header.some((child) => containsPendingTarget(child, target)) ||
			this.body.children.some(
				(child) =>
					(containsInputTarget(child, target) && !painted.includes(child)) || containsPendingTarget(child, target),
			)
		);
	}

	override invalidate(): void {
		super.invalidate();
		this.invalidateSearch();
	}

	invalidateSearch(): void {
		this.revision++;
		this.generation++;
	}

	resetLayout(): void {
		this.inputTransfers = undefined;
		if (this.pages.length) this.savedHeights = this.pages.map(({ estimate, height }) => ({ estimate, height }));
		this.pages = [];
		this.lastChildren = [];
		this.fullOutput = undefined;
		this.mounted.clear();
		this.height = 0;
		this.firstChangedHeight = undefined;
		this.search = undefined;
		this.invalidateSearch();
	}

	override render(width: number): readonly string[] {
		const children = [...this.header, ...this.body.children];
		const output = renderChildLines(children, width, this.fullOutput);
		this.fullOutput = this.pages.length ? undefined : output;
		return output.joinLines();
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (!this.pages.length) return this.fullOutput && this.dispatchOrdinaryMouse(this.fullOutput, event);
		const { index, row } = this.position(event.y);
		const { source, output, mount } = this.pages[index];
		if (!output) return undefined;
		const local = { ...event, y: row, height: output.height };
		if (!(source instanceof ScrollPage)) return this.dispatchOrdinaryMouse(output, local);
		if (!this.isPaintedMount(source, mount)) return undefined;
		const result = dispatchMouseToChildLines(output, local);
		if (result && (result.focus || result.capture || event.type === "press")) source.trackMouseTarget(result);
		return result;
	}

	private dispatchOrdinaryMouse(output: ChildLines, event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const region = output.regions(0).find(({ y, height }) => event.y >= y && event.y < y + height);
		if (!region) return undefined;
		const { component, y, height } = region;
		if (!this.header.includes(component) && !this.body.children.includes(component)) return undefined;
		return dispatchMouseEvent(component, { ...event, y: event.y - y, height });
	}

	private trackMount(source: ScrollPage, index: number): void {
		this.mounted.set(source, index);
		pageOwners.set(source, this.owner);
	}

	private syncPages(): void {
		const children = this.body.children;
		if (
			!this.savedHeights &&
			children.length === this.lastChildren.length &&
			children.every((child, i) => child === this.lastChildren[i])
		)
			return;
		this.lastChildren = children.slice();
		const previous = this.pages;
		const history = new Map<ScrollPage, number>();
		for (const [index, page] of previous.entries()) {
			if (page.source instanceof ScrollPage) history.set(page.source, index);
		}
		const pages: Page[] = [];
		this.mounted.clear();
		const addGroup = (source: Component[]) => {
			const old = previous[pages.length];
			if (old && !(old.source instanceof ScrollPage) && old.source.every((child, i) => child === source[i])) {
				old.source = source;
				pages.push(old);
			} else {
				const output = pages.length === 0 ? this.fullOutput : undefined;
				pages.push({ source, estimate: undefined, height: output?.height ?? 0, top: 0, output });
			}
		};
		let start = 0;
		for (let i = 0; i < children.length; i++) {
			const source = children[i];
			if (!(source instanceof ScrollPage)) continue;
			if (start < i || start === 0) {
				const group = children.slice(start, i);
				if (start === 0) group.unshift(...this.header);
				addGroup(group);
			}
			const index = history.get(source);
			history.delete(source);
			if (source.isMounted) this.trackMount(source, pages.length);
			if (index === undefined) {
				pages.push({ source, estimate: source.estimatedHeight, height: source.estimatedHeight, top: 0 });
			} else pages.push(previous[index]);
			start = i + 1;
		}
		if (pages.length) addGroup(children.slice(start));
		else this.fullOutput = undefined;
		for (const [source, index] of history) {
			const output = previous[index].output;
			if (!output) continue;
			this.validatePage(source, index, output.children[0]);
			pageOwners.delete(source);
			this.replaced.add(source);
		}
		this.pages = pages;
		const saved = this.savedHeights ?? (history.size ? previous : undefined);
		this.savedHeights = undefined;
		if (saved) {
			for (const [i, page] of this.pages.entries()) {
				if (!saved[i] || page.estimate !== saved[i].estimate) break;
				if (!page.output) page.height = saved[i].height;
			}
		}
		this.updateTops();
		this.revision++;
	}

	private position(row: number): Position {
		let low = 0;
		let high = this.pages.length - 1;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (this.pages[middle + 1].top <= row) low = middle + 1;
			else high = middle;
		}
		return { index: low, row: row - this.pages[low].top };
	}

	/** Where a scroll to `top` starts: 0 is always page 0, whose stored height may be a stale zero. */
	private startAt(top: number): Position {
		return top === 0 ? { index: 0, row: 0 } : this.position(top);
	}

	private updateTops(): void {
		let top = 0;
		for (const page of this.pages) {
			page.top = top;
			top += page.height;
		}
		this.height = top;
		this.firstChangedHeight = undefined;
	}

	private measuredTop(position: Position): number {
		const first = Math.min(position.index, this.firstChangedHeight ?? position.index);
		let top = this.pages[first].top + position.row;
		for (let i = first; i < position.index; i++) top += this.pages[i].height;
		return top;
	}

	private isPaintedMount(source: ScrollPage, mount: Page["mount"]): boolean {
		if (!this.painted?.has(source) || !mount || mount !== mountedTargets.get(source)) return false;
		return this.body.children.includes(source);
	}

	anchorRow(row: number, cell?: ChildLinesCell): PageMarker | undefined {
		if (!this.pages.length) return this.fullOutput && this.markerAt(0, row, this.fullOutput, cell);
		const { index, row: localRow } = this.position(row);
		if (cell) {
			const { source, output, mount } = this.pages[index];
			if (source instanceof ScrollPage && !this.isPaintedMount(source, mount)) return undefined;
			return output && this.markerAt(index, localRow, output, cell);
		}
		return this.withOutput(index, (output) => this.markerAt(index, localRow, output));
	}

	private markerAt(
		index: number,
		row: number,
		output: ChildLines,
		cell?: ChildLinesCell,
		resizeAnchor?: ChildLinesAnchor,
	): PageMarker | undefined {
		const found = resizeAnchor ?? output.anchorAt(row, cell);
		if (!found) return undefined;
		const { component, ...anchor } = found;
		const source = this.pages[index]?.source;
		let item: PageMarker["item"];
		if (source instanceof ScrollPage) {
			item = {
				kind: "page",
				source: new WeakRef(source),
				root: new WeakRef(output.children[0]),
				key: source.getItemKey?.(anchor.path[1]),
			};
			if (item.key !== undefined) {
				anchor.path = anchor.path.slice(1);
				anchor.parent = anchor.parent?.slice(1);
			}
		} else {
			const child = output.children[anchor.path[0]];
			if (cell && !this.header.includes(child) && !this.body.children.includes(child)) return undefined;
			let occurrence = 0;
			for (const position of this.ordinaryPositions({ component: child }, { index, children: output.children })) {
				if (position.index === index && position.child === anchor.path[0]) break;
				occurrence++;
			}
			item = {
				kind: "ordinary",
				source: new WeakRef(child),
				occurrence,
				key: this.getItemKey?.(child),
			};
		}
		return {
			index,
			row,
			col: cell?.col,
			anchor,
			item,
			leaf: new WeakRef(component),
			displayedChildren: cell && displayedChildren(anchor),
		};
	}

	private *ordinaryPositions(
		{ component, key }: { component?: Component; key?: string },
		origin?: { index: number; children: readonly Component[] },
	) {
		for (let index = 0; index < Math.max(1, this.pages.length); index++) {
			const group =
				origin?.index === index ? origin.children : (this.pages[index]?.source ?? this.fullOutput?.children);
			if (!group || group instanceof ScrollPage) continue;
			for (let child = 0; child < group.length; child++) {
				if (key === undefined ? group[child] === component : this.getItemKey?.(group[child]) === key) {
					yield { index, child };
				}
			}
		}
	}

	private resolve(marker: PageMarker, use: MarkerUse): Position | undefined {
		const { item, index } = marker;
		if (item.kind === "removed") return undefined;
		const previous = item.source.deref();
		const page = this.pages[index];
		if (item.kind === "page" && page?.source instanceof ScrollPage && page.source === previous) {
			if (use === "highlight" && !page.output && !this.mounted.has(page.source) && page.height > 0) return marker;
			const resolved = this.resolveAt(marker, index, use);
			if (resolved || item.key === undefined) return resolved;
		}
		if (item.kind === "ordinary" && previous) item.key ??= this.getItemKey?.(previous);
		const { key } = item;
		if (item.kind === "ordinary" || (key !== undefined && this.getItemKey)) {
			let skip = item.kind === "ordinary" && key === undefined ? item.occurrence : 0;
			for (const position of this.ordinaryPositions({ component: previous, key })) {
				if (skip-- > 0) continue;
				return this.resolveAt(marker, position.index, use, position.child);
			}
		}
		for (const [candidate, { source }] of this.pages.entries()) {
			if (!(source instanceof ScrollPage)) continue;
			if (source === previous && index === candidate) continue;
			if (source !== previous) {
				if (key === undefined || !source.getItemKey || source.mayContainItemKey?.(key) === false) continue;
			}
			const resolved = this.resolveAt(marker, candidate, use);
			if (resolved) return resolved;
		}
		return undefined;
	}

	private resolveAt(marker: PageMarker, index: number, use: MarkerUse, child?: number): Position | undefined {
		const page = this.pages[index];
		const read = (output: ChildLines) => {
			const row = this.localRow(marker, index, output, child);
			const prompt = this.jump === marker ? this.jump.prompt : undefined;
			if (row !== undefined && prompt) {
				if (output.joinLines()[row].search(prompt.pattern) < 0) return undefined;
				prompt.pageHeight = output.height;
			}
			return row;
		};
		if (page && this.isConfirmedEmpty(page)) return undefined;
		const isCold = page && !page.output && use === "viewport";
		if (isCold && !this.load(index)) return undefined;
		const row = page ? this.withOutput(index, read) : this.fullOutput && read(this.fullOutput);
		if (row !== undefined) return { index, row };
		if (isCold) this.evict(index);
		return undefined;
	}

	private localRow(
		marker: PageMarker,
		index: number,
		output: ChildLines,
		child?: number,
		source = this.pages[index]?.source,
	): number | undefined {
		const { item, anchor } = marker;
		if (item.kind === "removed") return undefined;
		const { key } = item;
		let path = anchor.path;
		let next = item;
		if (source instanceof ScrollPage) {
			const root = output.children[0];
			if (key !== undefined) {
				const entry = output.entries[0];
				if (entry.kind !== "nested") return undefined;
				output = entry.childLines;
				const slot = keyedSlot(source, key, path[0]);
				if (slot < 0) return undefined;
				if (slot !== path[0]) path = [slot, ...path.slice(1)];
			} else if (item.kind !== "page" || item.source.deref() !== source) return undefined;
			if (item.kind !== "page" || item.root.deref() !== root || item.source.deref() !== source) {
				next = { kind: "page", source: new WeakRef(source), root: new WeakRef(root), key };
			}
		} else {
			if (child === undefined) return undefined;
			const component = output.children[child];
			if (child !== path[0]) path = [child, ...path.slice(1)];
			if (item.kind !== "ordinary" || item.source.deref() !== component) {
				if (key === undefined) return undefined;
				next = { kind: "ordinary", source: new WeakRef(component), occurrence: 0, key };
			}
		}
		const isLeafRequired =
			key === undefined ? item === next : anchor.parent?.[0]?.component.deref() === output.children[path[0]];
		const leaf = marker.leaf.deref();
		if (isLeafRequired && !leaf) return undefined;
		let place = path === anchor.path ? anchor : { ...anchor, path };
		const rebuilt =
			!isLeafRequired && leaf && marker.displayedChildren ? placeInRebuiltRow(output, place, leaf) : undefined;
		let position = rebuilt && output.positionOfPlace(rebuilt, leaf);
		if (rebuilt && position) place = rebuilt;
		else {
			position = output.positionOfPlace(place, isLeafRequired ? leaf : undefined);
			if (!position || (!isLeafRequired && leadsToDisplayedSibling(marker, position))) return undefined;
		}
		marker.item = next;
		marker.anchor = position.path ? { ...place, path: position.path, parent: position.parent } : place;
		if (position.component !== leaf) marker.leaf = new WeakRef(position.component);
		marker.index = index;
		marker.row = position.row;
		if (position.col !== undefined) marker.col = position.col;
		return position.row;
	}

	resolveRow(marker: PageMarker): number | undefined {
		const position = this.resolve(marker, "highlight");
		if (!position || !this.pages.length) return position?.row;
		const page = this.pages[position.index];
		return page.top + Math.min(position.row, Math.max(0, page.height - 1));
	}

	private validatePage(source: ScrollPage, index: number | undefined, content: Component, output?: ChildLines): void {
		const releasing = !output;
		for (const marker of [this.jump, this.topMarker, this.resizeMarker?.marker, ...this.selectionMarkers]) {
			if (!marker || marker === "end") continue;
			const { item } = marker;
			if (item.kind !== "page" || item.source.deref() !== source) continue;
			if (releasing && item.root.deref() !== content && !this.selectionMarkers.has(marker)) continue;
			if (item.key !== undefined) {
				const slot = keyedSlot(source, item.key, marker.anchor.path[0]);
				if (slot < 0) {
					marker.item = { kind: "relocating", source: item.source, key: item.key };
					continue;
				}
				if (marker.anchor.parent?.[0]?.component.deref() !== source.children[slot]) continue;
			}
			output ??= this.renderPage([content], index === undefined ? undefined : this.pages[index].output);
			if (this.localRow(marker, index ?? marker.index, output, undefined, source) === undefined) {
				marker.item = { kind: "removed" };
			} else if (releasing && marker.displayedChildren) {
				marker.displayedChildren = displayedChildren(marker.anchor);
			}
		}
	}

	private resolveSelectionsBeforeRelease(): void {
		try {
			for (const marker of this.selectionMarkers) {
				if (!this.resolve(marker, "highlight")) marker.item = { kind: "removed" };
			}
		} finally {
			for (const page of this.replaced) page.unmount();
			this.replaced.clear();
		}
	}

	private renderPage(children: readonly Component[], previous?: ChildLines): ChildLines {
		const output = renderChildLines(children, this.width, previous);
		if (previous && previous !== output) this.revision++;
		return output;
	}

	private measure(index: number): ChildLines {
		const page = this.pages[index];
		const children = page.source instanceof ScrollPage ? [page.source.mount()] : page.source;
		const output = this.renderPage(children, page.output);
		if (page.source instanceof ScrollPage && page.output !== output) {
			this.validatePage(page.source, index, children[0], output);
		}
		if (page.height !== output.height) {
			this.firstChangedHeight = Math.min(this.firstChangedHeight ?? index, index);
			page.height = output.height;
		}
		page.output = output;
		if (page.source instanceof ScrollPage) {
			if (!this.mounted.has(page.source)) this.trackMount(page.source, index);
			if (output.height) {
				const content = output.children[0];
				let targets = mountedTargets.get(page.source);
				if (!targets) {
					targets = new WeakSet();
					mountedTargets.set(page.source, targets);
				}
				page.mount = targets;
				trackInputTargets(content, targets);
			} else {
				page.emptyGeneration = this.generation;
				this.evict(index);
			}
		}
		return output;
	}

	private evict(index: number): void {
		const page = this.pages[index];
		if (!(page.source instanceof ScrollPage) || this.painted?.has(page.source) || !page.source.isMounted) return;
		page.source.unmount();
	}

	[RELEASE_PAGE](source: ScrollPage, content: Container): void {
		const index = this.mounted.get(source);
		this.validatePage(source, index, content);
		this.painted?.delete(source);
		if (index === undefined) return;
		const page = this.pages[index];
		page.output = undefined;
		page.mount = undefined;
		this.mounted.delete(source);
	}

	takeOrdinaryPosition(): { row: number; anchor: ChildLinesAnchor } | "end" | undefined {
		const { jump, topMarker } = this;
		this.topMarker = undefined;
		try {
			if (jump === "end") return jump;
			for (const marker of [jump, topMarker]) {
				if (!marker || !this.resolve(marker, "viewport")) continue;
				const component = marker.leaf.deref();
				if (component) return { row: marker.row, anchor: { ...marker.anchor, component } };
			}
			return undefined;
		} finally {
			this.jump = undefined;
			this.resolveSelectionsBeforeRelease();
		}
	}

	layout(
		width: number,
		viewport: number,
		top: number,
		isFollowing: boolean,
		isReusable: boolean,
		previousContent?: ChildLines,
		resizeAnchor?: ChildLinesAnchor,
	): { height: number; top: number; isResized: boolean } | undefined {
		this.painted = undefined;
		if (this.inputTransfers) {
			this.inputTransfers = undefined;
			isReusable = false;
		}
		const wasPaged = this.pages.length > 0 || this.savedHeights !== undefined;
		const isResized = this.savedHeights !== undefined || width !== (previousContent?.width ?? this.width);
		if (!isReusable || !this.lastChildren.length) this.syncPages();
		const jump = this.jump;
		const toEnd = isFollowing || jump === "end";
		if (jump || top !== this.lastTop || toEnd) this.resizeMarker = undefined;
		if ((!jump && top !== this.lastTop) || toEnd) this.topMarker = undefined;
		if (this.resizeMarker && width !== this.resizeMarker.width) {
			this.topMarker = this.resizeMarker.marker;
			this.resizeMarker = undefined;
		}
		if (!this.pages.length) {
			if (!wasPaged && jump === "end") this.jump = undefined;
			this.resizeMarker = undefined;
			return undefined;
		}
		if (isResized) this.revision++;
		const last = this.pages.length - 1;
		this.width = width;
		if (previousContent && !toEnd) {
			this.topMarker = this.markerAt(0, top, previousContent, undefined, isResized ? resizeAnchor : undefined);
		}
		let position = this.startAt(top);
		const anchorPage = this.pages[position.index];
		const previous = anchorPage.output;
		const isLayoutChanged =
			!isReusable || isResized || previousContent !== undefined || this.fullOutput !== undefined;
		if (isLayoutChanged) {
			this.generation++;
			for (let index = 0; index <= last; index++) {
				const page = this.pages[index];
				if (page.output || !(page.source instanceof ScrollPage)) this.measure(index);
				else if (page.source.isMounted) this.load(index);
			}
			this.fullOutput = undefined;
		}
		if (toEnd) {
			position = { index: last, row: this.load(last) - viewport };
		} else {
			const target = jump && this.resolve(jump, "viewport");
			if (target) {
				position = target;
				this.topMarker = jump;
			} else if (isLayoutChanged || !previous) {
				if (previous && previous !== anchorPage.output) {
					this.topMarker ??= this.markerAt(position.index, position.row, previous);
				}
				const restored = this.topMarker && this.resolve(this.topMarker, "viewport");
				if (restored) position = restored;
				else this.topMarker = undefined;
			}
		}
		this.jump = undefined;
		this.resolveSelectionsBeforeRelease();
		this.fillViewport(position, viewport);
		if (this.topMarker && (position.index !== this.topMarker.index || position.row !== this.topMarker.row)) {
			if (isResized && !jump) this.resizeMarker ??= { width, marker: this.topMarker };
			this.topMarker = undefined;
		}
		if (!isFollowing && !this.topMarker) {
			const output = this.pages[position.index].output;
			this.topMarker = output && this.markerAt(position.index, position.row, output);
		}
		if (this.firstChangedHeight !== undefined) this.updateTops();
		this.lastTop = this.pages[position.index].top + position.row;
		for (const [source, index] of this.mounted) {
			const { top, height } = this.pages[index];
			if (top < this.lastTop + viewport && top + height > this.lastTop) {
				this.painted ??= new WeakSet();
				this.painted.add(source);
			}
		}
		return { height: this.height, top: this.lastTop, isResized };
	}

	private evictOutside(first: number, last: number): void {
		for (const index of this.mounted.values()) {
			if (index < first || index > last) this.evict(index);
		}
	}

	private isConfirmedEmpty(page: Page): boolean {
		return page.height === 0 && page.emptyGeneration === this.generation;
	}

	private load(index: number): number {
		const page = this.pages[index];
		if (page.output || this.isConfirmedEmpty(page)) return page.height;
		const output = this.measure(index);
		if (page.source instanceof ScrollPage && this.search?.deref()?.pageChanged(page.source, output.joinLines())) {
			this.revision++;
		}
		return output.height;
	}

	private startPosition(top: number, viewport: number): Position | undefined {
		const isReset = this.savedHeights !== undefined;
		if (isReset) this.syncPages();
		if (!this.pages.length) return undefined;
		if (this.jump === "end") {
			const index = this.pages.length - 1;
			return { index, row: this.load(index) - viewport };
		}
		if (isReset) {
			const jump = this.jump;
			const target = jump && this.resolve(jump, "temporary");
			if (target) return target;
			this.jump = undefined;
			if (this.topMarker && (jump || top === this.lastTop)) {
				return this.resolve(this.topMarker, "temporary") ?? this.startAt(top);
			}
		}
		if (this.jump) return { index: this.jump.index, row: this.jump.row };
		return isReset || top !== this.lastTop ? this.startAt(top) : this.position(top);
	}

	scrollBy(top: number, viewport: number, lines: number) {
		const from = this.startPosition(top, viewport);
		if (!from) {
			this.jump = undefined;
			return undefined;
		}
		if (this.jump || top !== this.lastTop) this.fillViewport(from, viewport);
		const position = { index: from.index, row: from.row + lines };
		const atEnd = this.fillViewport(position, viewport);
		const next = this.measuredTop(position);
		const moved = next - this.measuredTop(from);
		if (moved || this.jump) {
			this.topMarker ??= this.anchorRow(this.lastTop);
			const output = this.pages[position.index].output;
			this.jump = output && this.markerAt(position.index, position.row, output);
			if (this.jump) this.jump.atEnd = atEnd;
		}
		return { moved, atEnd, top: next };
	}

	private fillViewport(position: Position, viewport: number): boolean {
		const last = this.pages.length - 1;
		let { index, row } = position;
		while (row < 0 && index > 0) {
			row += this.load(--index);
			if (row < -viewport && index + 1 < last) this.evict(index + 1);
		}
		row = Math.max(0, row);
		while (index < last && row >= this.load(index)) {
			row -= this.pages[index].height;
			if (index > 0) this.evict(index - 1);
			index++;
		}
		position.index = index;
		position.row = row;
		const { end, available } = this.fitViewport(position, viewport, this.load(index), (i) => this.load(i));
		let before = position.index;
		let after = end;
		while (before > 0) {
			if (this.load(--before)) break;
		}
		const source = this.pages[end].source;
		const needsSuccessor =
			available <= viewport || !this.painted || (source instanceof ScrollPage && this.painted.has(source));
		while (needsSuccessor && after < last) {
			if (this.load(++after)) break;
		}
		this.evictOutside(before, after);
		return available <= viewport && (after === end || this.pages[after].height === 0);
	}

	private fitViewport(position: Position, viewport: number, pageHeight: number, heightAt: (index: number) => number) {
		const last = this.pages.length - 1;
		let { index, row } = position;
		let end = index;
		let available = pageHeight - row;
		while (available < viewport && end < last) available += heightAt(++end);
		if (available < viewport) {
			row = index === last ? pageHeight - viewport : row - (viewport - available);
			while (row < 0 && index > 0) row += heightAt(--index);
			position.index = index;
			position.row = Math.max(0, row);
		}
		return { end, available };
	}

	lineAt(row: number): string | undefined {
		if (!this.pages.length) return undefined;
		const position = this.position(row);
		return this.pages[position.index].output?.joinLines()[position.row];
	}

	indexSearch(search: AltScreenSearchIndex): boolean {
		if (this.search?.deref() !== search) this.search = new WeakRef(search);
		search.indexPages(this, this.revision, this.searchRows(search));
		return this.firstChangedHeight !== undefined;
	}

	private *searchRows(search: AltScreenSearchIndex): Iterable<string> {
		for (let index = 0; index < this.pages.length; index++) {
			const page = this.pages[index];
			const output = page.output;
			const lines = (output ?? this.measure(index)).joinLines();
			yield* page.source instanceof ScrollPage ? search.pageRows(page.source, lines) : lines;
			if (!output) this.evict(index);
		}
	}

	cancelJump(): void {
		this.jump = undefined;
	}

	jumpToEnd(top: number, end: number): boolean {
		if (this.jump === "end" || this.jump?.atEnd) return false;
		const isPaged = this.pages.length > 0 || this.savedHeights !== undefined;
		const moved = this.jump?.atEnd === false || top !== end || (isPaged && this.lastTop !== end);
		this.jump = moved ? "end" : undefined;
		return moved;
	}

	findRow(top: number, viewport: number, direction: -1 | 1, pattern: RegExp): boolean {
		const from = this.startPosition(top, viewport);
		if (!from) return false;
		if (this.jump === "end" || (!this.jump && (top === 0 || top !== this.lastTop))) {
			this.fillViewport(from, viewport);
		} else if (this.jump?.prompt) {
			this.fitViewport(from, viewport, this.jump.prompt.pageHeight, (index) =>
				this.withOutput(index, (output) => output.height),
			);
		}
		for (let index = from.index; index >= 0 && index < this.pages.length; index += direction) {
			const target = this.withOutput(index, (output) => {
				const lines = output.joinLines();
				const start = index === from.index ? from.row + direction : direction < 0 ? lines.length - 1 : 0;
				for (let row = start; row >= 0 && row < lines.length; row += direction) {
					if (lines[row].search(pattern) < 0) continue;
					const marker = this.markerAt(index, row, output);
					return marker && { ...marker, prompt: { pattern, pageHeight: output.height } };
				}
				return undefined;
			});
			if (!target) continue;
			this.topMarker ??= this.anchorRow(this.lastTop);
			this.jump = target;
			return true;
		}
		return false;
	}

	/** Whether the prompt found by findRow() is on the last screen, where the next layout clamps it to the end. */
	isPromptAtEnd(viewport: number): boolean {
		if (!this.jump || this.jump === "end" || !this.jump.prompt) return false;
		let { index } = this.jump;
		let rows = this.jump.prompt.pageHeight - this.jump.row;
		while (rows <= viewport && ++index < this.pages.length) {
			rows += this.withOutput(index, (output) => output.height);
		}
		return rows <= viewport;
	}

	private withOutput<T>(index: number, read: (output: ChildLines) => T): T {
		const { source, output } = this.pages[index];
		if (output) return read(output);
		if (!(source instanceof ScrollPage)) return read(renderChildLines(source, this.width, undefined));
		const isMounted = source.isMounted;
		try {
			return read(renderChildLines([source.mount()], this.width, undefined));
		} finally {
			if (!isMounted) source.unmount();
		}
	}

	selectionColumnRows(marker: PageMarker) {
		const output = this.pages[marker.index]?.output ?? this.fullOutput;
		return output && columnRows(output, marker);
	}

	readSelectionColumns<T>(marker: PageMarker, read: (rows: SelectionColumnRows) => T): T | undefined {
		const { index, anchor } = marker;
		const { place } = anchor;
		if (place.kind === "text" || place.kind === "blank" || (!place.tableCell && !place.resolved.column)) {
			return undefined;
		}
		const capture = (output: ChildLines) => {
			const rows = columnRows(output, marker);
			if (!rows) return undefined;
			return read({
				...rows,
				lineAt: (row) => output.joinLines()[row],
				anchorAt: (row, cell) => this.markerAt(index, row, output, cell),
			});
		};
		const output = this.pages[index]?.output ?? this.fullOutput;
		if (output) return capture(output);
		return this.withOutput(index, (cold) => {
			if (this.localRow(marker, index, cold) === undefined) return undefined;
			return capture(cold);
		});
	}

	visitRows(
		start: number | PageMarker,
		end: number | PageMarker,
		visit: (line: string, rowOffset: number, isEnd: boolean) => void,
		skipColumns?: { start: boolean; end: boolean },
	): boolean {
		if (!this.pages.length) return false;
		const from = typeof start === "number" ? this.position(start) : this.resolve(start, "highlight");
		const to = typeof end === "number" ? this.position(end) : this.resolve(end, "highlight");
		if (!from || !to) return false;
		let pageOffset = 0;
		for (let index = from.index; index <= to.index; index++) {
			const isValid = this.withOutput(index, (output) => {
				const lines = output.joinLines();
				let first: number | undefined = 0;
				let last: number | undefined = lines.length - 1;
				const isCold = !this.pages[index].output;
				if (index === from.index)
					first = isCold && typeof start !== "number" ? this.localRow(start, index, output) : from.row;
				if (index === to.index)
					last = isCold && typeof end !== "number" ? this.localRow(end, index, output) : to.row;
				if (first === undefined || last === undefined) return false;
				if (index === from.index) pageOffset = -first;
				let begin = first;
				let limit = last;
				if (skipColumns?.start && index === from.index && typeof start !== "number") {
					const rows = columnRows(output, start);
					if (!rows) return false;
					begin = rows.end + 1;
				}
				if (skipColumns?.end && index === to.index && typeof end !== "number") {
					const rows = columnRows(output, end);
					if (!rows) return false;
					limit = rows.start - 1;
				}
				for (let row = begin; row <= limit && row < lines.length; row++) {
					visit(lines[row], pageOffset + row, index === to.index && row === last);
				}
				pageOffset += lines.length;
				return true;
			});
			if (!isValid) return false;
		}
		return true;
	}
}
