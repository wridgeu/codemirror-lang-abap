// What the names in ABAP SQL are. The expectations are written out: below each statement stands
// what is left of it with every name replaced by its kind. abaplint has to agree on which names are
// the database's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import abaplint from '@abaplint/core';
import { syntaxTree } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

import { isStatementNode, NAME_TOKENS, nameFrom } from '../src/nodes.ts';
import { sqlPlaceAt, sqlPlaces, visibleSources } from '../src/sql-names.ts';
import { at } from './marked.ts';
import { parsed } from './parsed.ts';

/** Checks that the places of `statement` are in the order of the text: finding one relies on it. */
function assertOrdered(statement: SyntaxNode, doc: Text): void {
  const starts = sqlPlaces(statement, doc).map(({ from }) => from);
  assert.deepEqual(
    starts,
    starts.toSorted((a, b) => a - b),
  );
}

/** `source` with each name replaced by what `kindOf` says of it. */
function withKinds(source: string, kindOf: (from: number, kind: string) => string): string {
  const state = parsed(source);
  const tree = syntaxTree(state);
  let text = '';
  let end = 0;
  tree.iterate({
    enter({ node, name, from, to }) {
      if (isStatementNode(node)) assertOrdered(node, state.doc);
      // `CAST( column AS CHAR( 3 ) )`: a built-in type.
      if (!NAME_TOKENS.has(name) || name === 'TypeName') return;
      const start = nameFrom(node);
      const kind = sqlPlaceAt(tree, node, from, state.doc)?.names ?? 'none';
      text += source.slice(end, start) + kindOf(start, kind);
      end = to;
    },
  });
  return text + source.slice(end);
}

const kinds = (source: string): string => withKinds(source, (_, kind) => kind);

// The expressions of abaplint's grammar that hold names of the database. A FieldChain in them holds
// data of the program: the values of a view's parameters.
const DATABASE = new Set([
  'DatabaseConnection',
  'DatabaseTable',
  'SQLAliasField',
  'SQLAsName',
  'SQLCDSParameters',
  'SQLFieldName',
  'WithName',
]);

/** Where abaplint finds names of the database in `source`, one line of statements it has to know. */
function databaseNames(source: string): Set<number> {
  const found = new Set<number>();
  const visit = (node: abaplint.INode, isDatabase: boolean): void => {
    if (!(node instanceof abaplint.Nodes.TokenNode)) {
      const { name } = node.get().constructor;
      const inside = DATABASE.has(name) || (isDatabase && name !== 'FieldChain');
      for (const child of node.getChildren()) visit(child, inside);
    } else if (isDatabase) {
      const token = node.getFirstToken();
      const from = token.getCol() - 1;
      // It reads `m~matnr` as one token.
      found.add(from).add(from + token.getStr().indexOf('~') + 1);
    }
  };
  const file = new abaplint.MemoryFile('ztest.prog.abap', source);
  const program = new abaplint.Registry().addFile(file).parse().getFirstObject();
  for (const statement of (program as abaplint.ABAPObject).getABAPFiles()[0]!.getStatements()) {
    assert.notEqual(statement.get().constructor.name, 'Unknown', source);
    visit(statement, false);
  }
  return found;
}

const isDatabase = (kind: string): boolean => ['column', 'table', 'other'].includes(kind);

/** Checks the statements in `text`, each with its names replaced by their kinds below it. */
function check(text: string, isKnown = true): void {
  for (const pair of text.trim().split(/\n\s*\n/u)) {
    const lines = pair.split('\n').map((line) => line.trim());
    assert.equal(lines.length, 2, `a statement and what is left of it: ${pair}`);
    const [source, expected] = lines as [string, string];
    assert.equal(kinds(source), expected);
    if (!isKnown) continue;
    const found = databaseNames(source);
    assert.equal(
      withKinds(source, (_, kind) => (isDatabase(kind) ? 'database' : 'program')),
      withKinds(source, (from) => (found.has(from) ? 'database' : 'program')),
    );
  }
}

const nested = (name: string): string => `${'( '.repeat(20_000)}${name} = 1`;

