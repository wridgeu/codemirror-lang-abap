import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, hoverTooltip, type Tooltip } from '@codemirror/view';

import { nameFrom } from './nodes.ts';
import { declarationOf, nameAt } from './references.ts';

/** The declaration shown for the name at `pos`: the name's range and its declaration line. */
export function declarationHover(
  state: EditorState,
  pos: number,
): { from: number; to: number; line: number; text: string } | null {
  const node = nameAt(state, pos);
  const decl = node && declarationOf(state, node);
  // On the declaration itself there is nothing to add.
  if (!node || !decl || decl.from === node.from) return null;
  const line = state.doc.lineAt(decl.from);
  return {
    from: nameFrom(node, state.doc),
    to: node.to,
    line: line.number,
    text: line.text.trim(),
  };
}

const theme = EditorView.baseTheme({
  '.cm-abap-hover': { padding: '2px 6px', fontFamily: 'monospace', whiteSpace: 'pre' },
});

/**
 * Shows, when the pointer rests on a name the document declares (a variable, type, field
 * symbol, method, form or class), the line that declares it, by the scope rules of
 * abapOccurrences. The tooltip has the class `cm-abap-hover`.
 */
export function abapHover(): Extension {
  return [hoverTooltip(declarationTooltip, { hideOnChange: true }), theme];
}

/** The tooltip abapHover shows at `pos`: the declaration line, or null. */
export function declarationTooltip(view: EditorView, pos: number): Tooltip | null {
  const hover = declarationHover(view.state, pos);
  if (!hover) return null;
  return {
    pos: hover.from,
    end: hover.to,
    above: true,
    create(tooltipView) {
      const dom = tooltipView.dom.ownerDocument.createElement('div');
      dom.className = 'cm-abap-hover';
      dom.textContent = hover.text;
      dom.title = `Line ${hover.line}`;
      return { dom };
    },
  };
}
