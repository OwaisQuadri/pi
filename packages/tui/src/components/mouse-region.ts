import {
	type Component,
	dispatchMouseEvent,
	recordRenderOutput,
	renderComponent,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	VERTICAL_REGIONS,
} from "../tui.ts";

export type MouseRegionHandler = (event: TuiMouseEvent) => TuiMouseEventResult | undefined;

/** Adds mouse handling to an existing component without changing its rendering. */
export class MouseRegion implements Component {
	readonly child: Component;
	private readonly onMouse: MouseRegionHandler;

	constructor(child: Component, onMouse: MouseRegionHandler) {
		this.child = child;
		this.onMouse = onMouse;
	}

	[VERTICAL_REGIONS](height: number) {
		return this.render === MouseRegion.prototype.render ? [{ component: this.child, y: 0, height }] : undefined;
	}

	render(width: number): readonly string[] {
		return recordRenderOutput(this, renderComponent(this.child, width));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | TuiMouseEventResult | undefined {
		const childResult = dispatchMouseEvent(this.child, event);
		return childResult ?? this.onMouse(event);
	}

	invalidate(): void {
		this.child.invalidate();
	}
}
