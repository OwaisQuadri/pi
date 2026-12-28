import * as types from "node:util/types";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { copySessionImageData } from "../session-image.ts";

export function copyContextMessages(messages: AgentMessage[]): AgentMessage[] {
	return tryCopyPlainMessages(messages) ?? structuredClone(messages);
}

type ContextPart = "messages" | "message" | "content" | "usage" | "record" | "extra";

function tryCopyPlainMessages(messages: AgentMessage[]): AgentMessage[] | undefined {
	if (types.isProxy(messages)) return undefined;
	const result = new Array<AgentMessage>(messages.length);
	const copies = new Map<object, { target: object; part: ContextPart }>();
	copies.set(messages, { target: result, part: "messages" });

	for (const [source, { target, part }] of copies) {
		for (const key of Object.keys(source)) {
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			if (!descriptor) return undefined;
			if (!Object.hasOwn(descriptor, "value")) {
				if (key === "data" && copySessionImageData(source, target, descriptor)) continue;
				return undefined;
			}
			let value: unknown = descriptor.value;
			if (typeof value === "symbol" || typeof value === "function") return undefined;
			if (value !== null && typeof value === "object") {
				value = copies.get(value)?.target ?? enqueue(value, source, part, key);
				if (value === undefined) return undefined;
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
		}
		copies.set(source, { target, part });
		return target;
	}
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
