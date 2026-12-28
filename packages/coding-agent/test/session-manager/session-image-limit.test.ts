import type * as Fs from "node:fs";
import { strict as assert } from "assert";
import { openSync } from "fs";
import { expect, it, vi } from "vitest";
import { SessionImages } from "../../src/core/session-image.ts";
import type { SessionMessageEntry } from "../../src/core/session-manager.ts";

vi.mock("fs", async (importOriginal) => {
	const fs = await importOriginal<typeof Fs>();
	return { ...fs, openSync: vi.fn(fs.openSync) };
});

it("sessionImages_32OpenSnapshots_keepsNextImageEager", { skip: process.platform === "win32" }, () => {
	const data = "z".repeat(100_000);
	const entry: SessionMessageEntry = {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: [{ type: "image", mimeType: "image/png", data }], timestamp: 0 },
	};
	function storeImage() {
		const stored = new SessionImages().store(entry, data.length);
		assert(stored.type === "message" && stored.message.role === "user" && typeof stored.message.content !== "string");
		const [image] = stored.message.content;
		assert(image.type === "image");
		return image;
	}
	const images = Array.from({ length: 32 }, storeImage);
	const next = storeImage();
	const opens = vi.mocked(openSync).mock.calls.filter(([, flags]) => flags === "wx+");
	expect(opens).toHaveLength(32);
	expect(Object.getOwnPropertyDescriptor(next, "data")?.value).toBe(data);
	for (const image of images) {
		expect(Object.getOwnPropertyDescriptor(image, "data")?.get).toBeDefined();
		expect(image.data).toBe(data);
	}
});
