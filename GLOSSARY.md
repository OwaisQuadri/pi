# Pi session history

Pi keeps a record of a session so you can revisit earlier messages and their images.

## Language

### Historical images

**Snapshot**:
A private copy of historical image data, separate from the session file.
_Avoid_: Session backup

**Committed length**:
The number of bytes in a **Snapshot** up to the end of the last complete entry. It excludes any part of an incomplete entry.
_Avoid_: File size
