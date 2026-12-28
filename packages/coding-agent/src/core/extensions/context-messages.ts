import * as types from "node:util/types";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { cloneWithDeferredImages, type DeferredImage, sessionImageReader } from "../session-image.ts";

type ImageSlot = { key: string; valueFor(receiver: object): unknown; set(value: unknown): void };
type DeferredSlots = Map<object, Set<() => unknown>>;
const imageSlots = new WeakMap<() => unknown, ImageSlot>();
const pendingImages = new WeakMap<object, DeferredImage>();
let deferredSlots: DeferredSlots | undefined;

export function copyContextMessages(messages: AgentMessage[]): AgentMessage[] {
	if (deferredSlots) throw new Error("Cannot copy context messages while deferring image reads");
	const images = new Map<object, DeferredImage>();
	const slots: DeferredSlots = new Map();
	if (!collectImages(messages, images, slots) || !images.size) return structuredClone(messages);

	const placeholders = Array.from(images.values(), (image) => image.placeholder);
	let copy: { messages: AgentMessage[]; placeholders: object[] };
	deferredSlots = slots;
	try {
		copy = cloneWithDeferredImages({ messages, placeholders }, images);
	} finally {
		deferredSlots = undefined;
	}

	const readers = new Map<object, DeferredImage>();
	let index = 0;
	for (const { read } of images.values()) {
		const placeholder = copy.placeholders[index++];
		readers.set(placeholder, { read, placeholder });
	}
	restoreImageSlots(copy.messages, readers);
	return copy.messages;
}

function collectImages(messages: AgentMessage[], images: Map<object, DeferredImage>, slots: DeferredSlots): boolean {
	const objects = new Set<object>([messages]);
	for (const source of objects) {
		if (types.isProxy(source) || types.isMap(source) || types.isSet(source) || types.isNativeError(source))
			return false;
		if (!Array.isArray(source) && !isPlainPrototype(source)) return false;
		const pending = pendingImages.get(source);
		if (pending) images.set(source, pending);
		for (const key of Object.keys(source)) {
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			if (!descriptor) return false;
			let value: unknown = descriptor.value;
			if (!Object.hasOwn(descriptor, "value")) {
				if (!descriptor.get) return false;
				const reader = key === "data" && source !== messages && sessionImageReader(source, descriptor);
				if (reader) {
					if (reader.kind === "snapshot") images.set(source, { read: reader.read, placeholder: {} });
					continue;
				}
				const slot = imageSlots.get(descriptor.get);
				if (!slot || key !== slot.key || descriptor.set !== slot.set) return false;
				const getters = slots.get(source);
				if (getters) getters.add(descriptor.get);
				else slots.set(source, new Set([descriptor.get]));
				value = slot.valueFor(source);
			}
			if (typeof value === "symbol" || typeof value === "function") return false;
			if (value !== null && typeof value === "object") objects.add(value);
		}
	}
	return true;
}

function restoreImageSlots(messages: AgentMessage[], readers: Map<object, DeferredImage>): void {
	const objects = new Set<object>([messages]);
	for (const owner of objects) {
		for (const key of Object.keys(owner)) {
			const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
			if (value === null || typeof value !== "object") continue;
			if (!Array.isArray(value) && !isPlainPrototype(value)) continue;
			objects.add(value);
			const image = readers.get(Object.getOwnPropertyDescriptor(value, "data")?.value);
			if (!image) continue;
			pendingImages.set(value, image);
			defineImageSlot(owner, key, value);
		}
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
		let visitedProxies: Set<object> | undefined;
		while (!descriptor) {
			if (types.isProxy(receiver)) {
				visitedProxies ??= new Set();
				if (visitedProxies.has(receiver)) return target;
				visitedProxies.add(receiver);
			}
			const parent: object | null = Object.getPrototypeOf(receiver);
			if (!parent) break;
			receiver = parent;
			descriptor = Object.getOwnPropertyDescriptor(receiver, key);
		}
		if (!isSealedSlot(descriptor) || !types.isProxy(receiver)) return receiver;
		return isSealedSlot(Object.getOwnPropertyDescriptor(target, key)) ? target : receiver;
	}

	function get(this: object): unknown {
		if (deferredSlots?.get(this)?.has(get)) return valueFor(this);
		const isProxy = types.isProxy(this);
		const descriptor = isProxy && !replacements ? undefined : Object.getOwnPropertyDescriptor(this, key);
		const value = replacements ? valueFor(replacementOwner(this, descriptor)) : image;
		if (value !== null && typeof value === "object") {
			const pending = pendingImages.get(value);
			if (pending) {
				Object.defineProperty(value, "data", { value: pending.read() });
				pendingImages.delete(value);
			}
		}
		if (!isProxy && descriptor?.get === get && descriptor.configurable) {
			Object.defineProperty(this, key, { value, writable: true });
		}
		return value;
	}

	function set(this: object, value: unknown): void {
		const descriptor = Object.getOwnPropertyDescriptor(this, key);
		const owner = descriptor ? this : replacementOwner(this, descriptor);
		if (
			!descriptor?.configurable &&
			Object.isFrozen(owner) &&
			(!Array.isArray(owner) || !Object.getOwnPropertyDescriptor(owner, "length")?.writable)
		) {
			throw new TypeError("Cannot replace a frozen image");
		}
		if (descriptor?.configurable === false) {
			if (types.isProxy(this)) Object.defineProperty(this, key, {});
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

	imageSlots.set(get, { key, valueFor, set });
	Object.defineProperty(target, key, { get, set, enumerable: true, configurable: true });
}

function isPlainPrototype(source: object): boolean {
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
	return true;
}
