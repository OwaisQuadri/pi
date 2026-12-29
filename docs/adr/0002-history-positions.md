# Remember history positions by content, not screen row

A resize changes line breaks. Removing a child can put another message on the same row. If Pi checks only the row after it releases a page, it can copy the wrong message.

Pi keeps position markers for the reading position, pending jumps and selection boundaries. A stable key identifies the same item in a page or in ordinary content, but not the child that produced the selected text. Before releasing a page, Pi checks that child while the original item is still available. A replacement child can occupy the same path.

## Layout order

1. Pi checks active markers against the children of each changed page, even when the page becomes empty.
2. Pi locates surviving items in the new layout. It uses the same key lookup in both directions between pages and ordinary content.
3. Pi releases the old pages. A marker keeps weak references to components, so it does not keep a page in memory. Pi can use the saved path when the same page builds a fresh copy of its content.

## What the displayed page records

Pi checks lifetime, geometry and output separately. A new mouse press requires the mount that produced the displayed page or, for ordinary content, a row that still belongs to the document. An existing drag can follow a control that moves, but a new press cannot follow it from its old coordinates.

Geometry tells Pi where children appear. A wrapper can change their color without moving them. Pi can reuse the child layout, but it reuses the previous output only if the final styled lines still match.

Before sending a key, drag or mouse release to the input owner, Pi checks the entire path of wrappers that display the control. A wrapper can copy or restyle the lines without changing the owner. If a wrapper replaces the control, the old control receives no more input. There is one limit. A wrapper can return separate lines with the same text as a control that it renders now or rendered earlier. Pi cannot tell those lines from a copy, so that control keeps the input.

In an extension preview, Pi uses the rendered child for selection and separate controls for input. It takes the child’s identity and Markdown layout from the same render. If a preview removes `first` and leaves `f i r s t` in its place, Pi cancels the selection instead of copying the other child. If a quote wraps, the new border is not part of the selected word.

## Consequences

Two identical prompts remain distinct. If an item disappears, Pi cancels any jump or selection that depends on it. Only the reading position can move to a neighbor.

The reading position ignores rules and borders that change length on resize. When locating a selection boundary, Pi excludes generated separators that the renderer marks, even within a line. Literal line and block characters still count.

In a Markdown table, Pi follows the cells in source order. It counts all the lines of a wrapped cell before the next cell. A resize can change the line breaks without moving a selection to another cell or changing the selected word below the table.

Pi treats padding between items as a gap. When a drag starts in a gap, Pi tracks both edges and uses the edge toward the selected text. In `alpha   X`, dragging between the last padding cell and `X` selects only `X` in either direction. At the edge of the view, Pi uses the pointer position again only on a new drag event or when the view scrolls. A resize alone does not change the selection.

If you select the whole line `alpha   X`, a wider window can bring `beta` up from the next line. Pi tracks a separate source span for each selected part of a column, so `beta` stays outside the selection. Pi highlights and copies the same spans in selection order, even if wrapping reverses their order on screen. Each span includes all the terminal cells of each selected character.

Before a relative scroll or a jump to the previous or next prompt, Pi resolves any pending move to a measured position. The same commands reach the same prompt whether or not Pi redraws the screen between them.

A move to the measured end stays there until the next layout. Pressing End again does not turn that move into a request to show new output. Following controls whether Pi keeps new output in view.