describe('the names in ABAP SQL', () => {
  it('are told apart clause by clause in a query', () => {
    check(`
      SELECT matnr, mtart AS art FROM mara WHERE matnr = @lv ORDER BY matnr INTO TABLE @lt UP TO @max ROWS OFFSET @off.
      SELECT column, column AS other FROM table WHERE column = @abap ORDER BY column INTO TABLE @abap UP TO @abap ROWS OFFSET @abap.

      SELECT matnr mtart FROM mara INTO (lv1, lv2) WHERE matnr = lv AND mtart IN lr ORDER BY matnr.
      SELECT column column FROM table INTO (abap, abap) WHERE column = either AND column IN either ORDER BY column.

      SELECT SINGLE mara~matnr FROM mara INTO wa WHERE mara~matnr = ls-matnr.
      SELECT SINGLE column~column FROM table INTO abap WHERE column~column = either-either.

      SELECT FROM mara FIELDS matnr, mtart WHERE matnr = @lv INTO @DATA(ls).
      SELECT FROM table FIELDS column, column WHERE column = @abap INTO @DATA(abap).

      SELECT mtart COUNT( * ) MAX( brgew ) FROM mara INTO TABLE lt GROUP BY mtart HAVING MAX( brgew ) > lv.
      SELECT column COUNT( * ) MAX( column ) FROM table INTO TABLE abap GROUP BY column HAVING MAX( column ) > either.

      SELECT matnr FROM mara INTO TABLE lt PACKAGE SIZE lv UP TO max ROWS BYPASSING BUFFER WHERE mtart = lv2.
      SELECT column FROM table INTO TABLE abap PACKAGE SIZE abap UP TO abap ROWS BYPASSING BUFFER WHERE column = either.

      SELECT matnr FROM mara INTO TABLE lt FOR ALL ENTRIES IN lt_keys WHERE matnr = lt_keys-matnr.
      SELECT column FROM table INTO TABLE abap FOR ALL ENTRIES IN abap WHERE column = either-either.

      SELECT * FROM mara CLIENT SPECIFIED INTO CORRESPONDING FIELDS OF TABLE lt CONNECTION con WHERE mandt = lv.
      SELECT * FROM table CLIENT SPECIFIED INTO CORRESPONDING FIELDS OF TABLE abap CONNECTION other WHERE column = either.

      SELECT matnr FROM mara USING CLIENT @lv APPENDING TABLE @lt.
      SELECT column FROM table USING CLIENT @abap APPENDING TABLE @abap.

      SELECT matnr FROM mara APPENDING TABLE lt WHERE matnr = lv.
      SELECT column FROM table APPENDING TABLE abap WHERE column = either.

      SELECT * FROM mara AS m CLIENT SPECIFIED m~mandt INTO TABLE @lt.
      SELECT * FROM table AS other CLIENT SPECIFIED column~column INTO TABLE @abap.

      SELECT SINGLE * FROM mara INTO @ls CREATING READER FOR COLUMNS c1, c2 LOCATOR FOR ALL OTHER COLUMNS WHERE matnr = @lv.
      SELECT SINGLE * FROM table INTO @abap CREATING READER FOR COLUMNS column, column LOCATOR FOR ALL OTHER COLUMNS WHERE column = @abap.

      SELECT SINGLE FOR UPDATE * FROM mara INTO wa WHERE matnr = lv.
      SELECT SINGLE FOR UPDATE * FROM table INTO abap WHERE column = either.

      SELECT v~matnr FROM zview( p_date = @lv ) AS v WHERE matnr = @lv INTO TABLE @lt.
      SELECT column~column FROM table( other = @abap ) AS other WHERE column = @abap INTO TABLE @abap.

      OPEN CURSOR lc FOR SELECT matnr FROM mara WHERE matnr = lv.
      OPEN CURSOR abap FOR SELECT column FROM table WHERE column = either.

      OPEN CURSOR WITH HOLD @lc FOR SELECT matnr FROM mara WHERE matnr = @lv.
      OPEN CURSOR WITH HOLD @abap FOR SELECT column FROM table WHERE column = @abap.
    `);
    // abaplint does not mark the association.
    check(
      String.raw`
      SELECT maktx FROM zview\_text WHERE spras = 'E' INTO TABLE @lt.
      SELECT column FROM table\other WHERE column = 'E' INTO TABLE @abap.
      `,
      false,
    );
  });

  it('are columns where a condition compares or calculates with them, else data', () => {
    check(`
      SELECT matnr FROM mara INTO TABLE lt WHERE matnr EQ lv AND mtart NE lv2 AND brgew GT lv3 AND ntgew IN lr.
      SELECT column FROM table INTO TABLE abap WHERE column EQ either AND column NE either AND column GT either AND column IN either.

      SELECT matnr FROM mara INTO TABLE lt WHERE matnr LT lv AND mtart LE lv2 AND brgew GE lv3 AND ntgew <> lv4.
      SELECT column FROM table INTO TABLE abap WHERE column LT either AND column LE either AND column GE either AND column <> either.

      SELECT matnr FROM mara INTO TABLE lt WHERE NOT matnr BETWEEN lv AND lv2 AND mtart NOT IN lr AND ntgew IS NOT NULL.
      SELECT column FROM table INTO TABLE abap WHERE NOT column BETWEEN either AND either AND column NOT IN either AND column IS NOT NULL.

      SELECT matnr FROM mara INTO TABLE lt WHERE ( matnr = lv OR ( mtart = lv2 AND NOT ( matkl IN ( lv3, lv4 ) ) ) ).
      SELECT column FROM table INTO TABLE abap WHERE ( column = either OR ( column = either AND NOT ( column IN ( either, either ) ) ) ).

      SELECT matnr FROM mara INTO TABLE lt WHERE matnr LIKE pattern ESCAPE esc AND mtart NOT LIKE pattern AND matkl = lv.
      SELECT column FROM table INTO TABLE abap WHERE column LIKE abap ESCAPE either AND column NOT LIKE abap AND column = either.

      SELECT matnr FROM mara INTO TABLE lt WHERE matnr = lv+0(3) AND mtart = lcl=>const AND matkl = lo->attr AND ntgew = <fs>-ntgew.
      SELECT column FROM table INTO TABLE abap WHERE column = either+0(3) AND column = either=>either AND column = either->either AND column = either-either.

      UPDATE mara SET mtart = lv matkl = matkl + 1 WHERE matnr = lv2.
      UPDATE table SET column = either column = column + 1 WHERE column = either.

      DELETE FROM mara WHERE matnr = lv AND mtart IN lr.
      DELETE FROM table WHERE column = either AND column IN either.
    `);
  });

  it("are the database's wherever a statement marks those of the program with @", () => {
    check(`
      SELECT CASE mtart WHEN 'A' THEN matnr ELSE @lv END AS art FROM mara INTO TABLE @lt.
      SELECT CASE column WHEN 'A' THEN column ELSE @abap END AS other FROM table INTO TABLE @abap.

      SELECT coalesce( matnr, @lv ) AS c1, CAST( mtart AS CHAR( 3 ) ) AS c2, concat( matnr, @ls-comp ) AS c3 FROM mara INTO TABLE @DATA(lt).
      SELECT coalesce( column, @abap ) AS other, CAST( column AS CHAR( 3 ) ) AS other, concat( column, @abap-abap ) AS other FROM table INTO TABLE @DATA(abap).

      SELECT matnr FROM mara WHERE matnr = @( lv + 1 ) AND mtart IN ( @lv1, @lv2 ) AND matkl = @lt[ id = 1 ]-matkl INTO TABLE @lt.
      SELECT column FROM table WHERE column = @( abap + 1 ) AND column IN ( @abap, @abap ) AND column = @abap[ abap = 1 ]-abap INTO TABLE @abap.

      UPDATE mara SET mtart = @lv, matkl = @lv2 WHERE matnr = @lv3.
      UPDATE table SET column = @abap, column = @abap WHERE column = @abap.

      SELECT matnr FROM @lt AS i WHERE i~matnr = 1 INTO TABLE @lt2.
      SELECT column FROM @abap AS other WHERE column~column = 1 INTO TABLE @abap.

      SELECT matnr FROM mara WHERE brgew = @ls-brgew+2(3) INTO TABLE @lt.
      SELECT column FROM table WHERE column = @abap-abap+2(3) INTO TABLE @abap.
    `);
    // abaplint takes the right side of a comparison for data also where data is marked. It does not
    // know a comma without a blank, nor TO ONE after JOIN.
    check(
      `
      SELECT matnr,@lv AS c1,mtart FROM mara INTO TABLE @lt.
      SELECT column,@abap AS other,column FROM table INTO TABLE @abap.

      WITH +cte AS ( SELECT matnr FROM mara ) WITH ASSOCIATIONS ( JOIN TO ONE makt AS _text ON +cte~matnr = _text~matnr, JOIN marc AS _plant ON +cte~matnr = _plant~matnr ) SELECT * FROM +cte INTO TABLE @lt.
      WITH +other AS ( SELECT column FROM table ) WITH ASSOCIATIONS ( JOIN TO ONE table AS other ON +column~column = column~column, JOIN table AS other ON +column~column = column~column ) SELECT * FROM +other INTO TABLE @abap.

      SELECT matnr FROM mara WHERE brgew * 2 > ntgew INTO TABLE @lt.
      SELECT column FROM table WHERE column * 2 > column INTO TABLE @abap.
      `,
      false,
    );
  });

  it('are columns after the name of a source, but not after that of an interface', () => {
    check(`
      SELECT m~matnr t~maktx FROM mara AS m INNER JOIN makt AS t ON m~matnr = t~matnr AND t~spras = lv INTO TABLE lt.
      SELECT column~column column~column FROM table AS other INNER JOIN table AS other ON column~column = column~column AND column~column = either INTO TABLE abap.

      SELECT m~matnr FROM ( mara AS m LEFT OUTER JOIN makt ON makt~matnr = m~matnr ) INTO TABLE lt.
      SELECT column~column FROM ( table AS other LEFT OUTER JOIN table ON column~column = column~column ) INTO TABLE abap.

      SELECT matnr FROM mara AS m INTO TABLE lt WHERE matnr = m AND mtart = mara.
      SELECT column FROM table AS other INTO TABLE abap WHERE column = either AND column = either.

      SELECT matnr FROM mara AS m INTO TABLE lt WHERE EXISTS ( SELECT * FROM makt WHERE matnr = m~matnr AND spras = lv ).
      SELECT column FROM table AS other INTO TABLE abap WHERE EXISTS ( SELECT * FROM table WHERE column = column~column AND column = either ).
    `);
    check(
      `
      SELECT matnr FROM mara AS m INTO TABLE lt WHERE matnr = lif~attr AND mtart = mara~mtart.
      SELECT column FROM table AS other INTO TABLE abap WHERE column = either~either AND column = either~either.
      `,
      false,
    );
  });

  it('are data in parentheses without blanks that follow no name', () => {
    check(`
      SELECT (lv_list) FROM (lv_tab) INTO TABLE lt WHERE (lv_where) GROUP BY (lv_group) HAVING (ls-having) ORDER BY (lv_order).
      SELECT (abap) FROM (abap) INTO TABLE abap WHERE (abap) GROUP BY (abap) HAVING (abap-abap) ORDER BY (abap).

      SELECT MAX(matnr) FROM mara CONNECTION (lv_con) INTO lv1 WHERE matnr = lv AND (lv_where).
      SELECT MAX(column) FROM table CONNECTION (abap) INTO abap WHERE column = either AND (abap).

      UPDATE (lv_tab) SET (lv_set) WHERE (lv_where).
      UPDATE (abap) SET (abap) WHERE (abap).
    `);
  });

  it('start over in each query of a statement', () => {
    check(`
      SELECT matnr FROM mara WHERE matnr = @lv UNION ALL SELECT matnr FROM makt ORDER BY matnr INTO TABLE @lt.
      SELECT column FROM table WHERE column = @abap UNION ALL SELECT column FROM table ORDER BY column INTO TABLE @abap.

      WITH +cte AS ( SELECT matnr FROM mara AS m WHERE matnr = @lv ) SELECT c~matnr FROM +cte AS c INTO TABLE @lt.
      WITH +other AS ( SELECT column FROM table AS other WHERE column = @abap ) SELECT column~column FROM +other AS other INTO TABLE @abap.

      SELECT * FROM mara AS m WHERE matnr = ( SELECT MAX( matnr ) FROM makt WHERE spras = m~spras ) INTO TABLE @lt.
      SELECT * FROM table AS other WHERE column = ( SELECT MAX( column ) FROM table WHERE column = column~column ) INTO TABLE @abap.

      INSERT mara FROM ( SELECT matnr FROM makt WHERE spras = 'E' ).
      INSERT other FROM ( SELECT column FROM table WHERE column = 'E' ).

      MODIFY mara FROM ( SELECT matnr FROM makt WHERE spras = 'E' ).
      MODIFY other FROM ( SELECT column FROM table WHERE column = 'E' ).
    `);
  });

  it('are the table a statement changes and the data it writes', () => {
    check(`
      UPDATE mara FROM wa.
      UPDATE table FROM abap.

      UPDATE mara CLIENT SPECIFIED SET mtart = lv WHERE mandt = lv2.
      UPDATE table CLIENT SPECIFIED SET column = either WHERE column = either.

      INSERT INTO mara VALUES wa.
      INSERT INTO other VALUES abap.

      INSERT INTO mara CONNECTION con VALUES wa.
      INSERT INTO other CONNECTION other VALUES abap.

      INSERT mara FROM wa.
      INSERT other FROM abap.

      INSERT mara FROM TABLE lt ACCEPTING DUPLICATE KEYS.
      INSERT other FROM TABLE abap ACCEPTING DUPLICATE KEYS.

      MODIFY mara FROM TABLE lt.
      MODIFY other FROM TABLE abap.

      MODIFY mara FROM @wa.
      MODIFY other FROM @abap.

      MODIFY mara CLIENT SPECIFIED FROM wa.
      MODIFY other CLIENT SPECIFIED FROM abap.

      MODIFY mara CONNECTION con FROM wa.
      MODIFY other CONNECTION other FROM abap.

      MODIFY mara USING CLIENT lv FROM wa.
      MODIFY other USING CLIENT abap FROM abap.

      DELETE mara FROM TABLE lt.
      DELETE other FROM TABLE abap.

      DELETE FROM mara CONNECTION con WHERE matnr = lv.
      DELETE FROM table CONNECTION other WHERE column = either.
    `);
    // For abaplint a component of the structure written, which is no name of the program either.
    check(
      `
      UPDATE mara FROM @wa INDICATORS SET STRUCTURE ind.
      UPDATE table FROM @abap INDICATORS SET STRUCTURE other.
      `,
      false,
    );
  });

  it('are data in statements that change internal tables, data clusters or files', () => {
    check(`
      INSERT wa INTO TABLE lt.
      INSERT abap INTO TABLE abap.

      INSERT LINES OF lt INTO lt2 INDEX lv.
      INSERT LINES OF abap INTO abap INDEX abap.

      MODIFY lt FROM wa TRANSPORTING matnr WHERE matnr = lv.
      MODIFY abap FROM abap TRANSPORTING abap WHERE abap = abap.

      MODIFY TABLE lt FROM wa USING KEY sk.
      MODIFY TABLE abap FROM abap USING KEY abap.

      DELETE lt WHERE matnr = lv.
      DELETE abap WHERE abap = abap.

      DELETE lt USING KEY sk WHERE matnr = lv.
      DELETE abap USING KEY abap WHERE abap = abap.

      DELETE lt FROM lv1 TO lv2.
      DELETE abap FROM abap TO abap.

      DELETE ADJACENT DUPLICATES FROM lt COMPARING matnr.
      DELETE ADJACENT DUPLICATES FROM abap COMPARING abap.

      DELETE FROM MEMORY ID lv.
      DELETE FROM MEMORY ID abap.

      DELETE FROM DATABASE indx(ar) ID lv.
      DELETE FROM DATABASE abap(abap) ID abap.

      DELETE FROM SHARED BUFFER indx(ar) ID lv.
      DELETE FROM SHARED BUFFER abap(abap) ID abap.

      OPEN DATASET lv FOR INPUT IN TEXT MODE ENCODING DEFAULT.
      OPEN DATASET abap FOR INPUT IN TEXT MODE ENCODING DEFAULT.

      READ TABLE lt INTO wa WITH KEY matnr = lv.
      READ TABLE none INTO none WITH KEY none = none.
    `);
  });

  it('are told apart in each statement of a chain', () => {
    check(`
      SELECT matnr FROM: mara INTO TABLE lt1 WHERE matnr = lv, marc INTO TABLE lt2 WHERE matnr = lv.
      SELECT column FROM: table INTO TABLE abap WHERE column = either, table INTO TABLE abap WHERE column = either.

      SELECT SINGLE: matnr FROM mara INTO lv1, mtart FROM mara INTO lv2 WHERE matnr = lv.
      SELECT SINGLE: column FROM table INTO abap, column FROM table INTO abap WHERE column = either.

      DELETE: FROM mara WHERE matnr = lv, lt WHERE matnr = lv, FROM makt.
      DELETE: FROM table WHERE column = either, abap WHERE abap = abap, FROM table.

      INSERT: mara FROM wa, INTO makt VALUES wa, wa INTO TABLE lt.
      INSERT: other FROM abap, INTO other VALUES abap, abap INTO TABLE abap.

      INSERT mara FROM: wa1, wa2.
      INSERT other FROM: abap, abap.

      UPDATE mara SET: mtart = lv WHERE matnr = lv2, matkl = @lv3 WHERE matnr = @lv4.
      UPDATE table SET: column = either WHERE column = either, column = @abap WHERE column = @abap.
    `);
  });

  it('are names where they are spelled like clause words', () => {
    check(`
      SELECT where~matnr, matnr AS order FROM mara AS where ORDER BY matnr INTO TABLE @group.
      SELECT column~column, column AS other FROM table AS other ORDER BY column INTO TABLE @abap.

      SELECT matnr FROM mara INTO TABLE where WHERE matnr = lv.
      SELECT column FROM table INTO TABLE abap WHERE column = either.

      SELECT matnr FROM: mara AS from INTO TABLE lt, marc AS set INTO TABLE lt WHERE set~matnr = lv.
      SELECT column FROM: table AS other INTO TABLE abap, table AS other INTO TABLE abap WHERE column~column = either.
    `);
  });

  it('are told apart while the statement is being typed', () => {
    check(
      `
      SELECT matnr, FROM mara INTO TABLE lt WHERE matnr = lv
      SELECT column, FROM table INTO TABLE abap WHERE column = either

      SELECT m~ FROM mara AS m WHERE m~matnr = @ INTO TABLE @lt.
      SELECT column~ FROM table AS other WHERE column~column = @ INTO TABLE @abap.

      SELECT matnr FROM ( mara AS m INNER JOIN makt AS t ON m~matnr = t~matnr
      SELECT column FROM ( table AS other INNER JOIN table AS other ON column~column = column~column

      SELECT matnr FROM mara INTO TABLE lt WHERE ( matnr = lv AND ( mtart = lv2
      SELECT column FROM table INTO TABLE abap WHERE ( column = either AND ( column = either

      SELECT matnr FROM mara INTO TABLE lt WHERE matnr = lv %_HINTS ORACLE hint
      SELECT column FROM table INTO TABLE abap WHERE column = either either ORACLE abap

      SELECT matnr FROM mara WHERE ( matnr = lv )INTO TABLE lt BYPASSING buffr OFFSET lv
      SELECT column FROM table WHERE ( column = either )INTO TABLE abap BYPASSING other OFFSET abap

      WITH +cte AS ( SELECT matnr FROM mara
      WITH +other AS ( SELECT column FROM table

      UPDATE mara SET
      UPDATE table SET

      DELETE FROM mara
      DELETE FROM table

      OPEN CURSOR lc
      OPEN CURSOR abap

      MODIFY mara FROM
      MODIFY abap FROM
      `,
      false,
    );
  });

  it('are read in parentheses nested deeper than the call stack', () => {
    assert.equal(
      kinds(`SELECT matnr FROM mara INTO TABLE lt WHERE ${nested('mtart')}`),
      `SELECT column FROM table INTO TABLE abap WHERE ${nested('either')}`,
    );
  });
});

