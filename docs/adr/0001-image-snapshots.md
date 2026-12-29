# Commit image data one entry at a time

Pi reads large historical images on demand from a private snapshot so edits to the session file cannot change them. If the second image in an entry fails to write, keeping the first wastes space because Pi still needs the original entry in memory. Pi advances the committed length only after it writes all the entry’s large images and prepares their readers.

## Consequences

On failure, Pi stops writing and keeps this entry and later entries in memory. If no entry is complete, Pi releases the snapshot immediately. Otherwise, it tries to shorten only the snapshot to its committed length. Earlier images remain readable even if unused bytes must stay until the last reader releases the snapshot.

One owner closes the file and releases its slot exactly once. Pi allows at most 32 open snapshots. A close error must not end the session, and retrying could close a different file if the system has reused the file number.

## Copying a prompt

For an image in a snapshot, `image.data` reads the bytes on demand. Displaying text or checking an image’s type does not read the bytes. Use session edits to change history. Pi does not support redefining `data` on a borrowed historical image. If you copy the property descriptor of a sealed historical image, the copy takes its value at first read, not at copy time.

Before any `context` or `context_with_system` handler runs, `ExtensionRunner.emitContext` copies all messages together with `structuredClone`. The runtime handles native values, shared references and cycles. Each image in the copy has a writable data string. References to the same image share one copy for that request. An extension can edit the copy without changing history or later requests.

Deferring image reads in the prompt changes how extensions can edit it. For example, one handler can freeze a content array before it reads the first image. A later handler can try `Reflect.set(content, 0, replacement)`. For an ordinary frozen array, `Reflect.set` returns `false`, so the handler can replace the whole array. A setter that throws instead stops the handler before it can make that replacement.

The snapshot still saves memory at startup. Each request can use more memory because Pi reads the images even if a handler later removes them. If an image read fails during the copy, Pi stops before the handlers run.
