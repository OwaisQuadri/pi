import { strict as assert } from "node:assert";
import type * as Fs from "node:fs";
import { runInNewContext } from "node:vm";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { readSync } from "fs";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { copyContextMessages } from "../src/core/extensions/context-messages.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";
import { SessionImages } from "../src/core/session-image.ts";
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

	it("emitContext_sessionImage_keepsIndependentLazyCopy", { skip: process.platform === "win32" }, async () => {
		const runner = await createRunner();
		const data = "A".repeat(100_000);
		vi.mocked(readSync).mockClear();
		const { message, image } = sessionImageMessage(data);
		const [copy] = await runner.emitContext([message]);
		assert(copy.role === "user" && typeof copy.content !== "string");
		expect(readSync).not.toHaveBeenCalled();
		const [block] = copy.content;
		assert(block.type === "image");
		expect(block.data).toBe(data);
		expect(readSync).toHaveBeenCalledOnce();
		block.data = "changed";
		expect(image.data).toBe(data);
	});

	it("emitContext_sealedUnreadImage_forwardsTemporaryProxyEditsToPrompt", async () => {
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const replacement = { type: "image", mimeType: "image/png", data: "edited" } satisfies typeof image;
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string");
				Object.seal(user.content);
				const view = new Proxy(user.content, {});
				view[0] = replacement;
			});
		});
		vi.mocked(readSync).mockClear();
		const prompt = await runner.emitContext([message]);
		const [user] = prompt;
		assert(user.role === "user" && typeof user.content !== "string");
		expect(user.content[0]).toBe(replacement);
		expect(new Proxy(user.content, {})[0]).toBe(replacement);
		expect(Array.from(Object.create(user.content))[0]).toBe(replacement);
		const view = new Proxy(Object.create(user.content), {});
		const inherited: typeof user.content = Object.create(view);
		const content = Array.from(inherited);
		expect(content[0]).toBe(replacement);
		expect(JSON.parse(JSON.stringify(convertToLlm([{ ...user, content }])))[0].content).toEqual([replacement]);
		const local = { ...replacement, data: "local" };
		inherited[0] = local;
		expect(inherited[0]).toBe(local);
		expect(user.content[0]).toBe(replacement);
		expect(JSON.parse(JSON.stringify(convertToLlm(prompt)))[0].content).toEqual([replacement]);
		const [next] = copyContextMessages(copyContextMessages(prompt));
		assert(next.role === "user" && typeof next.content !== "string");
		expect(next.content[0]).toEqual(replacement);
		expect(next.content[0]).not.toBe(replacement);
		expect(readSync).not.toHaveBeenCalled();
		expect(message.content[0]).toBe(image);
		expect(image.data).toBe(data);
	});

	it("emitContext_readOnlyProxy_allowsImageReadsAndSubsequentEdits", async () => {
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string");
				const view = new Proxy(user.content, { defineProperty: () => false });
				const block = view[0];
				assert(block.type === "image" && block.data === data);
				block.data = "edited";
			});
		});
		const [user] = await runner.emitContext([message]);
		assert(user.role === "user" && typeof user.content !== "string" && user.content[0].type === "image");
		expect(user.content[0].data).toBe("edited");
		expect(image.data).toBe(data);
	});

	it("emitContext_readOnlyImageData_keepsBytes", { skip: process.platform === "win32" }, async () => {
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string");
				Object.defineProperty(user.content[0], "data", { writable: false });
			});
		});
		const data = "A".repeat(100_000);
		const { message } = sessionImageMessage(data);
		const [copy] = await runner.emitContext([message]);
		assert(copy.role === "user" && typeof copy.content !== "string" && copy.content[0].type === "image");
		const image = copy.content[0];
		expect(() => {
			image.data = "edited";
		}).toThrow(TypeError);
		expect(JSON.parse(JSON.stringify(copy))).toEqual(structuredClone(message));
		expect(structuredClone(image).data).toBe(data);
	});

	it("emitContext_nonconfigurableImageData_editsOnlyPromptData", { skip: process.platform === "win32" }, async () => {
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string" && user.content[0].type === "image");
				Object.defineProperty(user.content[0], "data", { configurable: false });
				user.content[0].data = "edited";
			});
		});
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const [copy] = await runner.emitContext([message]);
		assert(copy.role === "user" && typeof copy.content !== "string" && copy.content[0].type === "image");
		const edited = copy.content[0];
		expect(edited.data).toBe("edited");
		const next = copyDetails(edited);
		Object.seal(edited).data = "again";
		expect(edited.data).toBe("again");
		expect(next.data).toBe("edited");
		expect(image.data).toBe(data);
	});

	it("emitContext_nonEnumerableImageData_staysHiddenAfterEdit", { skip: process.platform === "win32" }, async () => {
		const runner = await createRunner((pi) => {
			pi.on("context", ({ messages: [user] }) => {
				assert(user.role === "user" && typeof user.content !== "string" && user.content[0].type === "image");
				Object.defineProperty(user.content[0], "data", { enumerable: false });
				user.content[0].data = "edited";
			});
		});
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const [copy] = await runner.emitContext([message]);
		assert(copy.role === "user" && typeof copy.content !== "string" && copy.content[0].type === "image");
		const edited = copy.content[0];
		expect(edited.data).toBe("edited");
		expect(JSON.parse(JSON.stringify(edited))).not.toHaveProperty("data");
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
});

