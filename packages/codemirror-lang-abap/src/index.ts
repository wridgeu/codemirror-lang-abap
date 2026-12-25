import { LanguageSupport } from '@codemirror/language';
import { type Extension, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';

import { insertNewlineCloseBlock, toggleStarComment } from './commands.ts';
import { abapCompletionSource, type KeywordCase } from './complete.ts';
import { starComments } from './indent.ts';
import { abapLanguage } from './language.ts';
import { type AbapSchema, abapSchemaCompletionSource } from './schema.ts';

export { abapLanguage } from './language.ts';
export {
  abapCompletion,
  abapCompletionPath,
  type AbapCompletionPath,
  abapSnippets,
  type KeywordCase,
} from './complete.ts';
export { type AbapSchema, abapSchemaCompletionSource } from './schema.ts';

/** Options of abap(). */
export interface AbapConfig {
  /**
   * The case of the keywords completion offers: `auto` (the default) writes them as the word typed
   * so far (`if` gives lower case, `IF` or nothing typed upper case); `upper` and `lower` always.
   */
  keywordCase?: KeywordCase;
  /** Whether Enter after an unclosed block's opening statement adds its closer. Default true. */
  closeBlocks?: boolean;
  /** Static ABAP Dictionary metadata (tables/fields and types) for completion. */
  schema?: AbapSchema;
}
export { abapOutline, type AbapOutlineEntry } from './outline.ts';
export { goToAbapDeclaration } from './references.ts';
export { abapHover } from './hover.ts';
export { abapOccurrences } from './occurrences.ts';
export { prettyPrint, type PrettyPrintOptions } from './pretty.ts';

/** ABAP language support for a CodeMirror editor, with completion of words, snippets and names. */
export function abap(config: AbapConfig = {}): LanguageSupport {
  const keys = [{ key: 'Mod-/', run: toggleStarComment }];
  if (config.closeBlocks !== false) keys.push({ key: 'Enter', run: insertNewlineCloseBlock });
  const support: Extension[] = [
    abapLanguage.data.of({ autocomplete: abapCompletionSource(config.keywordCase ?? 'auto') }),
    starComments,
    Prec.high(keymap.of(keys)),
  ];
  if (config.schema) {
    support.push(abapLanguage.data.of({ autocomplete: abapSchemaCompletionSource(config.schema) }));
  }
  return new LanguageSupport(abapLanguage, support);
}
