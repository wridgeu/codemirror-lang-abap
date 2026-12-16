<div align="center">

<h1>codemirror-lang-abap</h1>

<p>ABAP language support for CodeMirror 6.</p>

[![npm](https://img.shields.io/npm/v/codemirror-lang-abap)](https://www.npmjs.com/package/codemirror-lang-abap)
[![npmx.dev](https://img.shields.io/npm/v/codemirror-lang-abap?label=npmx.dev&color=0a0a0a)](https://npmx.dev/package/codemirror-lang-abap)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

Highlighting, folding, indentation, keyword-pair matching and completion for ABAP in
[CodeMirror 6](https://codemirror.net/), built on the
[`lezer-abap`](https://www.npmjs.com/package/lezer-abap) grammar and structured like
`@codemirror/lang-javascript`. Part of the
[ABAP for CodeMirror 6](https://github.com/wridgeu/codemirror-lang-abap#readme) monorepo.

## Install

ES modules with TypeScript declarations (`moduleResolution` `bundler`, `node16` or `nodenext`).

`@codemirror/state` (6.3 or later), `@codemirror/view` (6.13), `@codemirror/language` (6.9) and
`@codemirror/autocomplete` (6.8) are peer dependencies, so the editor and this package share one
copy of each. The `codemirror` package brings all four:

```sh
npm install codemirror codemirror-lang-abap
```

Upgrade the CodeMirror packages together, so that they agree on one `@codemirror/state`:
`npm ls @codemirror/state` lists one version. Each `@codemirror/view` depends on a minimum
`@codemirror/state` of its own, which this package's ranges cannot narrow: an app that pins an
older state and gets a newer view (one npm installs as a missing peer, say) ends up with two
copies, and the editor fails with `Unrecognized extension value in extension set`.

## Usage

```js
import { EditorView, basicSetup } from 'codemirror';
import { abap } from 'codemirror-lang-abap';

new EditorView({
  doc: 'METHOD run.\n  IF a = 1.\n    b = 2.\n  ENDIF.\nENDMETHOD.',
  extensions: [basicSetup, abap()],
  parent: document.body,
});
```

Completion writes keywords (and the keywords of snippets) in the case you type: `lo` offers
`loop`, `LO` or an explicit completion with nothing typed offers `LOOP`. To always use one case,
for a team that writes lower-case keywords, pass `keywordCase`:

```js
import { abap } from 'codemirror-lang-abap';

const extensions = [abap({ keywordCase: 'lower' })]; // 'upper' | 'lower' | 'auto' (the default)
```

`basicSetup` already includes the fold gutter, bracket matching and the completion UI. With a
smaller setup, add `foldGutter()`, `bracketMatching()` and `autocompletion()` yourself.

## API

| Export                               | Type                                      | What it is                                                                  |
| ------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------- |
| `abap(config?)`                      | `LanguageSupport`                         | `abapLanguage` plus `abapCompletion` (and schema completion if configured). |
| `abapLanguage`                       | `LRLanguage`                              | The language without completion.                                            |
| `abapCompletion`                     | `CompletionSource`                        | The completion source `abap()` registers.                                   |
| `abapSchemaCompletionSource(schema)` | `CompletionSource`                        | Completes DDIC tables, fields and types from a static `AbapSchema`.         |
| `abapSnippets`                       | `readonly Completion[]`                   | The block snippets `abapCompletion` offers.                                 |
| `abapCompletionPath`                 | `(context) => AbapCompletionPath \| null` | The selector chain before the cursor, for your own sources.                 |
| `prettyPrint(options?)`              | `StateCommand`                            | Formats the document as SAP's pretty printer; see below.                    |
| `abapOutline(state)`                 | `AbapOutlineEntry[]`                      | The document's classes, methods, procedures and events; see below.          |
| `abapOccurrences()`                  | `Extension`                               | Highlights the occurrences of the name at the cursor in its scope.          |
| `goToAbapDeclaration`                | `StateCommand`                            | Selects the declaration of the name at the cursor.                          |
| `abapHover()`                        | `Extension`                               | Shows the declaration line of the name under the pointer.                   |

`abap()` takes an optional `AbapConfig`:

| Option        | Default  | What it does                                                                                         |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `closeBlocks` | `true`   | Enter at the end of a block's opening statement that nothing closes yet adds its closer (see below). |
| `keywordCase` | `'auto'` | Case of completed keywords: as typed (`auto`), `upper` or `lower`.                                   |
| `schema`      | —        | Static ABAP Dictionary metadata (`AbapSchema`: `tables` and `types`) for completion.                 |

Pass `schema` to complete external DDIC tables, fields (`FROM`/`JOIN`, `TYPE table-`, `table~` /
`alias~`, typed variables, single-table `SELECT` clauses) and data elements. Document-declared
structures and types win over schema entries:

```js
import { abap } from 'codemirror-lang-abap';

const extensions = [
  abap({
    schema: {
      tables: {
        MARA: ['MATNR', { label: 'MTART', detail: 'Material type' }, 'MEINS'],
        MAKT: ['MATNR', 'SPRAS', 'MAKTX'],
      },
      types: ['MATNR', 'WERKS_D'],
    },
  }),
];
```

To use your own completion source, register it next to the language:

```js
import { completeFromList } from '@codemirror/autocomplete';
import { abapLanguage, abapSnippets } from 'codemirror-lang-abap';

const extensions = [
  abapLanguage,
  abapLanguage.data.of({ autocomplete: completeFromList(abapSnippets) }),
];
```

To complete members the document does not declare (a backend's classes, the dictionary), add a
source that reads the selector chain before the cursor with `abapCompletionPath`, as
`completionPath` of `@codemirror/lang-javascript` does. For `lo_obj->attr-co` it gives
`{ path: ['lo_obj', '->', 'attr', '-'], name: 'co' }`: names and the selectors after them, then
the name typed so far. A call is its name with `( )`, without its arguments, and a constructor
keeps its operator: `lcl=>create( iv = 1 )->` gives `['lcl', '=>', 'create( )', '->']`, `NEW lcl(
)->` gives `['NEW lcl( )', '->']`, and a table expression keeps `[ ]`: `tab[ 1 ]-` gives
`['tab[ ]', '-']`. A plain name has an empty path; an empty table body (`tab[]-`) gives null.

```js
import { abap, abapCompletionPath, abapLanguage } from 'codemirror-lang-abap';

const backendMembers = async (context) => {
  const found = abapCompletionPath(context);
  if (!found?.path.length) return null;
  const options = await fetchMembers(found.path); // your backend
  return { from: context.pos - found.name.length, options };
};
const extensions = [abap(), abapLanguage.data.of({ autocomplete: backendMembers })];
```

### Language lists and Markdown code blocks

`codemirror-lang-abap/description` exports `abapDescription`, a `LanguageDescription` (name
`ABAP`, alias `abap`, extension `.abap`) that loads the package only when it is first needed. Add
it to a language list such as `@codemirror/language-data`, or to Markdown's code languages so
` ```abap ` blocks are highlighted:

```js
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { abapDescription } from 'codemirror-lang-abap/description';

const extensions = [markdown({ codeLanguages: [...languages, abapDescription] })];
```

### Linting with abaplint

`codemirror-lang-abap/lint` exports `abapLinter(abaplint, config?)`, a lint source for
[`@codemirror/lint`](https://github.com/codemirror/lint) that checks the document with
[abaplint](https://abaplint.org): syntax errors, undefined names and abaplint's style rules, each
diagnostic with its range, severity and rule (`source`: `abaplint:check_syntax`). As with
`@codemirror/lang-javascript`'s `esLint`, you pass the `@abaplint/core` module in; it is not a
dependency of this package, so the default bundle does not grow.

```js
import * as abaplint from '@abaplint/core';
import { linter, lintGutter } from '@codemirror/lint';
import { abap } from 'codemirror-lang-abap';
import { abapLinter } from 'codemirror-lang-abap/lint';

const extensions = [
  abap(),
  lintGutter(),
  linter(abapLinter(abaplint, { config: { rules: { check_syntax: true, keyword_case: true } } })),
];
```

- `config`: abaplint configuration (`abaplint.json` contents), a JSON object. Its top-level keys
  replace those of abaplint's defaults, so `{ rules: {...} }` alone picks the rules and
  `{ syntax: { version: 'Cloud' } }` the ABAP version. Without it all of abaplint's default rules
  run.
- `filename`: the name abaplint reads the document under (default `zcode.prog.abap`). abaplint
  takes the object type and name from it: a global class needs `zcl_name.clas.abap`.

`@abaplint/core` is large; load it with a dynamic `import()` if the editor should
start without it.

In a browser, `@abaplint/core` needs two of Node's built-ins:

- `Buffer` while it checks: set `globalThis.Buffer` from the
  [`buffer`](https://www.npmjs.com/package/buffer) package before the first check (otherwise each
  check fails with `ReferenceError: Buffer is not defined`).
- `crypto` when bundled: abaplint takes only `createHash('sha1')` from it (its renaming API and
  the `downport` rule's fixes). Point `crypto` at a module that gives it, with
  [`sha.js`](https://www.npmjs.com/package/sha.js) (which uses `Buffer` too), through your
  bundler's alias (Vite's `resolve.alias`, esbuild's `alias`, webpack's `resolve.alias`).
  `crypto-browserify` would also need `stream` and `events`.

```js
// crypto-shim.js: alias `crypto` to this file
import shajs from 'sha.js';

export const createHash = (algorithm) => shajs(algorithm);
```

A minifier must keep class and function names in the bundle that holds `@abaplint/core`:
abaplint looks up its statement handlers by class name, and with minified names it fails on
loading with `duplicate statement syntax handler`. Use esbuild's `keepNames` (Vite up to 7:
`esbuild: { keepNames: true }`), Rolldown's `output.keepNames` (Vite 8:
`build.rolldownOptions.output.keepNames`, and `worker.rolldownOptions.output.keepNames` for a
worker), or terser's `keep_classnames` and `keep_fnames` (webpack's default minifier).

#### In a worker

`abapLinter` runs on the editor's thread: on a large document (abapGit's 165k lines take about
15 s) typing stalls while it checks. `abapWorkerLinter(worker, config?)` checks in a Web Worker
instead, and the worker runs `serveAbapLinter(abaplint)` from `codemirror-lang-abap/lint-worker`
(which has no `@codemirror/*` imports, works without `@codemirror/lint` installed, and returns a
`() => void` disposer to detach its message listener). `abapWorkerLinter` returns the whole
extension, the `linter` included, so the main thread needs `@codemirror/lint` 6.5 or later
installed (an optional peer dependency).

```js
// abaplint.worker.js

import { Buffer } from 'buffer';

import * as abaplint from '@abaplint/core';
import { serveAbapLinter } from 'codemirror-lang-abap/lint-worker';

globalThis.Buffer = Buffer;
serveAbapLinter(abaplint);
```

```js
import { abap } from 'codemirror-lang-abap';
import { abapWorkerLinter } from 'codemirror-lang-abap/lint';

const worker = new Worker(new URL('./abaplint.worker.js', import.meta.url), { type: 'module' });
const extensions = [
  abap(),
  abapWorkerLinter(worker, { config: { rules: { check_syntax: true } } }),
];
```

`@abaplint/core` then loads in the worker only. Import it statically: bundlers build workers as
classic scripts by default (Vite's `worker.format` is `iife`), which allow no top-level `await`.
Checks sent while the worker still loads wait until `serveAbapLinter` runs. The options are those
of `abapLinter` (the configuration goes to the worker as JSON) and `timeout`. Lint options such as
the delay go in a `linter(null, { delay })` of their own.

- Endpoint: a `Worker`, a `MessagePort` or a `SharedWorker`'s `port`. In a shared worker, serve each
  connection: `onconnect = (event) => serveAbapLinter(abaplint, event.ports[0])`. Several sources
  and editors may share one endpoint; it stays yours: the package never closes or terminates it.
- Schedule: the sources on an endpoint send one check at a time. Of the documents an editor sends
  while a check runs, only its last is checked next; the others resolve with no diagnostics, which
  `@codemirror/lint` drops, as their document changed. Editors take turns in the order they asked.
- Timeout: every check settles within `timeout` milliseconds (default 60 000), counted from the
  lint run that asked, the wait for its turn included; then it is rejected, and `@codemirror/lint`
  reports the error (to `EditorView.exceptionSink`, or the console). No new check goes to a worker
  that has not answered its last one; once it answers, editors whose checks timed out lint again.
  The latest successful answer for a source (in time or late) is cached and reused if that same
  document is requested again without an intervening answer. So each source gets its turn, and a
  worker slower than `timeout` checks each document once.
- Cancellation: when the extension leaves an editor (a `Compartment` reconfigured) or the editor is
  destroyed, its waiting checks resolve with no diagnostics at once, and an answer the worker still
  sends is dropped, so it never shows over the diagnostics of what replaced the extension. An
  answer that came before belongs to the lint run that asked for it, and `@codemirror/lint`
  shows a run's results once all its sources settled, or 200 ms after the last one that did,
  checking only that the document is unchanged. So while another source of that run is still
  pending, or after one failed (a timeout, say), the old run's results can still replace newer
  ones, until the next lint run. Once all sources of the run settled, they cannot.

A worker that terminated never answers. To check again, terminate it, start a new worker and give
the editor a new `abapWorkerLinter` for it, through a `Compartment`:

```js
import { Compartment } from '@codemirror/state';
import { abapWorkerLinter } from 'codemirror-lang-abap/lint';

const startWorker = () =>
  new Worker(new URL('./abaplint.worker.js', import.meta.url), { type: 'module' });
const lint = new Compartment();
let worker = startWorker();
const extensions = [lint.of(abapWorkerLinter(worker))];

/** Replaces the editor's worker, for one that died or hangs. */
function restartLinter(view) {
  worker.terminate();
  worker = startWorker();
  view.dispatch({ effects: lint.reconfigure(abapWorkerLinter(worker)) });
}
```

### Native SQL and AMDP bodies

`codemirror-lang-abap/sql` exports `abapWithSql(sql, config?)`: `abap(config)` with the native SQL between
`EXEC SQL.` and `ENDEXEC` and the SQLScript body of AMDP methods (`METHOD m BY DATABASE
PROCEDURE ...`) parsed by an SQL language you pass in, so they get SQL highlighting, comment
tokens and completion. ABAP comment lines inside EXEC SQL stay ABAP comments.
`@codemirror/lang-sql` is not a dependency of this package.

```js
import { PLSQL, sql } from '@codemirror/lang-sql';
import { abapWithSql } from 'codemirror-lang-abap/sql';

const extensions = [abapWithSql(sql({ dialect: PLSQL }))]; // instead of abap()
```

It takes a `LanguageSupport` (its extensions, such as SQL completion, are added) or a bare
`Language`. The language it returns is a fast-mode copy of `abapLanguage` with the SQL overlay
mounted on `ExecSqlBlock` and AMDP `MethodBlock` (`SqlScript`) nodes.

### Pretty printer

`prettyPrint({ keywordCase })` is a command that formats the whole document as SAP's pretty
printer does: keywords in upper case (`keywordCase: 'lower'` for lower case) and every line
reindented. It changes only the case of keyword tokens and the indentation at line starts: names,
literals, template literal text (outside `{ ... }` interpolations), comments, pragmas and native
SQL keep their text. Bind it in a keymap:

```js
import { keymap } from '@codemirror/view';
import { abap, prettyPrint } from 'codemirror-lang-abap';

const extensions = [abap(), keymap.of([{ key: 'Shift-F1', run: prettyPrint() }])];
```

A word counts as a keyword where the parser reads it as one (see `lezer-abap`'s token rules), so a
name the parser takes for a keyword changes case too; ABAP ignores the case of both. It does not
break or join lines.

### Outline

`abapOutline(state)` lists the document's classes (definition and implementation, each with its
methods as `children`), interfaces (with their declared methods as `children`), forms, function
modules, dialog modules and report events, in document order, for an outline panel or breadcrumbs.
Each entry has `kind` (`class`, `interface`, `method`, `form`, `function`, `module` or `event`),
`name` as written (`lcl_app`, `zif_a~run`, `START-OF-SELECTION`) and the block's range `from` /
`to`. A method of a class or interface definition spans its declaration, from its name in `METHODS`
or `CLASS-METHODS` to the `,` or `.` after it.

The outline parses for at most 20 ms. In a large document whose parse is not done yet, it lists
what that parse reached, and later calls list more as the editor's background parse continues.

```js
import { abapOutline } from 'codemirror-lang-abap';

/** The names of the entries around the cursor, for breadcrumbs: ['lcl_app', 'run']. */
function breadcrumbs(state) {
  const here = state.selection.main.head;
  const path = [];
  for (let level = abapOutline(state); level.length;) {
    const entry = level.find((e) => e.from <= here && here <= e.to);
    if (!entry) break;
    path.push(entry.name);
    level = entry.children;
  }
  return path;
}
```

### Occurrence highlighting

`abapOccurrences()` highlights the occurrences of the name at the cursor: the names that refer
to the same declaration. A name alone is looked up where it stands: in the enclosing method,
form, function module or dialog module, the method's parameters, the members of its class and
the classes that class inherits from, then the global names; the nearer declaration wins. A name
after a selector (`lo->attr`, `ls-comp`, `lcl=>const`, `lif~meth`) is looked up in what the chain
before it is: a class's members or a structure's components. A call in the chain
(`lcl=>create( )->get( )-comp`, `me->m( )->x`, `NEW lcl( )->run`, `CAST lif( ref )->run`) is what
its method's RETURNING parameter is. A method's parameter is highlighted in its declaration, the
method's implementations (redefinitions, `METHOD lif~m` and `METHOD alias` too) and calls that
name it: `lo->m( p = 1 )`, `CALL METHOD lo->m EXPORTING p = 1`, and the constructor's in `NEW lcl(
p = 1 )`, `CREATE OBJECT lo [TYPE lcl] EXPORTING p = 1` and `RAISE EXCEPTION TYPE lcx EXPORTING p =
1`. An event's parameter likewise, in its EVENTS declaration and `RAISE EVENT e EXPORTING p = 1`. An alias (`ALIASES run FOR lif~run`) is a name of its own: `lo->run` refers to the ALIASES
statement, `lo->lif~run` to the interface's METHODS, while what the alias returns, its parameters
and its kind are those of the interface's method. Names the document does not declare match other
undeclared names that resolve alike. Case does not matter (`lv_x` and `LV_X` are one name), and keywords, literals,
template literal text and comments never match. The marks have the class `cm-abap-occurrence`, with a light
and a dark default background you can override in your theme.

```js
import { abap, abapOccurrences } from 'codemirror-lang-abap';

const extensions = [abap(), abapOccurrences()];
```

Names are declared as completion reads them: by DATA, TYPES, FIELD-SYMBOLS, CONSTANTS and the
other declaring statements (chains and untyped `DATA x.` included), inline declarations
(`DATA(name)`, `FIELD-SYMBOL(<name>)`), FORM and method parameters (event handlers' too),
structure components (INCLUDE TYPE and INCLUDE STRUCTURE included), enumerations and macros
(DEFINE). A class or interface is declared by its definition, not by `DEFINITION DEFERRED`.

### Go to declaration

Bind `goToAbapDeclaration` to jump to a declaration in the current document. It uses the
same resolution as hover and returns false on the declaration itself or an unresolved name.
`basicSetup`'s search keymap binds F3 to find next: give the binding a higher precedence.

```js
import { Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { abap, goToAbapDeclaration } from 'codemirror-lang-abap';

const extensions = [abap(), Prec.high(keymap.of([{ key: 'F3', run: goToAbapDeclaration }]))];
```

### Declaration on hover

`abapHover()` shows, when the pointer rests on a name the document declares, the line that
declares it: `DATA lv_total TYPE p DECIMALS 2.` over a use of `lv_total`,
`METHODS run IMPORTING iv_n TYPE i.` over a call of `run`, the `FORM` line over a `PERFORM`, the
`CLASS ... DEFINITION` line over a class name, the component's line over `ls-comp`. It finds
declarations by the rules of `abapOccurrences()` and shows nothing on the declaration itself or
on names declared elsewhere (DDIC types, global classes). The tooltip has the class
`cm-abap-hover`.

```js
import { abap, abapHover } from 'codemirror-lang-abap';

const extensions = [abap(), abapHover()];
```

## Features

- Highlighting: the tags `lezer-abap` assigns; see its
  [highlighting table](https://github.com/wridgeu/codemirror-lang-abap/blob/main/packages/lezer-abap/README.md#highlighting).
- Folding: a block folds from the end of its first line (also for multi-line headers) to its
  closing keyword. Branches (ELSE, WHEN, CATCH), class sections and report events fold to their
  last statement.
- Indentation in the SAP pretty printer layout (TRY bodies two levels in, CATCH and CLEANUP one),
  with open brackets aligned. A line after a branch (WHEN, ELSE, CATCH), class section or report event stays in
  its body.
- Continuation lines as the pretty printer lays them out: reindenting keeps a continuation line's
  offset to its statement's first line and moves it with that line. A new continuation line goes
  under the first item after a chain colon (`DATA: a TYPE i,`), one level deeper below IMPORTING,
  RAISING and the other parameter keywords, and otherwise under the line above it.
- Macro bodies (DEFINE) indented one level, with IF, LOOP, CASE, TRY and the other control blocks
  nested by the first word of each line.
- Reindentation while you type a closing, branch, section or event keyword alone on its line
  (ENDIF, ELSE, WHEN, PUBLIC SECTION, START-OF-SELECTION), or `)` / `]`.
- Closing statements on Enter: Enter at the end of `IF x.` (or `LOOP`, `METHOD`, `CLASS`, `TRY` and
  the other blocks) opens an indented line and adds `ENDIF.` below it, at the opener's indentation
  and in its case (`if x.` gets `endif.`). Only when the parse shows the block unclosed and no stray
  closer of its kind follows; otherwise Enter works as usual. Turn it off with
  `abap({ closeBlocks: false })`.
- Keyword-pair matching for `bracketMatching()`: IF/ENDIF, METHOD/ENDMETHOD and the other blocks.
- Comment toggling (Mod-/) as ADT's Ctrl+7: a `*` in column 1 of each selected line, taken away
  again when every line has one. Lines that are all `"` comments are uncommented by CodeMirror's
  `toggleComment`, as `"` is the line comment token.
- Auto-closed `(`, `[`, `{`, `'`, backquote and `|`.
- `/`, `%` and `$` as word characters, so `/scwm/cl_x` and `%key` are one word.

Completion offers:

- keywords in the case typed (or `keywordCase`), and built-in types, functions and constants in
  lower case;
- at the start of a statement the keywords that start one first (`LOOP`, `DATA`, `CLASS-DATA`);
  inside common statements their additions first (`INTO`, `ASSIGNING`, `WHERE` in a LOOP, `TYPE`
  in DATA, `IMPORTING` in METHODS);
- snippets in the SAP pretty printer layout: the blocks (IF, CASE, LOOP, DO, WHILE, TRY, METHOD,
  CLASS definition, implementation or both, FORM), METHODS with IMPORTING and RETURNING, DATA
  (also inline), TYPES BEGIN OF ... END OF, SELECT and READ TABLE into an inline declaration, a
  CALL FUNCTION skeleton and the constructors VALUE, COND and SWITCH. Tab moves through the
  fields in typing order; a name that repeats (the class name of a definition and implementation)
  is typed once;
- names the document declares, typed by their declaration: classes and interfaces, methods
  (`METHODS`, `CLASS-METHODS`), forms, function modules and modules (`function`), `TYPES` (`type`),
  `CONSTANTS` (`constant`), and as variables data (`DATA`, `DATA x(10)`, `DATA: BEGIN OF s`,
  `DATA(name)`), parameters (event handlers' too), select-options, ranges, field symbols, events,
  aliases, enumerations (`BEGIN OF ENUM`: its values as constants) and macros (`DEFINE`, as
  `function`). Offered are the global ones and those of the enclosing method, form, function
  module or module. In a method, also its parameters (from the METHODS declaration) and the
  members of its class and of the superclasses the document defines that it sees. Attributes,
  parameters and types of a class stay in its definition and methods; its method names are
  global. A nearer name hides a farther one of the same name in any case;
- after `me->`, `super->`, `lcl=>`, `lif~` or `ref->` (`ref` declared `TYPE REF TO lcl`,
  `NEW lcl( )`, `CAST lcl( )` or from a method's RETURNING parameter, `DATA(ref) = lcl=>create(
  )`), and after a call (`lcl=>create( )->`, `lo->get( )-`, `NEW lcl( )->`): the members of a
  class or interface the document defines that the cursor sees (public ones outside the class,
  protected ones in subclasses too, all in the class and its friends), with those of its
  superclasses and, as `lif~name`, of the interfaces it implements (with the visibility of the
  section that lists the interface); aliases as what they stand for (a static method, a
  constant); only static ones after `=>`. After `ls-` (`ls` typed by `TYPES` / `DATA BEGIN OF` with INCLUDE TYPE and
  INCLUDE STRUCTURE, a table type's line, `TYPE lcl=>ty` / `lif~ty`, `LIKE LINE OF`, `LOOP AT tab
  INTO DATA(ls)`, `DATA(ls) = gs`, select-options, ranges and `TYPE RANGE OF`): the components,
  also nested (`ls-sub-`), even where a keyword starts with the name and a dash (`top-`). After a
  data reference, `lr->` or `lr->*-`: the components of what it points to. Otherwise nothing after
  a selector.

It offers nothing in comments, literals, template literal text (outside `{ ... }` interpolations)
and pragmas, or while the name of an inline declaration is typed (`DATA(na`).

## Limitations

- Completion knows names declared in the current document, plus any static DDIC tables, fields and
  types passed via `schema` / `abapSchemaCompletionSource`. Dynamic backend lookups (such as global
  classes and their members) can be added with a custom source using `abapCompletionPath`.
- Analysis is limited to what `lezer-abap` parses: block structure and token types, no syntax
  check.
- `abapLanguage.parser` is a pre-configured copy that V8 keeps in fast mode. Calling
  `.configure()` on it works but returns a slower copy.
- Structure component completion caps expansion at 4,096 distinct labels and 24 nested type/include
  levels to keep completion responsive on pathological definitions.

## Development

See the [root README](https://github.com/wridgeu/codemirror-lang-abap#development). `npm run build`
compiles `src/` to `dist/`; `npm test` runs the editor tests in `test/`. Changes:
[CHANGELOG.md](https://github.com/wridgeu/codemirror-lang-abap/blob/main/packages/codemirror-lang-abap/CHANGELOG.md).

## License

[MIT](LICENSE).

ABAP and SAP are trademarks or registered trademarks of SAP SE. This project is not affiliated with
or endorsed by SAP SE.
