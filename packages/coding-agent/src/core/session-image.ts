import { randomUUID } from "crypto";
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, unlinkSync, writeSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { FileEntry } from "./session-manager.ts";

const MIN_IMAGE_LENGTH = 64 * 1024;
const MAX_OPEN_SNAPSHOTS = 32;
let openSnapshots = 0;
const snapshots = new FinalizationRegistry<number>(releaseSnapshot);

function releaseSnapshot(fd: number): void {
	openSnapshots--;
	try {
		closeSync(fd);
	} catch {}
}

export class SessionImages {
	private snapshot?: ImageSnapshot;
	private isDisabled = process.platform === "win32";

	store(entry: FileEntry, lineLength: number): FileEntry {
		if (lineLength < MIN_IMAGE_LENGTH || this.isDisabled) return entry;
		const content = imageContent(entry);
		if (!content?.some(isLargeImage)) return entry;

		try {
			const images = new Map<number, string>();
			const metadata = JSON.stringify(entry, function (this: unknown, key, value: unknown) {
				if (this === content && isLargeImage(value)) {
					images.set(Number(key), value.data);
					return { ...value, data: "" };
				}
				if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
					throw new Error("Session metadata cannot round-trip through JSON");
				}
				return value;
			});
			const detached: FileEntry = JSON.parse(metadata);
			const blocks = imageContent(detached);
			if (!blocks) return entry;
			this.snapshot ??= new ImageSnapshot();
			this.snapshot.writeEntry(blocks, images);
			return detached;
		} catch {
			this.snapshot = undefined;
			this.isDisabled = true;
			return entry;
		}
	}
}

class ImageSnapshot {
	private readonly fd: number;
	private committedLength = 0;

	constructor() {
		if (openSnapshots >= MAX_OPEN_SNAPSHOTS) throw new Error("Too many session image snapshots");
		const path = join(tmpdir(), `pi-images-${randomUUID()}`);
		this.fd = openSync(path, "wx+", 0o600);
		openSnapshots++;
		try {
			unlinkSync(path);
			if (fstatSync(this.fd).nlink !== 0) throw new Error("Session image snapshot is not private");
			snapshots.register(this, this.fd, this);
		} catch (error) {
			releaseSnapshot(this.fd);
			throw error;
		}
	}

	writeEntry(blocks: object[], images: ReadonlyMap<number, string>): void {
		let position = this.committedLength;
		try {
			for (const [index, data] of images) {
				const encoding = Buffer.byteLength(data) === data.length ? "utf8" : "utf16le";
				const bytes = Buffer.from(data, encoding);
				for (let n = 0; n < bytes.length; ) {
					const written = writeSync(this.fd, bytes, n, bytes.length - n, position + n);
					if (!written) throw new Error("Incomplete session image snapshot");
					n += written;
				}
				defineImageData(blocks[index], this.reader(position, bytes.length, encoding));
				position += bytes.length;
			}
			this.committedLength = position;
		} catch (error) {
			if (this.committedLength === 0) {
				snapshots.unregister(this);
				releaseSnapshot(this.fd);
			} else {
				try {
					ftruncateSync(this.fd, this.committedLength);
				} catch {}
			}
			throw error;
		}
	}

	private reader(start: number, length: number, encoding: BufferEncoding): () => string {
		return () => {
			const bytes = Buffer.allocUnsafe(length);
			for (let n = 0; n < length; ) {
				const read = readSync(this.fd, bytes, n, length - n, start + n);
				if (!read) throw new Error("Unexpected end of session image snapshot");
				n += read;
			}
			return bytes.toString(encoding);
		};
	}
}

function imageContent(entry: FileEntry): object[] | undefined {
	let content: unknown;
	if (entry.type === "message") {
		const message = entry.message;
		if (message?.role === "user" || message?.role === "toolResult" || message?.role === "custom") {
			content = message.content;
		}
	} else if (entry.type === "custom_message") {
		content = entry.content;
	} else if (entry.type === "context_edit") {
		content = entry.replacement?.content;
	}
	return Array.isArray(content) ? content : undefined;
}

function isLargeImage(block: unknown): block is { type: "image"; data: string } {
	return (
		block !== null &&
		typeof block === "object" &&
		"type" in block &&
		block.type === "image" &&
		"data" in block &&
		typeof block.data === "string" &&
		block.data.length >= MIN_IMAGE_LENGTH
	);
}

type ImageReader = { read: () => string };
type ImageAccessor = { readerFor(receiver: object): ImageReader; set(value: string): void };
const imageAccessors = new WeakMap<() => unknown, ImageAccessor>();

function defineImageData(block: object, read: () => string): void {
	const owner = { read };
	const readers = new WeakMap([[block, owner]]);

	function readerFor(receiver: object): ImageReader {
		const reader = readers.get(receiver);
		if (reader) return reader;
		const copy = { read: Object.getOwnPropertyDescriptor(receiver, "data")?.configurable ? read : owner.read };
		readers.set(receiver, copy);
		return copy;
	}

	function getImageData(this: object): string {
		return readerFor(this).read();
	}

	function setImageData(this: object, value: string): void {
		const descriptor = Object.getOwnPropertyDescriptor(this, "data");
		if (descriptor?.configurable === false) {
			if (Object.isFrozen(this)) throw new TypeError("Cannot edit frozen image data");
			readerFor(this).read = () => value;
			return;
		}
		Object.defineProperty(this, "data", {
			value,
			writable: true,
			configurable: true,
			enumerable: descriptor?.enumerable ?? true,
		});
	}

	imageAccessors.set(getImageData, { readerFor, set: setImageData });
	Object.defineProperty(block, "data", { get: getImageData, set: setImageData, configurable: true, enumerable: true });
}

export function sessionImageReader(source: object): (() => string) | undefined {
	const data = Object.getOwnPropertyDescriptor(source, "data");
	if (!data?.enumerable || !data.get) return undefined;
	const accessor = imageAccessors.get(data.get);
	if (!accessor || data.set !== accessor.set) return undefined;
	return accessor.readerFor(source).read;
}