/** The sources a name at the mark can refer to, each as `name: table`. */
function sources(source: string): string[] {
  const { state, pos } = at(source);
  const tree = syntaxTree(state);
  const place = sqlPlaceAt(tree, tree.resolveInner(pos, -1), pos, state.doc);
  return visibleSources(place?.query).map(({ name, table }) => `${name}: ${table}`);
}

describe('the sources of a query', () => {
  it('are its tables by their alias, else by themselves', () => {
    const joined = 'FROM mara AS m INNER JOIN makt ON makt~matnr = m~matnr';
    assert.deepEqual(sources(`SELECT § ${joined} INTO TABLE @lt.`), ['m: mara', 'makt: makt']);
    assert.deepEqual(sources(`SELECT matnr ${joined} WHERE §.`), ['m: mara', 'makt: makt']);
    assert.deepEqual(sources('SELECT matnr FROM ( mara AS m CROSS JOIN makt AS t ) WHERE §.'), [
      'm: mara',
      't: makt',
    ]);
    assert.deepEqual(sources('SELECT § FROM zview( p_date = @lv ) AS v.'), ['v: zview']);
    assert.deepEqual(sources('DELETE FROM mara WHERE §.'), ['mara: mara']);
    assert.deepEqual(sources('UPDATE mara SET §.'), ['mara: mara']);
    assert.deepEqual(sources('SELECT SINGLE * FROM update CLIENT SPECIFIED INTO §.'), [
      'update: update',
    ]);
  });

  it('have no table where the statement does not name one', () => {
    for (const source of ['(lv_tab)', '@lt', '+cte', String.raw`zview\_text`]) {
      assert.deepEqual(sources(`SELECT § FROM ${source} INTO TABLE @lt2.`), [
        'undefined: undefined',
      ]);
      assert.deepEqual(sources(`SELECT § FROM ${source} AS s INTO TABLE @lt2.`), ['s: undefined']);
    }
  });

  it('are those of the query a name is in, then those of the queries around it', () => {
    const exists = 'SELECT matnr FROM mara AS m WHERE EXISTS ( SELECT * FROM makt AS t WHERE';
    assert.deepEqual(sources(`${exists} § ) AND mtart = 1.`), ['t: makt', 'm: mara']);
    assert.deepEqual(sources(`${exists} spras = 1 ) AND §.`), ['m: mara']);
    assert.deepEqual(sources('WITH +a AS ( SELECT § FROM mara ) SELECT * FROM +a.'), [
      'mara: mara',
    ]);
    assert.deepEqual(sources('SELECT § FROM mara UNION SELECT matnr FROM makt.'), ['mara: mara']);
    assert.deepEqual(sources('SELECT matnr FROM mara UNION SELECT § FROM makt.'), ['makt: makt']);
  });

  it('are those of one statement of a chain', () => {
    assert.deepEqual(sources('SELECT matnr FROM: mara WHERE §, makt WHERE spras = 1.'), [
      'mara: mara',
    ]);
    assert.deepEqual(sources('SELECT matnr FROM: mara WHERE mtart = 1, makt WHERE §.'), [
      'makt: makt',
    ]);
  });

  it('do not swallow a following clause keyword after an incomplete FROM or JOIN', () => {
    assert.deepEqual(sources('SELECT * FROM  WHERE matnr = §.'), []);
    assert.deepEqual(sources('SELECT * FROM mara INNER JOIN  ON m~matnr = §.'), ['mara: mara']);
  });
});
