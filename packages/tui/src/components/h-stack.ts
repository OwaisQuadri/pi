import { compositeTuiLine, HORIZONTAL_REGIONS, recordHostOutput, renderComponent } from "../tui.ts";
import { visibleWidth } from "../utils.ts";
import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class HStack extends Stack {
	protected readonly layoutType = "hstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	private renderedWidth = 0;

	[HORIZONTAL_REGIONS]() {
		if (this.render !== HStack.prototype.render) return undefined;
		return { width: this.renderedWidth, children: this.children, regions: this.renderedRegions };
	}

	override render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		this.renderedWidth = safeWidth;
		const viewport = { width: safeWidth, height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		this.renderedRegions.length = 0;
		if (entries.length === 0) return recordHostOutput(this, []);

		const intrinsicWidths = entries.map((entry) => {
			const lines = renderComponent(entry.component, safeWidth);
			return lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
		});
		const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, this.gap);
		const rendered = entries.map((entry, index) =>
			widths[index] === 0 ? [] : renderComponent(entry.component, widths[index]!),
		);
		const height = rendered.reduce((max, lines) => Math.max(max, lines.length), 0);
		const result = Array.from({ length: height }, () => "");
		let x = 0;
		let index = 0;
		for (const [slot, entry] of this.entries.entries()) {
			if (entry !== entries[index]) continue;
			const lines = rendered[index];
			const childWidth = widths[index]!;
			let offset = 0;
			if (this.align === "center") offset = Math.floor((height - lines.length) / 2);
			else if (this.align === "end") offset = height - lines.length;
			this.renderedRegions.push({
				component: entry.component,
				slot,
				x,
				y: offset,
				width: childWidth,
				height: lines.length,
			});
			for (let row = 0; row < lines.length; row++) {
				const target = row + offset;
				if (target < 0 || target >= result.length) continue;
				result[target] = compositeTuiLine(result[target]!, lines[row]!, x, childWidth, safeWidth);
			}
			x += childWidth + this.gap;
			index++;
		}
		return recordHostOutput(this, result);
	}
}
