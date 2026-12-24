import type { EditorView } from '@codemirror/view';
import { expect, type Page, test } from '@playwright/test';

import { SAMPLES } from '../demo/samples.ts';

interface CmContentElement extends HTMLElement {
  cmTile?: { root?: { view?: EditorView }; view?: EditorView };
}

/** Place the CodeMirror selection at `anchor`, press Ctrl+Space, and read popup labels. */
async function completeAt(page: Page, anchor: number): Promise<string[]> {
  await page.evaluate((pos) => {
    const el = document.querySelector<CmContentElement>('.cm-content');
    const view = el?.cmTile?.root?.view ?? el?.cmTile?.view;
    if (!view) throw new Error('EditorView not found');
    view.focus();
    view.dispatch({ selection: { anchor: pos } });
  }, anchor);
  await page.keyboard.press('Control+Space');
  const popup = page.locator('.cm-tooltip-autocomplete');
  await expect(popup).toBeVisible();
  const labels = await popup.locator('li .cm-completionLabel').allTextContents();
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  return labels;
}

/** Find the character offset after `prefix` inside the first occurrence of `needle`. */
async function offsetAfter(page: Page, needle: string, prefix: string): Promise<number> {
  return page.evaluate(
    ({ n, p }) => {
      const el = document.querySelector<CmContentElement>('.cm-content');
      const view = el?.cmTile?.root?.view ?? el?.cmTile?.view;
      if (!view) throw new Error('EditorView not found');
      const idx = view.state.doc.toString().indexOf(n);
      if (idx < 0) throw new Error(`Needle not found: ${n}`);
      return idx + p.length;
    },
    { n: needle, p: prefix },
  );
}

const EXPECTED_PRESETS = [
  { id: 'modern', minOutline: 5 },
  { id: 'ddic', minOutline: 1 },
  { id: 'oo', minOutline: 10 },
  { id: 'sql', minOutline: 4 },
  { id: 'classic', minOutline: 3 },
];