function copyDetails<T>(details: T): T {
	const message = {
		role: "custom",
		customType: "test",
		content: "",
		display: false,
		details,
		timestamp: 0,
	} satisfies CustomMessage<T>;
	return (copyContextMessages([message])[0] as typeof message).details;
}

describe("copyContextMessages", () => {
	it("copyContextMessages_frozenSparseGraph_keepsHolesCyclesAndOwnProtoKey", () => {
		const shared = { value: 1 };
		const sparse = Object.assign(new Array<unknown>(5), { extra: shared });
		sparse[1] = shared;
		sparse[2] = sparse;
		const source = Object.freeze({ ["__proto__"]: shared, sparse, [Symbol()]: () => {} });
		const copy = copyDetails(source);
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

	it("copyContextMessages_descriptorCopy_isolatesImageEdits", { skip: process.platform === "win32" }, () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(image)) as typeof image;
		Object.seal(image).data = "source";
		expect(copy.data).toBe(data);
		const prompt = copyDetails(copy);
		expect(JSON.parse(JSON.stringify(copy))).toEqual({ type: "image", mimeType: "image/png", data });
		expect(structuredClone(copy).data).toBe(data);
		Object.seal(copy).data = "copy";
		expect(image.data).toBe("source");
		expect(copy.data).toBe("copy");
		expect(prompt.data).toBe(data);

		const untouched = sessionImageMessage(data).image;
		vi.mocked(readSync).mockClear();
		const next = copyDetails({ copy, untouched });
		expect(next.copy.data).toBe("copy");
		expect(readSync).not.toHaveBeenCalled();
		expect(next.untouched.data).toBe(data);
	});

	it("copyContextMessages_nonStringOverride_getterSeesImageBytes", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const edited: { data: unknown } = Object.seal(sessionImageMessage(data).image);
		edited.data = {
			get bytes() {
				return image.data;
			},
		};
		const copy = copyDetails({ edited, image });
		expect(copy.edited.data).toEqual({ bytes: data });
	});

	it("copyContextMessages_copyAfterSealedEdit_isolatesEdits", { skip: process.platform === "win32" }, () => {
		const { image } = sessionImageMessage("A".repeat(100_000));
		Object.seal(image).data = "edited";
		const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(image)) as typeof image;
		expect(JSON.parse(JSON.stringify(copy)).data).toBe("edited");
		image.data = "source";
		expect(copy.data).toBe("edited");
		const prompt = copyDetails(copy);
		copy.data = "copy";
		expect(prompt.data).toBe("edited");
		prompt.data = "prompt";
		expect(image.data).toBe("source");
		expect(copy.data).toBe("copy");
		expect(prompt.data).toBe("prompt");
	});

	it("copyContextMessages_sealedPromptImage_copiesBytesAtDescriptorCopyTime", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const prompt = copyDetails(image);
		const before = Object.defineProperties({}, Object.getOwnPropertyDescriptors(prompt)) as typeof image;
		Object.seal(prompt).data = "first";
		const after = Object.defineProperties({}, Object.getOwnPropertyDescriptors(prompt)) as typeof image;
		prompt.data = "second";
		expect(before.data).toBe(data);
		expect(after.data).toBe("first");
		expect(image.data).toBe(data);
	});

	it("copyContextMessages_unreadImages_allowsArrayEditsWithoutReadingReplacedBytes", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const replacement = { ...image, data: "replacement" };
		vi.mocked(readSync).mockClear();
		const blocks = copyDetails([image, image, image, image]);
		blocks[0] = replacement;
		Reflect.deleteProperty(blocks, 1);
		blocks.length = 3;
		expect(readSync).not.toHaveBeenCalled();
		expect(blocks.splice(2, 1)[0].data).toBe(data);
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toBe(replacement);
		expect(Object.hasOwn(blocks, 1)).toBe(false);
	});

	it("copyContextMessages_sealedReadOnlyProxy_rejectsReplacementAndKeepsAliases", () => {
		const data = "A".repeat(100_000);
		const { message, image } = sessionImageMessage(data);
		const prompt = copyContextMessages([{ ...message, content: [image, image] }]);
		const [user] = prompt;
		assert(user.role === "user" && typeof user.content !== "string");
		const view = new Proxy(Object.seal(user.content), { defineProperty: () => false });
		vi.mocked(readSync).mockClear();
		expect(() => {
			view[0] = { type: "image", mimeType: "image/png", data: "rejected" };
		}).toThrow(TypeError);
		expect(readSync).not.toHaveBeenCalled();
		expect(view[0]).toBe(user.content[1]);
		expect(user.content[0]).toBe(user.content[1]);
		expect(JSON.parse(JSON.stringify(convertToLlm(prompt)))[0].content).toEqual([image, image]);
		expect(image.data).toBe(data);
	});

	it("copyContextMessages_cyclicProxyPrototype_keepsSealedReplacement", () => {
		const { image } = sessionImageMessage("A".repeat(100_000));
		const sealed = Object.seal(copyDetails([image]));
		const replacement = { type: "image", mimeType: "image/png", data: "edited" } satisfies typeof image;
		sealed[0] = replacement;
		const getPrototypeOf = vi.fn((): object | null => null);
		const view = new Proxy(Object.create(sealed), { getPrototypeOf });
		getPrototypeOf.mockReturnValueOnce(view);
		expect(Array.from(Object.create(view))[0]).toBe(replacement);
	});

	it("copyContextMessages_sealedAndFrozenArrays_preservesReplacementsAndAliases", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const { sealed, frozen } = copyDetails({ sealed: [image, image], frozen: [image] });
		Object.seal(sealed);
		Object.freeze(frozen);
		const sealedDraft: typeof sealed = Object.create(sealed);
		const frozenDraft: typeof frozen = Object.create(frozen);
		const replacement = { type: "image", mimeType: "image/png", data: "replacement" } satisfies typeof image;
		vi.mocked(readSync).mockClear();
		sealedDraft[0] = replacement;
		expect(sealedDraft[0]).toBe(replacement);
		expect(() => {
			frozenDraft[0] = replacement;
		}).toThrow(TypeError);
		expect(Object.hasOwn(frozenDraft, 0)).toBe(false);
		expect(readSync).not.toHaveBeenCalled();

		const original = sealed[0];
		expect(original).not.toBe(replacement);
		const copy: (typeof image | undefined)[] = [];
		Object.defineProperties(copy, Object.getOwnPropertyDescriptors<object>(sealed));
		expect(copy[0]).toBe(original);
		const unread: typeof sealed = [];
		Object.defineProperties(unread, Object.getOwnPropertyDescriptors<object>(copy));

		copy[0] = replacement;
		expect(copy[0]).toBe(replacement);
		expect(sealed[0]).toBe(original);
		copy[0] = undefined;
		sealed[0] = replacement;
		expect(copy[0]).toBeUndefined();
		expect(Array.from(Object.create(copy))[0]).toBeUndefined();
		expect(Array.from(Object.create(sealed))[0]).toBe(replacement);
		expect(unread[0]).toBe(original);
		expect(() => {
			frozen[0] = replacement;
		}).toThrow(TypeError);
		expect(sealed[0]).toBe(replacement);
		expect(sealed[1]).toBe(frozen[0]);

		const next = copyDetails(copyDetails({ sealed, copy, unread, replacement }));
		expect(next.sealed[0]).toBe(next.replacement);
		expect(next.copy[0]).toBeUndefined();
		expect(next.unread[0]).toBe(next.sealed[1]);
		frozen[0].data = "prompt";
		expect(sealed[1].data).toBe("prompt");
		expect(image.data).toBe(data);
	});

	it("copyContextMessages_nativeContainers_preservesMapAndBufferAliases", () => {
		const key = { id: 1 };
		const bytes = new Uint8Array([2, 3]);
		const copy = copyDetails({ key, map: new Map([[key, bytes]]), bytes, buffer: bytes.buffer });
		expect(copy.key).not.toBe(key);
		expect(copy.map.get(copy.key)).toBe(copy.bytes);
		expect(copy.bytes.buffer).toBe(copy.buffer);
		expect(copy.buffer).not.toBe(bytes.buffer);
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

	it("copyContextMessages_nativeValuesWithChangedPrototypes_preservesInternalState", () => {
		const key = { id: 1 };
		const map = new Map([[key, 1]]);
		Object.setPrototypeOf(map, null);
		const copy = copyDetails({ key, map });
		expect(copy.key).not.toBe(key);
		expect(copy.map.get(copy.key)).toBe(1);
		const set = new Set([2]);
		for (const prototype of [Object.prototype, runInNewContext("Object.prototype")]) {
			Object.setPrototypeOf(set, prototype);
			expect(copyDetails(set).has(2)).toBe(true);
		}
		const bytes = new Uint8Array([3]);
		Object.setPrototypeOf(bytes, null);
		expect(copyDetails(bytes)).toStrictEqual(new Uint8Array([3]));

		for (const prototype of [null, Object.prototype]) {
			const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
			Object.setPrototypeOf(module, prototype);
			Object.assign(module, { extra: true });
			const cloned = copyDetails({ nested: [module], alias: module });
			expect(cloned.alias).not.toBe(module);
			expect(cloned.nested[0]).toBe(cloned.alias);
			expect(WebAssembly.Module.exports(cloned.alias)).toEqual([]);
		}
	});

	it("copyContextMessages_sharedWasmMemory_matchesNativeBytesAndAliases", () => {
		for (const prototype of [WebAssembly.Memory.prototype, null, Object.prototype]) {
			const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
			const bytes = new Uint8Array(memory.buffer);
			bytes[0] = 42;
			Object.setPrototypeOf(memory, prototype);
			const details = { memory, alias: memory };
			const native = structuredClone(details);
			const copy = copyDetails(details);
			expect(copy.memory === copy.alias).toBe(native.memory === native.alias);
			bytes[1] = 17;
			for (const key of ["memory", "alias"] as const) {
				expect(copy[key]).not.toBe(memory);
				expect(copy[key].buffer.byteLength).toBe(native[key].buffer.byteLength);
				expect(new Uint8Array(copy[key].buffer, 0, 2)).toEqual(new Uint8Array(native[key].buffer, 0, 2));
			}
		}
	});

	it("copyContextMessages_unsharedWasmMemory_throwsAndLeavesImageReadersUsable", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const error = expect.objectContaining({ name: "DataCloneError" });
		for (const prototype of [WebAssembly.Memory.prototype, null, Object.prototype]) {
			const memory = new WebAssembly.Memory({ initial: 1 });
			Object.setPrototypeOf(memory, prototype);
			const prompt = copyDetails([image]);
			expect(() => structuredClone(memory)).toThrow(error);
			expect(() => copyDetails({ image, prompt, memory })).toThrow(error);
			expect(image.data).toBe(data);
			expect(prompt[0].data).toBe(data);
		}
	});

	it("copyContextMessages_getterInMapWithNullPrototype_seesImageBytesDuringNestedCopy", () => {
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const prompt = copyDetails([image]);
		const nested = {
			get values() {
				return [image.data, prompt[0].data, copyDetails([image])[0].data];
			},
		};
		const map = new Map([["nested", nested]]);
		Object.setPrototypeOf(map, null);
		const copy = copyDetails({ image, prompt, map });
		expect(copy.map.get("nested")?.values).toEqual([data, data, data]);
		expect(copy.image.data).toBe(data);
		expect(copy.prompt[0].data).toBe(data);
	});

	it("copyContextMessages_extensionGetter_readsOnceAndPropagatesErrors", () => {
		const read = vi.fn(() => "value");
		const details = {
			get field() {
				return read();
			},
			date: new Date(0),
		};
		expect(copyDetails(details)).toEqual({ field: "value", date: new Date(0) });
		expect(read).toHaveBeenCalledTimes(1);
		const error = new Error("extension error");
		read.mockImplementation(() => {
			throw error;
		});
		expect(() => copyDetails(details)).toThrow(error);
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("copyContextMessages_unsupportedValues_throwsWithoutInspectingProxies", () => {
		const trap = vi.fn(() => null);
		const proxy = new Proxy({}, { getPrototypeOf: trap });
		for (const value of [proxy, Symbol(), () => {}, new WeakMap()]) {
			expect(() => copyDetails({ value })).toThrow(expect.objectContaining({ name: "DataCloneError" }));
		}
		expect(copyDetails(Object.create(proxy))).toEqual({});
		expect(trap).not.toHaveBeenCalled();
	});

	it("copyContextMessages_deepDictionary_keepsExtendedImageLazy", () => {
		type Node = { child?: Node; value?: string };
		const leaf: Node = Object.create(null);
		leaf.value = "leaf";
		let root = leaf;
		for (let i = 0; i < 512; i++) root = { child: root };
		const data = "A".repeat(100_000);
		const { image } = sessionImageMessage(data);
		const extended = Object.assign(image, { extra: leaf });
		const dictionary: unknown = runInNewContext("({ value: 1 })");
		vi.mocked(readSync).mockClear();
		const first = copyDetails({ root, dictionary, image: extended, alias: [extended] });
		const copy = copyDetails(first);
		expect(copy.dictionary).not.toBe(dictionary);
		expect(copy.dictionary).toEqual({ value: 1 });
		expect(readSync).not.toHaveBeenCalled();
		expect(copy.alias[0]).toBe(copy.image);
		if (process.platform !== "win32") expect(readSync).toHaveBeenCalledOnce();
		let node = copy.root;
		while (node.child) node = node.child;
		expect(node).toBe(copy.image.extra);
		expect(node).not.toBe(leaf);
		expect(Object.getPrototypeOf(node)).toBe(Object.prototype);
		expect(node.value).toBe("leaf");
		copy.image.data = "edited";
		expect(copy.alias[0].data).toBe("edited");
		const cloned = structuredClone(first);
		expect(cloned.alias[0]).toBe(cloned.image);
		expect(cloned.image.data).toBe(data);
		expect(image.data).toBe(data);
	});
});
