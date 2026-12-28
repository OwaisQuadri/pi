import * as types from "node:util/types";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sessionImageReader } from "../session-image.ts";

export function copyContextMessages(messages: AgentMessage[]): AgentMessage[] {
	return tryCopyPlainMessages(messages) ?? structuredClone(messages);
}

type ContextPart = "messages" | "message" | "content" | "usage" | "record" | "extra";
type ImageSlot = { valueFor(receiver: object): unknown; set(value: unknown): void };
const imageSlots = new WeakMap<() => unknown, ImageSlot>();
const pendingImages = new WeakMap<object, () => string>();

function tryCopyPlainMessages(messages: AgentMessage[]): AgentMessage[] | undefined {
	if (types.isProxy(messages)) return undefined;
	const result = new Array<AgentMessage>(messages.length);
	const copies = new Map<object, { target: object; part: ContextPart }>();
	copies.set(messages, { target: result, part: "messages" });

	for (const [source, { target, part }] of copies) {
		for (const key of Object.keys(source)) {
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			if (!descriptor) return undefined;
			const isPendingData = key === "data" && pendingImages.has(target);
			let value: unknown = descriptor.value;
			if (!isPendingData && !Object.hasOwn(descriptor, "value")) {
				const slot = descriptor.get && imageSlots.get(descriptor.get);
				if (!slot || descriptor.set !== slot.set) return undefined;
				value = slot.valueFor(source);
			}
			if (typeof value === "symbol" || typeof value === "function") return undefined;
			if (value !== null && typeof value === "object") {
				const child = copies.get(value)?.target ?? enqueue(value, source, part, key);
				if (!child) return undefined;
				if (pendingImages.has(child)) {
					defineImageSlot(target, key, child);
					continue;
				}
				value = child;
			}
			Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
		}
	}
	return result;

	function enqueue(source: object, owner: object, parent: ContextPart, key: string): object | undefined {
		if (types.isProxy(source)) return undefined;
		let target: object;
		let part: ContextPart = "extra";
		if (Array.isArray(source)) {
			if (parent === "message" && key === "content") part = "content";
			target = new Array<unknown>(source.length);
		} else {
			part = objectPart(owner, parent, key);
			if (!isPlainObject(source) || (part === "extra" && isWebAssemblyModule(source))) return undefined;
			target = {};
			const read = pendingImages.get(source) ?? sessionImageReader(source);
			if (read) pendingImages.set(target, read);
		}
		copies.set(source, { target, part });
		return target;
	}
}

function defineImageSlot(target: object, key: string, image: object): void {
	let replacements: WeakMap<object, unknown> | undefined;

	function valueFor(receiver: object): unknown {
		return replacements?.has(receiver) ? replacements.get(receiver) : image;
	}

	function isSealedSlot(descriptor: PropertyDescriptor | undefined): boolean {
		return descriptor?.configurable === false && descriptor.get === get && descriptor.set === set;
	}

	function replacementOwner(receiver: object, descriptor: PropertyDescriptor | undefined): object {
		if (!isSealedSlot(descriptor) || !types.isProxy(receiver)) return receiver;
		return isSealedSlot(Object.getOwnPropertyDescriptor(target, key)) ? target : receiver;
	}

	function get(this: object): unknown {
		const descriptor = Object.getOwnPropertyDescriptor(this, key);
		const value = valueFor(replacementOwner(this, descriptor));
		if (value !== null && typeof value === "object") {
			const read = pendingImages.get(value);
			if (read) {
				Object.defineProperty(value, "data", { value: read() });
				pendingImages.delete(value);
			}
		}
		if (descriptor?.get === get && descriptor.configurable) {
			Object.defineProperty(this, key, { value, writable: true });
		}
		return value;
	}

	function set(this: object, value: unknown): void {
		const descriptor = Object.getOwnPropertyDescriptor(this, key);
		if (descriptor?.configurable === false) {
			if (
				Object.isFrozen(this) &&
				(!Array.isArray(this) || !Object.getOwnPropertyDescriptor(this, "length")?.writable)
			) {
				throw new TypeError("Cannot replace a frozen image");
			}
			replacements ??= new WeakMap();
			replacements.set(replacementOwner(this, descriptor), value);
			return;
		}
		Object.defineProperty(this, key, {
			value,
			writable: true,
			configurable: true,
			enumerable: descriptor?.enumerable ?? true,
		});
	}

	imageSlots.set(get, { valueFor, set });
	Object.defineProperty(target, key, { get, set, enumerable: true, configurable: true });
}

function objectPart(owner: object, parent: ContextPart, key: string): ContextPart {
	if ((parent === "messages" || parent === "content") && /^(0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff) {
		return parent === "messages" ? "message" : "record";
	}
	if (parent === "message" && key === "usage") {
		const role: unknown = Object.getOwnPropertyDescriptor(owner, "role")?.value;
		if (role === "assistant" || role === "toolResult") return "usage";
	}
	if (parent === "usage" && key === "cost") return "record";
	return "extra";
}

const { WebAssembly } = globalThis as unknown as { WebAssembly?: { Module: { exports(value: object): unknown[] } } };

function isWebAssemblyModule(source: object): boolean {
	if (!WebAssembly) return false;
	try {
		WebAssembly.Module.exports(source);
		return true;
	} catch {
		return false;
	}
}

function isPlainObject(source: object): boolean {
	const prototype: object | null = Object.getPrototypeOf(source);
	if (prototype !== Object.prototype && prototype !== null) {
		if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
		const objectConstructor: unknown = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
		if (
			typeof objectConstructor !== "function" ||
			types.isProxy(objectConstructor) ||
			Object.getOwnPropertyDescriptor(objectConstructor, "prototype")?.value !== prototype ||
			Function.prototype.toString.call(objectConstructor) !== Function.prototype.toString.call(Object)
		) {
			return false;
		}
	}
	return !(
		types.isMap(source) ||
		types.isSet(source) ||
		types.isAnyArrayBuffer(source) ||
		types.isArrayBufferView(source) ||
		types.isDate(source) ||
		types.isRegExp(source) ||
		types.isNativeError(source) ||
		types.isBoxedPrimitive(source) ||
		types.isArgumentsObject(source) ||
		types.isWeakMap(source) ||
		types.isWeakSet(source) ||
		types.isMapIterator(source) ||
		types.isSetIterator(source) ||
		types.isPromise(source) ||
		types.isGeneratorObject(source) ||
		types.isModuleNamespaceObject(source) ||
		types.isExternal(source) ||
		types.isKeyObject(source) ||
		types.isCryptoKey(source)
	);
}