test.describe('codemirror-lang-abap playground E2E', () => {
  for (const preset of EXPECTED_PRESETS) {
    test(`preset ${preset.id} renders outline, folds, and live abaplint worker diagnostics without browser errors`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });

      await page.goto('/');
      await expect(page.locator('.cm-editor')).toBeVisible();
      await page.selectOption('#preset', preset.id);
      const sample = SAMPLES.find((s) => s.id === preset.id);
      if (!sample) throw new Error(`Missing preset ${preset.id}`);
      await expect(page.locator('.cm-line').first()).toHaveText(sample.code.split('\n')[0]!);
      await expect(page.locator('#outline li')).not.toHaveCount(0);
      expect(await page.locator('#outline li').count()).toBeGreaterThanOrEqual(preset.minOutline);
      // Wait for debounced @abaplint/core Web Worker diagnostics to paint into the editor.
      await expect(page.locator('.cm-lint-marker').first()).toBeVisible({ timeout: 10_000 });
      await page.getByTitle('Fold line', { exact: true }).first().click();
      await expect(page.locator('.cm-foldPlaceholder')).toBeVisible();
      await page.locator('.cm-foldPlaceholder').click();
      await expect(page.locator('.cm-foldPlaceholder')).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }

  test('completes table expressions, FOR/LET/REF#/GROUP binders, field symbols, and DDIC schema', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.cm-editor')).toBeVisible();

    // Modern preset: table expressions, LET, REF #, nested FOR IN GROUP, and ASSIGN FIELD-SYMBOL.
    expect(
      await completeAt(
        page,
        await offsetAfter(page, 'lt_items[ 1 ]-detail-label', 'lt_items[ 1 ]-'),
      ),
    ).toEqual(['detail', 'id']);
    expect(
      await completeAt(
        page,
        await offsetAfter(page, 'lo_store->get_items( )[ 1 ]-id', 'lo_store->get_items( )[ 1 ]-'),
      ),
    ).toEqual(['detail', 'id']);
    expect(await completeAt(page, await offsetAfter(page, 'sub-label', 'sub-'))).toEqual([
      'code',
      'label',
    ]);
    expect(await completeAt(page, await offsetAfter(page, 'lr->id', 'lr->'))).toEqual([
      'detail',
      'id',
    ]);
    expect(await completeAt(page, await offsetAfter(page, 'm-detail-label', 'm-detail-'))).toEqual([
      'code',
      'label',
    ]);
    expect(
      await completeAt(page, await offsetAfter(page, '<ls_item>-detail-code', '<ls_item>-')),
    ).toEqual(['detail', 'id']);

    // DDIC preset: FROM tables, alias m~, and typed structure ls_mara-.
    await page.selectOption('#preset', 'ddic');
    const fromLabels = await completeAt(page, await offsetAfter(page, 'FROM mara AS m', 'FROM '));
    expect(fromLabels).toEqual(expect.arrayContaining(['MARA', 'MAKT', 'SFLIGHT', 'VBAK']));
    expect(await completeAt(page, await offsetAfter(page, 'm~matnr', 'm~'))).toEqual([
      'ERSDA',
      'MATNR',
      'MEINS',
      'MTART',
    ]);
    expect(await completeAt(page, await offsetAfter(page, 'ls_mara-meins', 'ls_mara-'))).toEqual([
      'ERSDA',
      'MATNR',
      'MEINS',
      'MTART',
    ]);
  });

  test('supports occurrences, Go to Declaration, outline jump, Pretty Print, comment toggle, and dark mode', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.cm-editor')).toBeVisible();

    // Occurrences + Go to Declaration on lt_items.
    await page.evaluate(() => {
      const el = document.querySelector<CmContentElement>('.cm-content');
      const view = el?.cmTile?.root?.view ?? el?.cmTile?.view;
      if (!view) throw new Error('EditorView not found');
      const usage = view.state.doc.toString().lastIndexOf('ASSIGN lt_items[');
      if (usage < 0) throw new Error('Missing lt_items usage');
      const pos = usage + 'ASSIGN lt'.length;
      view.focus();
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    });
    await expect(page.locator('.cm-abap-occurrence').first()).toBeVisible();
    expect(await page.locator('.cm-abap-occurrence').count()).toBeGreaterThanOrEqual(2);

    await page.click('#btn-goto');
    const declaration = await page.evaluate(() => {
      const el = document.querySelector<CmContentElement>('.cm-content');
      const view = el?.cmTile?.root?.view ?? el?.cmTile?.view;
      if (!view) throw new Error('EditorView not found');
      const { doc, selection } = view.state;
      const { from, to } = selection.main;
      return [doc.lineAt(from).text.trim(), doc.sliceString(from, to)];
    });
    expect(declaration).toEqual(['DATA(lt_items) = lo_store->get_items( ).', 'lt_items']);

    // Outline click jumps to the selected block.
    await page.selectOption('#preset', 'oo');
    await page.locator('#outline li').last().click();
    await expect(page.locator('.cm-activeLine')).toContainText('START-OF-SELECTION.');

    // Pretty Print: lower -> lowercases keywords; default 'auto' and 'upper' -> uppercase keywords.
    await page.selectOption('#kw-case', 'lower');
    await page.click('#btn-pretty');
    await expect(page.locator('.cm-line').first()).toHaveText('report z_oo_showcase.');

    await page.selectOption('#kw-case', 'auto');
    await page.click('#btn-pretty');
    await expect(page.locator('.cm-line').first()).toHaveText('REPORT z_oo_showcase.');

    // Mod-/ toggles column-1 * comments and restores on second press.
    await page.evaluate(() => {
      const el = document.querySelector<CmContentElement>('.cm-content');
      const view = el?.cmTile?.root?.view ?? el?.cmTile?.view;
      view!.focus();
      view!.dispatch({ selection: { anchor: 2 } });
    });
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modKey}+Slash`);
    await expect(page.locator('.cm-line').first()).toHaveText('*REPORT z_oo_showcase.');
    await page.keyboard.press(`${modKey}+Slash`);
    await expect(page.locator('.cm-line').first()).toHaveText('REPORT z_oo_showcase.');

    // Dark mode toggle.
    await page.click('#btn-theme');
    await expect(page.locator('body')).toHaveClass(/dark/u);
    await expect(page.locator('#btn-theme')).toHaveText('Light Mode');
    await page.click('#btn-theme');
    await expect(page.locator('body')).not.toHaveClass(/dark/u);
    await expect(page.locator('#btn-theme')).toHaveText('Dark Mode');
  });
});
