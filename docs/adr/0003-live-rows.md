# Keep live rows until the session records them

Pi may delay recording a finished shell command to keep a tool call next to its result. An extension can also delay or replace a prompt after Pi displays it. Pi therefore rebuilds the display from saved history and the current session’s live rows, even during compaction.

## Entry outputs

Pi identifies each entry output by session, entry, kind and position within that entry. Pi uses the same numbering when it records a live row and when it rebuilds history. For an assistant reply, Pi reserves one position per tool call, even if the tool starts later. The space before a cache miss notice shares the notice’s number but has a separate key. A selection therefore stays with that notice, even if another entry has identical text.

An extension can edit a custom message in place. Before a `message_end` handler runs, Pi records the values of the visible custom message. Pi applies the message that the handler returns. If its values match the recorded values, Pi keeps the details open, even for a copy. Pi compares deferred image readers without loading images. It discards the temporary record after the check. If Pi cannot compare the values safely, it refreshes the row.

## Row ownership

A text preview can accept input. A tool renderer can keep an image reader from a partial result even if the final result contains only text. Checking the latest result for images misses both cases. Clearing the renderer state on every update interrupts running timers.

Each interactive tool or custom message has one row owner. The owner tracks input targets across updates to the call, result or message. When Pi moves a running tool to a replacement history page, the tool keeps its owner and controls. Removing the row or evicting its page releases the controls.

Pi remembers which children a preview displayed before a mouse handler can remove them. Pi checks the children when the renderer updates a preview and again after Pi draws it. Before Pi sends a key or a captured mouse event, it checks that the target still belongs to the preview. Other children keep focus or mouse capture. Until Pi draws the new layout, a new press cannot select a child from the old layout.

A renderer can also forward mouse events to a private container. If Pi can identify that container from its rendered output, it tracks the children inside it. If Pi never saw the target, it tracks the nearest visible component that forwarded the event. The target can keep focus or mouse capture only while that component stays visible.

The owner catches only Pi’s error for an unavailable image. If an earlier reader fails, Pi keeps the current result. Pi uses the latest read outcome for both extension previews and the default display. Each failed image contributes one `[Image unavailable]` warning to the display and search until a read succeeds.

## Consequences

Pi tracks input targets even in text previews, without keeping every partial result or loading images to find targets. Pi calls a component’s `handleInput` getter when it delivers a key, not when a click sets focus. The preview keeps the terminal’s keyboard fallbacks as weak references. If the outer control has no handler, Pi checks the next control before passing it the key. It does not skip a surviving middle control or send input to a removed one.

Pi matches an image by its block or its snapshot reader, without loading the data. Successive results of one tool call keep warnings for matching images. When Pi replaces a custom message row, the live message still owns its warnings. A changed status keeps the warning; a different image does not inherit it.

After Pi records the custom message, it links matching images in the live message and the saved entry. Pi also links a live tool result to its recorded copy. The two copies share a weak warning record even before the first display read. A successful retry clears the warning for both copies. Unrelated results keep separate records, even if they use the same reader.

Pi tracks each command separately because identical commands can finish at different times. When the session assigns an entry ID, the saved entry replaces the live row. This prevents a rebuild from duplicating a prompt or restoring a row removed by compaction. On cancellation, failure or a session switch, the display stops tracking the affected live rows.
