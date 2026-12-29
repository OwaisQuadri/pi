# Pi session history

Pi keeps a record of a session so you can revisit earlier messages and their images.

## Language

### Historical images

**Snapshot**:
A private copy of historical image data, separate from the session file.
_Avoid_: Session backup

**Image reader**:
The `data` property of a historical image uses this function to read the image from a **Snapshot**. Pi copies the image data into the prompt before it runs context handlers.
_Avoid_: Image placeholder

**Committed length**:
The number of bytes in a **Snapshot** up to the end of the last complete entry. It excludes any part of an incomplete entry.
_Avoid_: File size

### History positions

**Page**:
A group of history items that Pi displays as a unit.
_Avoid_: Screenful

**Mount**:
The lifetime of a **Page**’s contents, from creation to release. Reusing the same container after release starts a new mount.

**Position marker**:
A reference to an item and a place within it. The marker follows the item when it moves between a **Page** and ordinary content. A stable key identifies the item across a rebuild.
_Avoid_: Row number

**Selection boundary**:
A **Position marker** for one end of a text selection. It tracks a character and its terminal cells or a gap between items.

**Source span**:
A range of selected text in the original content, independent of line breaks that Pi adds to fit the screen. A selection across columns can have several spans. Pi uses the same spans to highlight and copy text.

**Input owner**:
The control that receives keyboard input or the rest of a mouse drag while its wrappers still display it.

**Measured position**:
A place in the document that Pi locates using actual page heights instead of estimates.

**Rendered child**:
The component that supplied the displayed text. Pi follows this child for selection, even when a different component handles input.

**Generated separator**:
A rule or border that Pi draws to show layout, such as the vertical line between table cells. The same character typed in a cell is text, not a separator.

**Following**:
The preference to keep new output in view as it arrives, distinct from a single move to the end.

### Recording history

**Live row**:
An item Pi has displayed but has not yet recorded in the session. This can include the result of a finished command.
_Avoid_: Running command, pending row

**Saved entry**:
An item recorded in the session with its own entry ID, whether visible or not.
_Avoid_: Visible row

**Entry output**:
A visible item or space that Pi displays for one **Saved entry**. One assistant entry can produce a reply, tool results, a space and a cache miss notice.

**Current input target**:
A component in the displayed output that holds keyboard focus or receives mouse input. A renderer can replace this component without replacing its parent.

**Keyboard fallback**:
The next control that can receive a key if the current control has no handler. It must still belong to the displayed preview.

**Warning record**:
The set of images whose last display read failed. A live result and its recorded copy share this record without keeping the images alive.

**Row owner**:
The part of an interactive tool row or custom message that tracks its input targets and handles unavailable images. Pi keeps the same owner across result changes until it unmounts the row.
