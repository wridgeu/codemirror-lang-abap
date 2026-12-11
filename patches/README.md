# Patches

`patch-package` applies these after `npm install` / `npm ci` in this repository (root
`postinstall`). They change only this repository's `node_modules`: users of the published
packages get the unpatched dependency.

## `@lezer/lr+1.4.13.patch`

Two bugs in `@lezer/lr` 1.4.13 (the latest release) that lose a node's `NodeProp.lookAhead`, so an
incremental parse can reuse the node across a change that the token after it had read:

1. `Stack.storeNode`, when a reduced node must sink below skipped nodes (comments, pragmas), also
   moved the look-ahead record behind the node. `buildTree` reads the buffer backwards, so the
   node took the look-ahead in force before it was reduced. This also undid the record `reduce`
   writes before a node on purpose (size 8). The patch keeps look-ahead records before the node.
2. `Stack.useNode` did not raise the stack's look-ahead to the reused node's, so nodes built
   around it lost it. The patch calls `setLookAhead` with the reused node's look-ahead.

`lezer-abap` still works around both in `src/statement.ts` (`reuseEnd` stops reuse at the
statement before a change), because users install the unpatched `@lezer/lr`. Remove the patch
once a release fixes them.
