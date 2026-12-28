import { strict as assert } from "assert";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyContextMessages } from "../../src/core/extensions/context-messages.ts";
import { SessionImages } from "../../src/core/session-image.ts";
import { CURRENT_SESSION_VERSION, findMostRecentSession, SessionManager } from "../../src/core/session-manager.ts";

function writeSession(dir: string, ...data: string[]) {
	const session = SessionManager.create(dir, dir);
	session.appendMessage({ role: "user", content: "read", timestamp: 1 });
	const id = session.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		content: [
			{ type: "text", text: "before images" },
			...data.map((value) => ({ type: "image" as const, data: value, mimeType: "image/png" })),
		],
		details: { data: "not an image" },
		isError: false,
		timestamp: 2,
	});
	const path = session.getSessionFile();
	assert(path);
	return { path, id, original: session.getEntries() };
}

function toolImages(session: SessionManager) {
	const result = session.buildSessionContext().messages.find((message) => message.role === "toolResult");
	assert(result);
	return result.content.filter((block) => block.type === "image");
}

describe("session images", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-session-images-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("sessionManager_migrationWithLargeImage_keepsImageEagerAndPreservesAllEntries", () => {
		const data = "x".repeat(100_000);
		const { path, original } = writeSession(dir, data);
		const header = { type: "session", version: 2, id: "legacy", timestamp: new Date(0).toISOString(), cwd: dir };
		const entries = original.map((entry) => `${JSON.stringify(entry)}\n`).join("");
		writeFileSync(path, `${JSON.stringify(header)}\n${entries}`);
		const session = SessionManager.open(path, dir);
		expect(Object.getOwnPropertyDescriptor(toolImages(session)[0], "data")?.value).toBe(data);
		const migrated = { ...header, version: CURRENT_SESSION_VERSION };
		expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(migrated)}\n${entries}`);
	});

	it("sessionManager_reopenedEditAndCustomImages_projectsLazyImagesAndPreservesHistory", () => {
		const session = SessionManager.create(dir, dir);
		const original = { role: "user" as const, content: "original", timestamp: 1 };
		const id = session.appendMessage(original);
		const replacement = { type: "image" as const, mimeType: "image/png", data: "R".repeat(100_000) };
		const custom = { ...replacement, data: "C".repeat(100_000) };
		const inline = { ...replacement, data: "I".repeat(100_000) };
		session.appendContextEdit(id, { content: [replacement] });
		session.appendCustomMessageEntry("attachment", [custom], true);
		session.appendMessage({ role: "custom", customType: "inline", content: [inline], display: false, timestamp: 2 });
		const path = session.getSessionFile();
		assert(path);

		const reopened = SessionManager.open(path, dir);
		const { messages } = reopened.buildSessionContext();
		expect(messages).toMatchObject([
			{ role: "user", content: [replacement], timestamp: 1 },
			{ role: "custom", customType: "attachment", content: [custom], display: true },
			{ role: "custom", customType: "inline", content: [inline], display: false },
		]);
		if (process.platform !== "win32") {
			for (const message of messages) {
				assert((message.role === "user" || message.role === "custom") && typeof message.content !== "string");
				expect(Object.getOwnPropertyDescriptor(message.content[0], "data")?.get).toBeDefined();
			}
		}
		expect(reopened.getEntry(id)).toMatchObject({ message: original });
		expect(JSON.parse(JSON.stringify(reopened.getEntries()))).toEqual(session.getEntries());
	});

	it("sessionManager_sourceTruncatedAndReplaced_preservesImageBytesAcrossBranchAndReload", () => {
		const first = "A".repeat(1024 * 1024);
		const last = `${"B".repeat(100_000)}\n界\ud800`;
		const { path, id, original } = writeSession(dir, first, "small", last);
		truncateSync(path, statSync(path).size - 1);
		vi.stubEnv("TMPDIR", dir);
		const files = readdirSync(dir);
		const session = SessionManager.open(path, dir);
		expect(readdirSync(dir)).toEqual(files);
		const moved = join(dir, "moved.jsonl");
		renameSync(path, moved);
		truncateSync(moved);
		writeFileSync(path, "replacement");

		const [image, small, other] = toolImages(session);
		if (process.platform !== "win32") {
			expect(Object.getOwnPropertyDescriptor(image, "data")?.get).toBeDefined();
			expect(Object.getOwnPropertyDescriptor(other, "data")?.get).toBeDefined();
		}
		expect(Object.getOwnPropertyDescriptor(small, "data")?.value).toBe("small");
		expect(other.data).toBe(last);
		expect(JSON.parse(JSON.stringify(session.getEntries()))).toEqual(original);
		const branch = session.createBranchedSession(id);
		assert(branch);
		session.appendMessage({ role: "user", content: [image], timestamp: 3 });
		session.setSessionFile(branch);
		expect(session.getEntries().slice(0, 2)).toEqual(original);
		expect(session.buildSessionContext().messages.at(-1)).toMatchObject({ content: [{ data: first }] });
		image.data = "overridden";
		expect(image.data).toBe("overridden");
		expect(toolImages(session)[0].data).toBe(first);
	});

	it("copyContextMessages_frozenImage_keepsIndependentWritableData", { skip: process.platform === "win32" }, () => {
		const data = "x".repeat(100_000);
		const { path } = writeSession(dir, data);
		const [source] = toolImages(SessionManager.open(path, dir));
		Object.freeze(source);
		expect(() => {
			source.data = "blocked";
		}).toThrow(TypeError);
		const [message] = copyContextMessages([{ role: "user", content: [source], timestamp: 0 }]);
		assert(message.role === "user" && typeof message.content !== "string");
		const [copy] = message.content;
		expect(copy).toEqual(source);
		Object.assign(copy, { mimeType: "image/jpeg", data: "edited" });
		expect(copy).toEqual({ type: "image", mimeType: "image/jpeg", data: "edited" });
		expect(source.data).toBe(data);
		Object.freeze(copy);
		expect(() => Object.assign(copy, { data: "blocked" })).toThrow(TypeError);
		expect(structuredClone(copy)).toEqual({ type: "image", mimeType: "image/jpeg", data: "edited" });
	});

	it("sessionManager_noTemporaryStorage_keepsOriginalImageData", () => {
		const data = "y".repeat(100_000);
		const { path } = writeSession(dir, data);
		vi.stubEnv("TMPDIR", join(dir, "missing"));
		const [image] = toolImages(SessionManager.open(path, dir));
		expect(Object.getOwnPropertyDescriptor(image, "data")?.value).toBe(data);
	});

	it("sessionManager_snapshotReadFailsAfterUserEntry_preservesSourceAndHidesBothForks", () => {
		const { path, id, original } = writeSession(dir, "z".repeat(100_000));
		const files = readdirSync(dir);
		const error = new Error("snapshot read failed");
		const store = SessionImages.prototype.store;
		vi.spyOn(SessionImages.prototype, "store").mockImplementation(function (this: SessionImages, entry, length) {
			const stored = store.call(this, entry, length);
			if (stored.id !== id) return stored;
			assert(stored.type === "message" && stored.message.role === "toolResult");
			const image = stored.message.content.find((block) => block.type === "image");
			assert(image);
			Object.defineProperty(image, "data", {
				get() {
					const pending = readdirSync(dir).find((file) => !files.includes(file));
					assert(pending);
					const staged = join(dir, pending);
					if (process.platform !== "win32") expect(statSync(staged).mode & 0o777).toBe(0o600);
					expect(JSON.parse(readFileSync(staged, "utf8").split("\n")[1])).toEqual(original[0]);
					expect(findMostRecentSession(dir)).toBe(path);
					throw error;
				},
			});
			return stored;
		});
		const session = SessionManager.open(path, dir);
		const header = session.getHeader();
		const leaf = session.appendSessionInfo("after image");
		expect(() => session.createBranchedSession(id)).toThrow(error);
		expect(session.getSessionFile()).toBe(path);
		expect(session.getHeader()).toBe(header);
		expect(session.getSessionId()).toBe(header?.id);
		expect(session.getLeafId()).toBe(leaf);
		expect(session.getEntry(leaf)).toMatchObject({ name: "after image" });
		expect(readdirSync(dir)).toEqual(files);
		expect(() => SessionManager.forkFrom(path, dir, dir)).toThrow(error);
		expect(readdirSync(dir)).toEqual(files);
		expect(findMostRecentSession(dir)).toBe(path);
	});

	it("sessionManager_forkDestinationExists_preservesExistingFile", () => {
		const { path } = writeSession(dir, "image");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const options = { id: "collision" };
			const existing = SessionManager.create(dir, dir, options).getSessionFile();
			assert(existing);
			writeFileSync(existing, "existing");
			const files = readdirSync(dir);
			expect(() => SessionManager.forkFrom(path, dir, dir, options)).toThrow(
				expect.objectContaining({ code: "EEXIST" }),
			);
			expect(readFileSync(existing, "utf8")).toBe("existing");
			expect(readdirSync(dir)).toEqual(files);
		} finally {
			vi.useRealTimers();
		}
	});
});
