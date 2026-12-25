# Patches

`patch-package` applies these after `npm install` / `npm ci` in this repository (root
`postinstall`). They change only this repository's `node_modules`: users of the published
packages get the unpatched dependency.

## `@lezer+lr+1.4.14.patch`

Three bugs in `@lezer/lr` 1.4.14 (unchanged from 1.4.13). Two lose a node's `NodeProp.lookAhead`, so
an incremental parse can reuse the node across a change that the token after it had read:

1. `Stack.storeNode`, when a reduced node must sink below skipped nodes (comments, pragmas), also
   moved the look-ahead record behind the node. `buildTree` reads the buffer backwards, so the
   node took the look-ahead in force before it was reduced. This also undid the record `reduce`
   writes before a node on purpose (size 8). The patch keeps look-ahead records before the node.
2. `Stack.useNode` did not raise the stack's look-ahead to the reused node's, so nodes built
   around it lost it. The patch calls `setLookAhead` with the reused node's look-ahead.
3. `FragmentCursor.nodeAt` returned early while `pos` was before the next node start it had found
   in the current fragment, before it moved on to the next fragment. After a deletion the next
   fragment's nodes sit earlier than in the current one, so the parse skipped those between: up to
   a buffer's worth of text (about 1 KB) parsed anew. The patch moves to the next fragment first.

`lezer-abap` still works around the first two in `src/index.ts` (`periodBefore` stops reuse at the
last period before a change), because users install the unpatched `@lezer/lr`; CI runs the tests on
the unpatched release too. The third costs only speed: without it an incremental parse after a
deletion parses up to about 1 KB more. Remove the patch once a release fixes them.
