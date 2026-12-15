import { autocompletion, closeBrackets, completionKeymap } from '@codemirror/autocomplete';
import { PLSQL, sql } from '@codemirror/lang-sql';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
  syntaxTree,
} from '@codemirror/language';
import { lintGutter, lintKeymap } from '@codemirror/lint';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  type AbapOutlineEntry,
  abapHover,
  abapOccurrences,
  abapOutline,
  goToAbapDeclaration,
  type KeywordCase,
  prettyPrint,
} from 'codemirror-lang-abap';
import { abapWorkerLinter } from 'codemirror-lang-abap/lint';
import { abapWithSql } from 'codemirror-lang-abap/sql';

import { DEMO_SCHEMA, SAMPLES } from './samples.ts';

const languageCompartment = new Compartment();
const lintCompartment = new Compartment();
const themeCompartment = new Compartment();

const darkTheme = EditorView.theme(
  {
    '&': { backgroundColor: '#0d1117', color: '#e6edf3' },
    '.cm-content': { caretColor: '#58a6ff' },
    '.cm-gutters': {
      backgroundColor: '#161b22',
      color: '#8b949e',
      borderRight: '1px solid #30363d',
    },
    '.cm-activeLine': { backgroundColor: '#161b22' },
    '.cm-activeLineGutter': { backgroundColor: '#21262d' },
  },
  { dark: true },
);

let keywordCase: KeywordCase = 'auto';
let dark = false;

const prettyCase = (): 'upper' | 'lower' => (keywordCase === 'lower' ? 'lower' : 'upper');

const abapSupport = () =>
  abapWithSql(sql({ dialect: PLSQL }), {
    keywordCase,
    schema: DEMO_SCHEMA,
  });

const worker = new Worker('./dist/abaplint.worker.js', { type: 'module' });

const presetSelect = document.getElementById('preset') as HTMLSelectElement;
const caseSelect = document.getElementById('kw-case') as HTMLSelectElement;
const outlineEl = document.getElementById('outline') as HTMLUListElement;
const schemaEl = document.getElementById('schema-info') as HTMLDivElement;
const statsEl = document.getElementById('stats') as HTMLSpanElement;
const themeBtn = document.getElementById('btn-theme') as HTMLButtonElement;

for (const sample of SAMPLES) {
  const opt = document.createElement('option');
  opt.value = sample.id;
  opt.textContent = sample.label;
  presetSelect.append(opt);
}

for (const [table, fields] of Object.entries(DEMO_SCHEMA.tables ?? {})) {
  const wrap = document.createElement('div');
  wrap.className = 'schema-table';
  const title = document.createElement('strong');
  title.textContent = table;
  const list = document.createElement('div');
  list.className = 'schema-fields';
  list.textContent = fields.map((f) => (typeof f === 'string' ? f : f.label)).join(', ');
  wrap.append(title, list);
  schemaEl.append(wrap);
}

function renderOutlineItem(
  entry: AbapOutlineEntry,
  child: boolean,
  view: EditorView,
): HTMLLIElement {
  const li = document.createElement('li');
  li.className = child ? 'outline-item outline-child' : 'outline-item';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = entry.kind.slice(0, 4);
  const label = document.createElement('span');
  label.textContent = entry.name;
  li.append(badge, label);
  li.addEventListener('click', () => {
    view.dispatch({ selection: { anchor: entry.from }, scrollIntoView: true });
    view.focus();
  });
  return li;
}

function refreshOutline(view: EditorView): void {
  const t0 = performance.now();
  const entries = abapOutline(view.state);
  const dt = performance.now() - t0;
  outlineEl.replaceChildren();
  let total = 0;
  for (const entry of entries) {
    total++;
    outlineEl.append(renderOutlineItem(entry, false, view));
    for (const child of entry.children ?? []) {
      total++;
      outlineEl.append(renderOutlineItem(child, true, view));
    }
  }
  statsEl.textContent = `${view.state.doc.lines} lines | ${total} outline items (${dt.toFixed(1)} ms)`;
}

const view = new EditorView({
  state: EditorState.create({
    doc: SAMPLES[0]!.code,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      foldGutter(),
      lintGutter(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      languageCompartment.of(abapSupport()),
      themeCompartment.of([]),
      abapOccurrences(),
      abapHover(),
      lintCompartment.of(abapWorkerLinter(worker, { filename: SAMPLES[0]!.filename })),
      keymap.of([
        ...completionKeymap,
        ...foldKeymap,
        ...lintKeymap,
        { key: 'Shift-F1', run: (v) => prettyPrint({ keywordCase: prettyCase() })(v) },
        { key: 'F12', run: goToAbapDeclaration },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
          refreshOutline(update.view);
        }
      }),
    ],
  }),
  parent: document.getElementById('editor')!,
});

refreshOutline(view);

presetSelect.addEventListener('change', () => {
  const chosen = SAMPLES.find((s) => s.id === presetSelect.value);
  if (!chosen) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: chosen.code },
    selection: { anchor: 0 },
    effects: lintCompartment.reconfigure(abapWorkerLinter(worker, { filename: chosen.filename })),
  });
  view.focus();
});

caseSelect.addEventListener('change', () => {
  keywordCase = caseSelect.value as KeywordCase;
  view.dispatch({ effects: languageCompartment.reconfigure(abapSupport()) });
});

document.getElementById('btn-pretty')!.addEventListener('click', () => {
  prettyPrint({ keywordCase: prettyCase() })(view);
  view.focus();
});

document.getElementById('btn-goto')!.addEventListener('click', () => {
  goToAbapDeclaration(view);
  view.focus();
});

themeBtn.addEventListener('click', () => {
  dark = !dark;
  document.body.classList.toggle('dark', dark);
  themeBtn.textContent = dark ? 'Light Mode' : 'Dark Mode';
  view.dispatch({ effects: themeCompartment.reconfigure(dark ? darkTheme : []) });
});
