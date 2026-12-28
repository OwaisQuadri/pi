import * as types from "node:util/types";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { copySessionImageData } from "../session-image.ts";

export function copyContextMessages(messages: AgentMessage[]): AgentMessage[] {
	return tryCopyPlainMessages(messages) ?? structuredClone(messages);
}

function tryCopyPlainMessages(messages: AgentMessage[]): AgentMessage[] | undefined {
	if (types.isProxy(messages)) return undefined;
	const result = new Array<AgentMessage>(messages.length);
	const copies = new Map<object, object>([[messages, result]]);

	for (const [source, target] of copies) {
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
				value = copies.get(value) ?? enqueue(value);
				if (value === undefined) return undefined;
			}
			Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
		}
	}
	return result;

	function enqueue(source: object): object | undefined {
		if (types.isProxy(source)) return undefined;
		let target: object;
		if (Array.isArray(source)) {
			target = new Array<unknown>(source.length);
		} else {
			if (!isPlainObject(source)) return undefined;
			target = {};
		}
		copies.set(source, target);
		return target;
	}
}

function isPlainObject(source: object): boolean {
	const prototype = Object.getPrototypeOf(source);
	if (prototype !== Object.prototype && prototype !== null) return false;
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
