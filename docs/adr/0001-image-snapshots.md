# Commit image data one entry at a time

Pi reads large historical images on demand from a private snapshot so edits to the session file cannot change them. If the second image in an entry fails to write, keeping the first wastes space because Pi still needs the original entry in memory. Pi advances the committed length only after it writes all the entry’s large images and prepares their readers.

## Consequences

On failure, Pi stops writing and keeps this entry and later entries in memory. If no entry is complete, Pi releases the snapshot immediately. Otherwise, it tries to shorten only the snapshot to its committed length. Earlier images remain readable even if unused bytes must stay until the last reader releases the snapshot.

One owner closes the file and releases its slot exactly once. Pi allows at most 32 open snapshots. A close error must not end the session, and retrying could close a different file if the system has reused the file number.

## Editing images

History keeps a reader on `image.data` so displaying text or checking an image’s type does not read the bytes. In a plain prompt copy, Pi instead defers each reference to that image. The first access returns an ordinary image with a writable string. Other references in that prompt share the same image, not the one in history. This lets extensions seal, freeze or redefine image properties without changing history or later requests.

Use session edits to change history. Redefining `data` on a borrowed historical image, or changing the property kind of an unread prompt reference (for example, `Object.defineProperty(content, "0", { writable: false })`), is not supported. JavaScript replaces the accessor with `undefined` without calling it when no value is supplied. Making the reference nonconfigurable would prevent normal deletion and splicing; a proxy would break native `structuredClone`.

Read a prompt image before copying its descriptors or changing its properties. A copied historical accessor that is already nonconfigurable at first read cannot tell which sealed edit preceded the copy. A sealed metadata object containing only unread image accessors is also indistinguishable from a frozen object, so Pi rejects replacing its references. A sealed content array still has a writable length and allows replacement.

If you seal a prompt array before reading an image, its nonconfigurable accessor stays in place even after a read. Copying its descriptor copies the accessor, not the array’s replacement. Each array starts with the same original prompt image and can replace that reference independently. To copy the current values, use `[...content]` instead.

A temporary `new Proxy(content, {})` forwards reads and writes of a sealed image slot to the original prompt array. JavaScript does not expose the proxy’s target, so Pi cannot distinguish that view from a proxy around a descriptor copy with the same nonconfigurable accessor. Access descriptor copies directly, without a proxy, to keep their edits independent.
