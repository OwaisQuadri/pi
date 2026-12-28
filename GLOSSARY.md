# Pi session history

Pi keeps a record of a session so you can revisit earlier messages and their images.

## Language

### Historical images

**Snapshot**:
A private copy of historical image data, separate from the session file.
_Avoid_: Session backup

**Deferred image reference**:
A property or array slot that loads the prompt’s copy of an image on first access. References to the same historical image share one editable copy in that prompt.
_Avoid_: Image placeholder

**Committed length**:
The number of bytes in a **Snapshot** up to the end of the last complete entry. It excludes any part of an incomplete entry.
_Avoid_: File size
