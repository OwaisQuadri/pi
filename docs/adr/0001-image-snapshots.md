# Commit image data one entry at a time

Pi reads large historical images on demand from a private snapshot so edits to the session file cannot change them. If the second image in an entry fails to write, keeping the first wastes space because Pi still needs the original entry in memory. Pi advances the committed length only after it writes all the entry’s large images and prepares their readers.

## Consequences

On failure, Pi stops writing and keeps this entry and later entries in memory. If no entry is complete, Pi releases the snapshot immediately. Otherwise, it tries to shorten only the snapshot to its committed length. Earlier images remain readable even if unused bytes must stay until the last reader releases the snapshot.

One owner closes the file and releases its slot exactly once. Pi allows at most 32 open snapshots. A close error must not end the session, and retrying could close a different file if the system has reused the file number.
