import { LanguageDescription } from '@codemirror/language';

/**
 * ABAP as a language description, for language lists such as `@codemirror/language-data` and
 * `markdown({ codeLanguages })`. Loading it imports the package's main entry, so a list that
 * names ABAP costs nothing until an ABAP block appears.
 */
export const abapDescription: LanguageDescription = LanguageDescription.of({
  name: 'ABAP',
  alias: ['abap'],
  extensions: ['abap'],
  load: async () => (await import('./index.ts')).abap(),
});
