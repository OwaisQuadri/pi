import type * as Fs from "node:fs";
import { strict as assert } from "assert";
import { closeSync, fstatSync, ftruncateSync, openSync, writeSync } from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionImages } from "../../src/core/session-image.ts";
import type { FileEntry, SessionMessageEntry } from "../../src/core/session-manager.ts";

const pending = vi.hoisted(() => {
	const callbacks = new Map<object, () => void>();
	class TestRegistry<T> {
		readonly cleanup: (holding: T) => void;

		constructor(cleanup: (holding: T) => void) {
			this.cleanup = cleanup;
		}

		register(_target: object, holding: T, token: object) {
			callbacks.set(token, () => {
				callbacks.delete(token);
				this.cleanup(holding);
			});
		}

		unregister(token: object) {
			return callbacks.delete(token);
		}
	}
	vi.stubGlobal("FinalizationRegistry", TestRegistry);
	return callbacks;
});

vi.mock("fs", async (importOriginal) => {
	const fs = await importOriginal<typeof Fs>();
	return {
		...fs,
		openSync: vi.fn(fs.openSync),
		writeSync: vi.fn(fs.writeSync),
		ftruncateSync: vi.fn(fs.ftruncateSync),
		closeSync: vi.fn((fd: number) => {
			fs.closeSync(fd);
			throw new Error("EDQUOT on close");
		}),
	};
});

vi.unstubAllGlobals();

const data = `prefix${"z".repeat(100_000)}`;
const write =
	vi.mocked<(fd: number, bytes: Buffer, offset: number, length: number, position: number) => number>(writeSync);

function imageEntry(...images: string[]): SessionMessageEntry {
	return {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "user",
			content: images.map((data) => ({ type: "image", mimeType: "image/png", data })),
			timestamp: 0,
		},
	};
}

function firstImage(stored: FileEntry) {
	assert(stored.type === "message" && stored.message.role === "user" && typeof stored.message.content !== "string");
	const [image] = stored.message.content;
	assert(image.type === "image");
	return image;
}

describe("session image snapshots", () => {
	afterEach(() => {
		for (const finalize of pending.values()) finalize();
		vi.resetAllMocks();
	});

	function failSecondEntry() {
		const images = new SessionImages();
		const writeBytes = write.getMockImplementation();
		assert(writeBytes);
		const shortWrite: typeof writeBytes = (fd, bytes, offset, _length, position) =>
			writeBytes(fd, bytes, offset, 7, position);
		write.mockImplementationOnce(shortWrite);
		const earlier = firstImage(images.store(imageEntry(data), data.length));
		expect(Object.getOwnPropertyDescriptor(earlier, "data")?.get).toBeDefined();
		const [fd] = write.mock.calls[0];
		const first = "a".repeat(data.length);
		const failed = imageEntry(first, "b".repeat(data.length));
		let partialLength = 0;
		write
			.mockImplementationOnce(writeBytes)
			.mockImplementationOnce(shortWrite)
			.mockImplementationOnce(() => {
				partialLength = fstatSync(fd).size;
				throw new Error("ENOSPC on write");
			});

		expect(images.store(failed, data.length * 2)).toBe(failed);
		expect(partialLength).toBe(data.length * 2 + 7);
		expect(ftruncateSync).toHaveBeenCalledExactlyOnceWith(fd, data.length);
		expect(Object.getOwnPropertyDescriptor(firstImage(failed), "data")?.value).toBe(first);
		const later = imageEntry(data);
		write.mockClear();
		expect(images.store(later, data.length)).toBe(later);
		expect(write).not.toHaveBeenCalled();
		expect(earlier.data).toBe(data);
		return { fd, partialLength };
	}

	it("sessionImages_partialWrite_discardsWholeEntry", { skip: process.platform === "win32" }, () => {
		const { fd } = failSecondEntry();
		expect(fstatSync(fd).size).toBe(data.length);
	});

	it("sessionImages_truncateFails_keepsEarlierImage", { skip: process.platform === "win32" }, () => {
		vi.mocked(ftruncateSync).mockThrowOnce(new Error("Truncate failed"));
		const { fd, partialLength } = failSecondEntry();
		expect(fstatSync(fd).size).toBe(partialLength);
	});

	it("sessionImages_closeErrors_releaseEachOf32SlotsOnce", { skip: process.platform === "win32" }, () => {
		const entry = imageEntry(data);
		const failed = new SessionImages();
		write.mockReturnValueOnce(0);
		expect(failed.store(entry, data.length)).toBe(entry);
		expect(closeSync).toHaveBeenCalledExactlyOnceWith(write.mock.calls[0][0]);
		expect(pending.size).toBe(0);
		expect(failed.store(entry, data.length)).toBe(entry);

		const storeImage = () => firstImage(new SessionImages().store(entry, data.length));
		const images = Array.from({ length: 32 }, storeImage);
		const next = storeImage();
		const opens = vi.mocked(openSync).mock.calls.filter(([, flags]) => flags === "wx+");
		expect(opens).toHaveLength(33);
		expect(Object.getOwnPropertyDescriptor(next, "data")?.value).toBe(data);
		for (const image of images) {
			expect(Object.getOwnPropertyDescriptor(image, "data")?.get).toBeDefined();
			expect(image.data).toBe(data);
		}

		const [finalize] = pending.values();
		assert(finalize);
		expect(finalize).not.toThrow();
		expect(closeSync).toHaveBeenCalledTimes(2);
		expect(closeSync).toHaveBeenLastCalledWith(write.mock.calls[1][0]);
		expect(Object.getOwnPropertyDescriptor(storeImage(), "data")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(storeImage(), "data")?.value).toBe(data);
	});
});
