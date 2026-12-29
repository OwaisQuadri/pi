import { recordHostOutput, renderComponent, VERTICAL_REGIONS } from "../tui.ts";
import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class VStack extends Stack {
	protected readonly layoutType = "vstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	[VERTICAL_REGIONS]() {
		if (this.render !== VStack.prototype.render) return undefined;
		if (this.entries.length === this.renderedRegions.length) return this.renderedRegions;
		let index = 0;
		return this.entries.map(({ component }, slot) => {
			const region = this.renderedRegions[index];
			if (region?.slot === slot) {
				index++;
				return region;
			}
			const previous = this.renderedRegions[index - 1];
			return { component, slot, y: previous ? previous.y + previous.height : 0, height: 0 };
		});
	}

	override render(width: number): string[] {
		const viewport = { width: Math.max(1, width), height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		const rendered = entries.map((entry) => renderComponent(entry.component, viewport.width));
		const sizes = allocateStackSizes(
			entries,
			rendered.map((lines) => lines.length),
			undefined,
			this.gap,
		);
		const lines: string[] = [];
		this.renderedRegions.length = 0;
		let index = 0;
		for (const [slot, entry] of this.entries.entries()) {
			if (entry !== entries[index]) continue;
			if (index > 0) {
				for (let gap = 0; gap < this.gap; gap++) lines.push("");
			}
			const childLines = rendered[index].slice(0, sizes[index]);
			this.renderedRegions.push({
				component: entry.component,
				slot,
				x: 0,
				y: lines.length,
				width: viewport.width,
				height: childLines.length,
			});
			lines.push(...childLines);
			for (let padding = childLines.length; padding < sizes[index]; padding++) lines.push("");
			index++;
		}
		return recordHostOutput(this, lines);
	}
}

export type { StackChild, StackEntry, StackEntryOptions, StackOptions } from "./stack.ts";
