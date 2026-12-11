import type { LanguageSupport, LRLanguage } from '@codemirror/language';

/** The ABAP language: syntax tree, highlighting, folding, indentation and keyword-pair matching. */
export declare const abapLanguage: LRLanguage;

/** ABAP language support for a CodeMirror editor. */
export declare function abap(): LanguageSupport;
