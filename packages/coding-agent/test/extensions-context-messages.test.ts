import { strict as assert } from "node:assert";
import { runInNewContext } from "node:vm";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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
		const { message, image } = sessionImageMessage(data);
		const [copy] = await runner.emitContext([message]);
		assert(copy.role === "user" && typeof copy.content !== "string" && copy.content[0].type === "image");
		expect(Object.getOwnPropertyDescriptor(copy.content[0], "data")?.get).toBeDefined();
		copy.content[0].data = "changed";
		expect(image.data).toBe(data);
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
		const prompt = copyDetails(copy);
		expect(Object.getOwnPropertyDescriptor(prompt, "data")?.get).toBeDefined();
		Object.seal(image).data = "source";
		expect(copy.data).toBe(data);
		expect(JSON.parse(JSON.stringify(copy))).toEqual({ type: "image", mimeType: "image/png", data });
		expect(structuredClone(copy).data).toBe(data);
		Object.seal(copy).data = "copy";
		expect(image.data).toBe("source");
		expect(copy.data).toBe("copy");
		expect(prompt.data).toBe(data);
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

	it("copyContextMessages_nativeContainers_preservesMapAndBufferAliases", () => {
		const key = { id: 1 };
		const bytes = new Uint8Array([2, 3]);
		const copy = copyDetails({ key, map: new Map([[key, bytes]]), bytes, buffer: bytes.buffer });
		expect(copy.key).not.toBe(key);
		expect(copy.map.get(copy.key)).toBe(copy.bytes);
		expect(copy.bytes.buffer).toBe(copy.buffer);
		expect(copy.buffer).not.toBe(bytes.buffer);
	});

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

		const { WebAssembly } = globalThis as unknown as {
			WebAssembly: { Module: { new (moduleBytes: Uint8Array): object; exports(value: object): unknown[] } };
		};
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
		const copy = copyDetails({ root, dictionary, image: extended });
		expect(copy.dictionary).not.toBe(dictionary);
		expect(copy.dictionary).toEqual({ value: 1 });
		if (process.platform !== "win32") {
			expect(Object.getOwnPropertyDescriptor(copy.image, "data")?.get).toBeDefined();
		}
		let node = copy.root;
		while (node.child) node = node.child;
		expect(node).toBe(copy.image.extra);
		expect(node).not.toBe(leaf);
		expect(Object.getPrototypeOf(node)).toBe(Object.prototype);
		expect(node.value).toBe("leaf");
		copy.image.data = "edited";
		expect(image.data).toBe(data);
	});
});
