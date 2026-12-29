import { strict as assert } from "node:assert";
import type * as Fs from "node:fs";
import { runInNewContext } from "node:vm";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { readSync } from "fs";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";
import { SessionImages, sessionImageReader } from "../src/core/session-image.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

vi.mock("fs", async (importOriginal) => {
	const fs = await importOriginal<typeof Fs>();
	return { ...fs, readSync: vi.fn(fs.readSync) };
});

async function createRunner(factory?: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = createExtensionRuntime();
	const cwd = process.cwd();
	const extensions = factory ? [await loadExtensionFromFactory(factory, cwd, createEventBus(), runtime)] : [];
	const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	return new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(), registry);
}

function transcript(): AgentMessage[] {
	return [
		{ role: "system", content: [{ type: "text", text: "prompt" }], timestamp: 0 },
		{ role: "user", content: [{ type: "text", text: "before" }], timestamp: 1 },
		fauxAssistantMessage(fauxToolCall("read", { path: "file" }, { id: "call" }), { timestamp: 2 }),
		{
			role: "toolResult",
			toolName: "read",
			toolCallId: "call",
			content: [{ type: "image", mimeType: "image/png", data: "YmVmb3Jl" }],
			isError: false,
			timestamp: 3,
		},
	];
}

function sessionImageMessage(data: string) {
	const entry = new SessionImages().store(
		{
			type: "message",
			id: "image",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: [{ type: "image", mimeType: "image/png", data }], timestamp: 0 },
		},
		data.length,
	);
	assert(entry.type === "message" && entry.message.role === "user" && typeof entry.message.content !== "string");
	const [image] = entry.message.content;
	assert(image.type === "image");
	return { message: entry.message, image };
}

async function copyDetails<T>(runner: ExtensionRunner, details: T): Promise<T> {
	const message = {
		role: "custom",
		customType: "test",
		content: "",
		display: false,
		details,
		timestamp: 0,
	} satisfies CustomMessage<T>;
	const [copy] = await runner.emitContext([message]);
	assert(copy.role === "custom");
	return copy.details as T;
}

