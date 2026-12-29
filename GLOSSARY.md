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

**Generated separator**:
A rule or border that Pi draws to show layout, such as the vertical line between table cells. The same character typed in a cell is text, not a separator.

**Following**:
The preference to keep new output in view as it arrives, distinct from a single move to the end.