describe("ExtensionRunner.emitContext", () => {
	it("emitContext_noHandlers_outputEditsLeaveHistoryIntact", async () => {
		const runner = await createRunner();
		const original = transcript();
		const output = await runner.emitContext(original);
		expect(output).not.toBe(original);
		const result = output[3];
		assert(result.role === "toolResult" && result.content[0].type === "image");
		result.content[0].data = "YWZ0ZXI=";
		expect(original).toEqual(transcript());
	});

	it("emitContext_filteredImage_readsSnapshotBeforeHandler", { skip: process.platform === "win32" }, async () => {
		const filter = vi.fn(() => ({ messages: [] }));
		const runner = await createRunner((pi) => {
			pi.on("context", filter);
		});
		vi.mocked(readSync).mockClear();
		const { message, image } = sessionImageMessage("A".repeat(100_000));
		const descriptor = Object.getOwnPropertyDescriptor(image, "data");
		assert(descriptor);
		const reader = sessionImageReader(image, descriptor);
		assert(reader?.kind === "snapshot");
		expect(readSync).not.toHaveBeenCalled();
		expect(await runner.emitContext([message])).toEqual([]);
		expect(readSync).toHaveBeenCalledBefore(filter);
		const current = Object.getOwnPropertyDescriptor(image, "data");
		assert(current);
		expect(sessionImageReader(image, current)).toEqual({ kind: "snapshot", read: reader.read });
	});

	it("emitContext_snapshotReadFails_rejectsBeforeHandlers", { skip: process.platform === "win32" }, async () => {
		const handler = vi.fn(() => {});
		const runner = await createRunner((pi) => {
			pi.on("context", handler);
			pi.on("context_with_system", handler);
		});
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const error = new Error("snapshot read failed");
		vi.mocked(readSync).mockImplementationOnce(() => {
			throw error;
		});
		await expect(runner.emitContext([message])).rejects.toBe(error);
		expect(handler).not.toHaveBeenCalled();
		expect(image.data).toBe(data);
	});

	it("emitContext_frozenUnreadContent_allowsHandlerToReplaceList", async () => {
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const replacement = { type: "image", mimeType: "image/png", data: "edited" } satisfies typeof image;
		const fallback = [replacement];
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string");
				Object.freeze(user.content);
			});
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string");
				if (!Reflect.set(user.content, 0, replacement)) user.content = fallback;
			});
		});
		const onError = vi.fn();
		runner.onError(onError);
		const prompt = await runner.emitContext([message]);
		expect(onError).not.toHaveBeenCalled();
		assert(prompt[0].role === "user");
		expect(prompt[0].content).toBe(fallback);
		expect(convertToLlm(prompt)).toEqual([{ ...message, content: [replacement] }]);
		expect(message.content[0]).toBe(image);
		expect(image.data).toBe(data);
	});

	it("emitContext_unreadLists_respectsFrozenAndSealedSlots", async () => {
		const runner = await createRunner();
		const { image } = sessionImageMessage("A".repeat(100_000));
		const { sealed, frozen } = await copyDetails(runner, { sealed: [image, image], frozen: [image] });
		const replacement = { type: "image", mimeType: "image/png", data: "edited" } satisfies typeof image;
		Object.freeze(frozen);
		Object.seal(sealed);
		expect(Reflect.set(frozen, 0, replacement)).toBe(false);
		const draft: typeof frozen = Object.create(frozen);
		expect(Reflect.set(draft, 0, replacement)).toBe(false);
		expect(() => {
			draft[0] = replacement;
		}).toThrow(TypeError);
		expect(Object.hasOwn(draft, 0)).toBe(false);
		const inherited: typeof sealed = Object.create(sealed);
		inherited[0] = replacement;
		expect(inherited[0]).toBe(replacement);
		const readOnly = new Proxy(sealed, { defineProperty: () => false });
		expect(Reflect.set(readOnly, 0, replacement)).toBe(false);
		expect(readOnly[0]).toBe(frozen[0]);
		const view = new Proxy(sealed, {});
		view[0] = replacement;
		expect(sealed[0]).toBe(replacement);
		expect(sealed[1]).toBe(frozen[0]);
		const getPrototypeOf = vi.fn((): object | null => null);
		const proxy = new Proxy(Object.create(sealed), { getPrototypeOf });
		getPrototypeOf.mockReturnValueOnce(proxy);
		expect(Array.from(Object.create(proxy))[0]).toBe(replacement);
	});

	it("emitContext_sharedImage_isolatesEditsAcrossRequests", async () => {
		const data = "A".repeat(100_000);
		const { image, message } = sessionImageMessage(data);
		Object.freeze(image);
		const original = [message, { ...message, content: [image, image] }];
		const runner = await createRunner();
		const [first, second] = await runner.emitContext(original);
		assert(first.role === "user" && typeof first.content !== "string");
		assert(second.role === "user" && typeof second.content !== "string");
		const [copy] = first.content;
		assert(copy.type === "image");
		expect(copy).not.toBe(image);
		expect(Object.getOwnPropertyDescriptor(copy, "data")).toEqual({
			value: data,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		expect(second.content[0]).toBe(copy);
		Object.seal(copy).data = "edited";
		expect(second.content.splice(0, 1)[0]).toBe(copy);
		expect(second.content).toMatchObject([{ data: "edited" }]);
		expect(image.data).toBe(data);
		expect(await runner.emitContext(original)).toEqual(original);
	});

	it("emitContext_redefinedImageData_keepsReadOnlyBytesAndOmitsHiddenEdits", async () => {
		const runner = await createRunner();
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const readOnly = await copyDetails(runner, image);
		Object.defineProperty(readOnly, "data", { writable: false });
		expect(Reflect.set(readOnly, "data", "blocked")).toBe(false);
		expect(readOnly.data).toBe(data);
		const hidden = await copyDetails(runner, readOnly);
		Object.defineProperty(hidden, "data", { enumerable: false, configurable: false });
		hidden.data = "edited";
		expect(hidden.data).toBe("edited");
		expect(JSON.parse(JSON.stringify(hidden))).not.toHaveProperty("data");
		expect(image.data).toBe(data);
	});

	it("emitContext_multipleHandlers_sharesEditsOnlyWithinPrompt", async () => {
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user, assistant] }) => {
				if (user.role === "user" && typeof user.content !== "string" && user.content[0].type === "text") {
					user.content[0].text = "after";
				}
				if (assistant.role === "assistant" && assistant.content[0].type === "toolCall") {
					assistant.content[0].arguments.path = "edited";
				}
			});
			pi.on("context", ({ messages: [user, , result] }) => {
				if (user.role !== "user" || typeof user.content === "string" || user.content[0].type !== "text") return;
				if (result.role === "toolResult" && result.content[0].type === "image") {
					result.content[0].data = Buffer.from(user.content[0].text).toString("base64");
				}
			});
			pi.on("context_with_system", ({ messages: [head] }) => {
				if (head.role === "system" && typeof head.content !== "string") head.content[0].text = "new prompt";
			});
		});
		const original = transcript();
		expect(convertToLlm(await runner.emitContext(original))).toMatchObject([
			{ content: [{ text: "new prompt" }] },
			{ content: [{ text: "after" }] },
			{ content: [{ arguments: { path: "edited" } }] },
			{ content: [{ data: "YWZ0ZXI=" }] },
		]);
		expect(original).toEqual(transcript());
		const next = await createRunner();
		expect(convertToLlm(await next.emitContext(original))).toEqual(transcript());
	});

	it("emitContext_historicalDescriptors_isolatesSealedEdits", { skip: process.platform === "win32" }, async () => {
		const runner = await createRunner();
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const before = Object.defineProperties({}, Object.getOwnPropertyDescriptors(image)) as typeof image;
		Object.seal(image).data = "first";
		const after = Object.defineProperties({}, Object.getOwnPropertyDescriptors(image)) as typeof image;
		expect(before.data).toBe(data);
		expect(after.data).toBe("first");
		image.data = "second";
		const prompt = await copyDetails(runner, { before, after, image });
		Object.seal(before).data = "before";
		after.data = "after";
		expect(prompt.before.data).toBe(data);
		expect(prompt.after.data).toBe("first");
		expect(prompt.image.data).toBe("second");
		expect(image.data).toBe("second");
		expect(before.data).toBe("before");
		expect(after.data).toBe("after");
	});

	it("emitContext_frozenSparseGraph_keepsHolesCyclesAndOwnProtoKey", async () => {
		const runner = await createRunner();
		const shared = { value: 1 };
		const sparse = Object.assign(new Array<unknown>(5), { extra: shared });
		sparse[1] = shared;
		sparse[2] = sparse;
		const source = Object.freeze({ ["__proto__"]: shared, sparse, [Symbol()]: () => {} });
		const copy = await copyDetails(runner, source);
		expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(copy, "__proto__")).toMatchObject({ writable: true, value: shared });
		expect(Object.getOwnPropertySymbols(copy)).toEqual([]);
		expect(copy.sparse).toHaveLength(5);
		expect(Object.keys(copy.sparse)).toEqual(["1", "2", "extra"]);
		expect(copy.sparse[2]).toBe(copy.sparse);
		expect(copy.sparse[1]).toBe(copy.sparse.extra);
		expect(copy.sparse[1]).toBe(copy.__proto__);
		expect(copy.sparse[1]).not.toBe(shared);
	});

	it("emitContext_deepImageMetadata_keepsAliasesAcrossCopies", async () => {
		const runner = await createRunner();
		type Node = { child?: Node; value?: string };
		const leaf: Node = Object.create(null);
		leaf.value = "leaf";
		let root = leaf;
		for (let i = 0; i < 512; i++) root = { child: root };
		const { image } = sessionImageMessage("A".repeat(100_000));
		const extended = Object.assign(image, { extra: leaf });
		const dictionary: unknown = runInNewContext("({ value: 1 })");
		const first = await copyDetails(runner, { root, dictionary, image: extended, alias: [extended] });
		const copy = await copyDetails(runner, first);
		let node = copy.root;
		while (node.child) node = node.child;
		expect(copy.dictionary).toEqual({ value: 1 });
		expect(copy.dictionary).not.toBe(dictionary);
		expect(node).toBe(copy.image.extra);
		expect(node).not.toBe(leaf);
		expect(Object.getPrototypeOf(node)).toBe(Object.prototype);
		expect(copy.alias[0]).toBe(copy.image);
		expect(copy.image).not.toBe(first.image);
	});

	it("emitContext_changedPrototypes_preservesNativeDataAndAliases", async () => {
		const runner = await createRunner();
		const key = { id: 1 };
		const bytes = new Uint8Array([2, 3]);
		const map = new Map([[key, bytes]]);
		const set = new Set([key]);
		const buffer = bytes.buffer;
		Object.setPrototypeOf(map, null);
		Object.setPrototypeOf(set, runInNewContext("Object.prototype"));
		Object.setPrototypeOf(bytes, null);
		const copy = await copyDetails(runner, { key, map, set, bytes, buffer });
		expect(copy.key).not.toBe(key);
		expect(copy.set.has(copy.key)).toBe(true);
		expect(copy.map.get(copy.key)).toBe(copy.bytes);
		expect(copy.bytes).toStrictEqual(new Uint8Array([2, 3]));
		expect(copy.bytes.buffer).toBe(copy.buffer);
		expect(copy.buffer).not.toBe(buffer);
	});

	type WasmMemory = { readonly buffer: ArrayBufferLike };
	const { WebAssembly } = globalThis as unknown as {
		WebAssembly: {
			Module: { new (moduleBytes: Uint8Array): object; exports(value: object): unknown[] };
			Memory: {
				prototype: WasmMemory;
				new (descriptor: { initial: number; maximum?: number; shared?: boolean }): WasmMemory;
			};
		};
	};

	it("emitContext_changedModulePrototype_preservesNativeState", async () => {
		const runner = await createRunner();
		for (const prototype of [null, Object.prototype]) {
			const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
			Object.setPrototypeOf(module, prototype);
			Object.assign(module, { extra: true });
			const cloned = await copyDetails(runner, { nested: [module], alias: module });
			expect(cloned.alias).not.toBe(module);
			expect(cloned.nested[0]).toBe(cloned.alias);
			expect(WebAssembly.Module.exports(cloned.alias)).toEqual([]);
		}
	});

	it("emitContext_sharedWasmMemory_matchesNativeBytesAndAliases", async () => {
		const runner = await createRunner();
		for (const prototype of [WebAssembly.Memory.prototype, null, Object.prototype]) {
			const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
			const bytes = new Uint8Array(memory.buffer);
			bytes[0] = 42;
			Object.setPrototypeOf(memory, prototype);
			const details = { memory, alias: memory };
			const native = structuredClone(details);
			const copy = await copyDetails(runner, details);
			expect(copy.memory === copy.alias).toBe(native.memory === native.alias);
			bytes[1] = 17;
			for (const key of ["memory", "alias"] as const) {
				expect(copy[key]).not.toBe(memory);
				expect(copy[key].buffer.byteLength).toBe(native[key].buffer.byteLength);
				expect(new Uint8Array(copy[key].buffer, 0, 2)).toEqual(new Uint8Array(native[key].buffer, 0, 2));
			}
		}
	});

	it("emitContext_unsharedWasmMemory_rejectsAndLeavesHistoryReadable", async () => {
		const runner = await createRunner();
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const error = expect.objectContaining({ name: "DataCloneError" });
		for (const prototype of [WebAssembly.Memory.prototype, null, Object.prototype]) {
			const memory = new WebAssembly.Memory({ initial: 1 });
			Object.setPrototypeOf(memory, prototype);
			expect(() => structuredClone(memory)).toThrow(error);
			await expect(copyDetails(runner, { image, memory })).rejects.toThrow(error);
			expect(image.data).toBe(data);
		}
	});

	it("emitContext_nestedGetter_readsImageBytesOnceAndPropagatesErrors", async () => {
		const runner = await createRunner();
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const read = vi.fn(() => structuredClone(image).data);
		const edited: { data: unknown } = Object.seal(sessionImageMessage(data).image);
		edited.data = {
			get bytes() {
				return read();
			},
		};
		const map = new Map([["edited", edited]]);
		Object.setPrototypeOf(map, null);
		const copy = await copyDetails(runner, { image, map });
		expect(copy.map.get("edited")?.data).toEqual({ bytes: data });
		expect(copy.image.data).toBe(data);
		expect(read).toHaveBeenCalledOnce();
		const error = new Error("extension error");
		read.mockImplementation(() => {
			throw error;
		});
		await expect(copyDetails(runner, { image, map })).rejects.toBe(error);
	});

	it("emitContext_unsupportedValues_rejectsWithoutInspectingProxies", async () => {
		const runner = await createRunner();
		const trap = vi.fn(() => null);
		const proxy = new Proxy({}, { getPrototypeOf: trap });
		const error = expect.objectContaining({ name: "DataCloneError" });
		for (const value of [proxy, Symbol(), () => {}, new WeakMap()]) {
			await expect(copyDetails(runner, { value })).rejects.toThrow(error);
		}
		expect(await copyDetails(runner, Object.create(proxy))).toEqual({});
		expect(trap).not.toHaveBeenCalled();
	});
});
