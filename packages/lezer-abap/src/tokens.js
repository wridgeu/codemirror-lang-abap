/* Keyword lists are derived from Monaco Editor's ABAP grammar (MIT, Microsoft Corporation; see
 * NOTICE), regrouped and extended up to ABAP 7.58. */
import { ContextTracker, ExternalTokenizer } from '@lezer/lr';
import * as terms from './parser.terms.js';

// One external tokenizer reads every word, selector, host variable and column-1 `*` comment. It
// works on char codes with an incremental case-folded hash, so a word costs one pass and one Map
// lookup; look ahead stays within the statement, mostly within a few characters.

// ABAP keywords (statement and addition words). Hyphenated ones are matched before `-` splits a
// name into a component selector.
const KEYWORDS = `
abap-source abbreviated abstract accept accepting according activation actual add add-corresponding
adjacent after alias aliases align all allocate alpha analysis analyzer and append appendage
appending application archive area arithmetic as ascending aspect assert assign assigned assigning
association asynchronous attributes authority authority-check back background backup backward badi
base before between big binary bintohex bit black blank blanks blob block blocks blue bound
boundaries bounds boxed break-point buffer by bypassing byte byte-order call calling cast casting
center centered chain-input chain-request change changing channels character char-to-hex check
checkbox ci_ circular class-coding class-data class-events class-methods class-pool clear client
clob clock close code coding col_background col_group col_heading col_key col_negative col_normal
col_positive col_total collect color column columns comment comments commit common communication
comparing component components compression compute concatenate cond condense condition connect
connection constants context contexts continue control controls conv conversion convert copies copy
corresponding country cover cpi create creating critical currency currency_conversion current cursor
cursor-selection customer customer-function dangerous data database datainfo dataset date daylight
dd/mm/yy dd/mm/yyyy ddmmyy deallocate decimals declarations deep default deferred defining
definition delete deleting demand department descending describe destination detail dialog directory
disconnect display display-mode distinct divide divide-corresponding division dummy duplicate
duplicates duration during dynamic dynpro edit editor-call empty enabled enabling encoding endian
ending end-lines end-of-editing end-of-file engineering enhancement-point enhancements entries entry
enum environment equiv errormessage errors escaping event events exact except exception exceptions
exception-table exclude excluding execute exists exit exit-command expand expanding expiration
explicit exponent export exporting extend extended extension extract fail fetch field field-groups
fields field-symbol field-symbols file filter filters filter-table final first first-line
fixed-point fkeq fkge flush font for format forward found frame frames free friends from
functionality function-pool further gaps generate get giving gkeq gkge global grant green group
groups handle handler harmless hashed having hdb header headers heading head-lines help-id
help-request hextobin hide high hint hold hotspot icon id identification identifier ids ignore
ignoring immediately implementation implementations implemented implicit import importing in
inactive incl include includes including increment index index-line infotypes inheriting init
initial inner inout input insert instance instances intensified interface-pool interfaces internal
intervals into inverse inverted-date is iso job join keep keeping kernel key keys keywords kind
language last late layout leading leave left-justified leftplus leftspace legacy let level levels
like line line-count linefeed line-selection line-size list listbox list-processing little llang
load lob local locale locator logfile logical log-point long low lpi mail main major-id mapping
margin mark mask matchcode maximum medium members memory mesh message message-id messages messaging
methods minimum minor-id mm/dd/yy mm/dd/yyyy mmddyy mode modif modifier modify move
move-corresponding multiply multiply-corresponding name nametab native nested nesting new new-line
new-page new-section next no no-display no-extension no-gap no-gaps no-grouping no-heading
no-scrolling no-sign no-title no-topofpage no-zero node nodes non-unicode non-unique not null number
object objects obligatory occurrence occurrences occurs of off offset ole only open option optional
options or order other others out outer output output-length overflow overlay pack package pad
padding page pages parameter parameters parameter-table part partially pattern percentage perform
performing person pf-status pink places pool pos_high pos_low position pragmas precompiled preferred
preserving primary print print-control priority private procedure process program property protected
provided public push pushbutton put queue-only quickinfo radiobutton raise raising range ranges read
reader read-only receive received receiver receiving red redefinition reduce reduced ref reference
refresh regex reject remote renaming replacement replacing report request requested reserve reset
resolution respecting responsible result results resumable resume retry return returncode returning
returns right-justified rightplus rightspace risk rmc_communication_failure rmc_invalid_status
rmc_system_failure role rollback rows run sap sap-spool saving scale_preserving
scale_preserving_scientific scan scientific scientific_with_leading_zero scroll scroll-boundary
scrolling search secondary seconds section selection selections selection-screen selection-set
selection-sets selection-table select-options send separate separated set shared shift short
shortdump-id sign_as_postfix single size skip skipping smart some sort sortable sorted source
specified split spool spots sql sqlscript stable stamp standard starting start-of-editing state
statement statements static statics statusinfo step step-loop stop strict structure structures style
subkey submatches submit subroutine subscreen subtract subtract-corresponding suffix summary summing
supplied supply suppress switch switchstates symbol syncpoints syntax syntax-check syntax-trace
system-call system-exceptions system-exit tab tabbed table tables tableview tabstrip target task
tasks test testing text textpool then throw time times timestamp timezone title titlebar title-lines
to tokenization tokens top-lines trace-file trace-table trailing transaction transfer transformation
translate transporting trmac truncate truncation type type-pool type-pools types uline unassign
under unicode union unique unit_conversion unix unpack until unwind up update user user-command
using utf-8 valid value value-request values vary varying verification-message version via view
visible wait warning whenever where width window windows with-heading without with-title word work
write writer xml xsd yellow yes yymmdd zero zone abap_system_timezone abap_user_timezone access
action adabas adjust_numbers allow_precision_loss allowed amdp applicationuser as_geo_json as400
associations balance behavior breakup bulk cds cds_client check_before_save child clients cross
cycles db2 db6 ddl deterministic discarding entities entity error failed finalize following full
graph grouping hierarchy incremental indicator indicators intersect leaves link locale_sap lock
locks many mapped matched measures mssqlnt multiple nodetype nulls one operations oracle orphans
over parent parents partition pcre period pfcg_mapping preceding privileged projection redirected
reported response responses root row save schema session sets shortdump siblings spantree start
subtotal sybase total trace-entry unbounded uuid verbatim find replace sum length upper lower match
count left right lines escape authorization permissions features determine determination validate
validation precheck numbering
`;

// Built-in types that are never names in practice.
const TYPES = `
string xstring decfloat decfloat16 decfloat34 int8 utclong abap_bool any clike csequence numeric
simple xsequence
`;

// Single-letter and dictionary types: types only after TYPE / LIKE / AS / TABLE OF / REF TO or
// directly before `(` (CONV i( ... )), otherwise ordinary names (`DATA i TYPE i.`).
const TYPE_POSITION_TYPES = `
b c d f i n p s t x accp char clnt cuky curr datn dats d16d d16n d16r d34d d34n d34r dec df16_dec
df16_raw df16_scl df34_dec df34_raw df34_scl fltp geom_ewkb int1 int2 int4 lang lchr lraw numc prec
quan raw rawstring sstring timn tims unit utcl varc
`;

// Built-in functions (ABAP and ABAP SQL): functions only when `(` follows directly.
const FUNCTIONS = `
abs acos asin atan bit-set boolc boolx ceil char_off charlen cmax cmin concat_lines_of condense
contains contains_any_not_of contains_any_of cos cosh count count_any_not_of count_any_of dbmaxlen
distance escape exp find find_any_not_of find_any_of find_end floor frac from_mixed insert ipow
line_exists line_index lines log log10 match matches nmax nmin numofchar repeat replace rescale
reverse round segment shift_left shift_right sign sin sinh sqrt strlen substring substring_after
substring_before substring_from substring_to tan tanh to_lower to_mixed to_upper translate trunc
utclong_add utclong_current utclong_diff xsdbool xstrlen avg max min sum string_agg median stddev
var corr corr_spearman coalesce concat concat_with_space instr length left lower lpad ltrim rpad
rtrim right upper division mod like_regexpr locate locate_regexpr occurrences_regexpr
replace_regexpr substring_regexpr uuid bintohex hextobin dats_add_days dats_add_months
dats_days_between dats_is_valid dats_tims_to_tstmp dats_from_datn dats_to_datn datn_add_days
datn_add_months datn_days_between tims_is_valid tims_from_timn tims_to_timn tstmp_add_seconds
tstmp_current_utctimestamp tstmp_is_valid tstmp_seconds_between tstmp_to_dats tstmp_to_dst
tstmp_to_tims tstmpl_from_utcl tstmpl_to_utcl utcl_add_seconds utcl_current utcl_seconds_between
as_geo_json currency_conversion unit_conversion fltp_to_dec decimal_shift first_value last_value
lag lead ntile rank dense_rank row_number hierarchy_ancestors hierarchy_ancestors_aggregate
hierarchy_descendants hierarchy_descendants_aggregate hierarchy_siblings to_blob to_clob
abap_system_timezone abap_user_timezone
`;

const CONSTANTS = 'abap_true abap_false abap_undefined space';
const SELF = 'me super';
const SYSTEM_VARIABLES = 'sy syst screen table_line';

// Comparison and arithmetic words: operators only after an operand (`IF a LT b`, not `LOOP AT lt`).
const OPERATOR_WORDS = `
div mod bit-and bit-not bit-or bit-xor bt byte-ca byte-cn byte-co byte-cs byte-na byte-ns ca cn co
cp cs eq ge gt le lt na nb ne np ns
`;

// Report event keywords; AT SELECTION-SCREEN / LINE-SELECTION / USER-COMMAND / PFnn via `at`.
const EVENTS =
  'initialization start-of-selection end-of-selection top-of-page end-of-page load-of-program';

// Block keywords are the grammar's all-caps terms: the word is the term name in lower case with
// `-` for `_` (END_OF_DEFINITION). CATCH SYSTEM-EXCEPTIONS is CATCH plus a look ahead.
// `cond` names the look ahead that decides whether the word opens its block (CONDITIONS).
const BLOCK_CONDS = {
  class: 'class',
  interface: 'interface',
  at: 'at',
  catch: 'catch',
  select: 'select',
  with: 'with',
  on: 'on',
  exec: 'exec',
  begin: 'of',
  end: 'of'
};

// Word kinds.
const KEYWORD = 1;
const TYPE = 2;
const WEAK_TYPE = 3;
const CONSTANT = 4;
const SELF_KIND = 5;
const SYSVAR = 6;
const OPERATOR_WORD = 7;
const BLOCK = 8;

/** `c` in lower case (ASCII letters only). */
const fold = (c) => (c >= 65 && c <= 90 ? c | 32 : c);
/** The word hash `h` extended by the char code `c`. */
const step = (h, c) => (Math.imul(h, 31) + c) | 0;

/** Case-folded hash of `word`, the same as the tokenizer computes while reading. */
function hashOf(word) {
  let h = 0;
  for (let i = 0; i < word.length; i++) h = step(h, word.charCodeAt(i));
  return h;
}

const table = new Map();
// Hashes of hyphenated keywords' leading parts (`move`, `end-of`), so `ls-comp` stops at once.
const hyphenPrefixes = new Set();

function entryFor(word) {
  const h = hashOf(word);
  let list = table.get(h);
  if (!list) table.set(h, (list = []));
  let entry = list.find((e) => e.word === word);
  if (!entry) {
    list.push(
      (entry = {
        word,
        kind: 0,
        func: false,
        term: -1,
        cond: '',
        declaration: false,
        opener: false,
        section: false
      })
    );
    for (let i = word.indexOf('-'); i > 0; i = word.indexOf('-', i + 1)) {
      hyphenPrefixes.add(hashOf(word.slice(0, i)));
    }
  }
  return entry;
}

/** Gives each word of the list its kind (and term); a word may have one kind only. */
function define(list, props) {
  for (const word of list.trim().split(/\s+/)) {
    const entry = entryFor(word);
    if (entry.kind) throw new Error(`lezer-abap: "${word}" is in two word lists`);
    Object.assign(entry, props);
  }
}

define(KEYWORDS, { kind: KEYWORD });
define(TYPES, { kind: TYPE });
define(TYPE_POSITION_TYPES, { kind: WEAK_TYPE });
define(CONSTANTS, { kind: CONSTANT });
define(SELF, { kind: SELF_KIND });
define(SYSTEM_VARIABLES, { kind: SYSVAR });
define(OPERATOR_WORDS, { kind: OPERATOR_WORD });
define(EVENTS, { kind: BLOCK, term: terms.EventKeyword });
for (const [name, term] of Object.entries(terms)) {
  if (!/^[A-Z_]+$/.test(name) || term === terms.CATCH_SYSTEM_EXCEPTIONS) continue;
  const word = name.toLowerCase().replaceAll('_', '-');
  define(word, { kind: BLOCK, term, cond: BLOCK_CONDS[word] ?? '' });
}
for (const word of FUNCTIONS.trim().split(/\s+/)) entryFor(word).func = true;
for (const word of ['public', 'protected', 'private']) entryFor(word).section = true;
for (const word of ['data', 'final', 'field-symbol']) entryFor(word).declaration = true;
// Words whose next word is the name they declare or call, never a keyword (`CLASS load`).
for (const word of 'class interface method methods class-methods form perform function module data types constants statics class-data'.split(
  ' '
)) {
  entryFor(word).opener = true;
}

// Character classes.
const WORD = 1;
const START = 2;
const chars = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  const ch = String.fromCharCode(c);
  if (/[a-zA-Z_%$]/.test(ch)) chars[c] = WORD | START;
  else if (/[0-9]/.test(ch)) chars[c] = WORD;
}
const isWord = (c) => c >= 0 && c < 128 && (chars[c] & WORD) !== 0;
const isStart = (c) => c >= 0 && c < 128 && (chars[c] & START) !== 0;

const TAB = 9;
const NEWLINE = 10;
const CR = 13;
const SPACE = 32;
const BANG = 33;
const DQUOTE = 34;
const QUOTE = 39;
const LPAREN = 40;
const RPAREN = 41;
const STAR = 42;
const PLUS = 43;
const COMMA = 44;
const MINUS = 45;
const PERIOD = 46;
const SLASH = 47;
const EQUALS = 61;
const GT = 62;
const AT_SIGN = 64;
const BACKSLASH = 92;
const RBRACKET = 93;
const BACKQUOTE = 96;
const LBRACE = 123;
const PIPE = 124;
const RBRACE = 125;
const TILDE = 126;

const isSpace = (c) => c === SPACE || c === NEWLINE || c === TAB || c === CR;
const isLineSpace = (c) => c === SPACE || c === TAB || c === CR;
/** Whether `c` opens a literal or template (`'`, backquote, `|`). */
const isQuote = (c) => c === QUOTE || c === BACKQUOTE || c === PIPE;

// Look-ahead bounds: words of a statement header, and a whole SELECT / WITH statement.
const HEADER_LIMIT = 256;
const STATEMENT_LIMIT = 4000;

/** Whether a comment starts at `offset`: `"` anywhere, `*` in column 1. */
function commentAt(input, offset) {
  const c = input.peek(offset);
  if (c === DQUOTE) return true;
  const before = input.peek(offset - 1);
  return c === STAR && (before === NEWLINE || before === -1);
}

/** Offset of the line break (or input end) from `offset`, at most `limit`. */
function lineEnd(input, offset, limit) {
  let i = offset;
  while (i < limit && input.peek(i) !== NEWLINE && input.peek(i) !== -1) i++;
  return i;
}

/** `<name>` or a `/namespace/` prefix length at `offset`, or 0. */
function namespaceLength(input, offset) {
  let i = offset + 1;
  while (isWord(input.peek(i))) i++;
  return i > offset + 1 && input.peek(i) === SLASH && isStart(input.peek(i + 1))
    ? i + 1 - offset
    : 0;
}

// The word being read: its case-folded char codes in `buf` (`bufLen` long) and its end offset in
// `nameEnd`. Module scratch state rather than return objects, since every word passes here.
const buf = new Int32Array(64);
let bufLen = 0;
let nameEnd = 0;
// Second buffer for the word before the input position, so reading it keeps `buf` intact.
const prevBuf = new Int32Array(64);

/** Reads a name (optional namespace, word chars) at `offset` into `buf` / `nameEnd`; its hash. */
function readName(input, offset) {
  let i = offset;
  let h = 0;
  bufLen = 0;
  const ns = input.peek(i) === SLASH ? namespaceLength(input, i) : 0;
  for (const end = i + ns; i < end; i++) {
    const c = fold(input.peek(i));
    h = step(h, c);
    if (bufLen < 64) buf[bufLen++] = c;
  }
  for (let c = input.peek(i); isWord(c); c = input.peek(++i)) {
    c = fold(c);
    h = step(h, c);
    if (bufLen < 64) buf[bufLen++] = c;
  }
  nameEnd = i;
  return h;
}

/** The table entry for the `length` char codes in `codes` with hash `h`, or undefined. */
function lookup(h, length, codes = buf) {
  const list = table.get(h);
  if (!list || length > 64) return undefined;
  outer: for (const entry of list) {
    if (entry.word.length !== length) continue;
    for (let i = 0; i < length; i++) if (entry.word.charCodeAt(i) !== codes[i]) continue outer;
    return entry;
  }
  return undefined;
}

/** Whether the character `c` closes an operand, so `-` / `=>` / `~` after it select a component. */
function closesOperand(c) {
  return isWord(c) || c === RPAREN || c === RBRACKET || c === GT;
}

/** Whether the token at the input position directly follows a component selector. */
function afterSelector(input) {
  const c = input.peek(-1);
  if (c === TILDE || c === BACKSLASH) return true;
  if (c === GT) return input.peek(-2) === MINUS || input.peek(-2) === EQUALS;
  return c === MINUS && closesOperand(input.peek(-2));
}

/** Whether a component selector starts at `offset` (directly after a name). */
function selectorAt(input, offset) {
  const c = input.peek(offset);
  const next = input.peek(offset + 1);
  if (c === MINUS) return next === GT || isWord(next) || next === SLASH;
  if (c === EQUALS) {
    // `=>(name)` calls a dynamic method: (lv_class)=>(lv_method).
    const after = input.peek(offset + 2);
    return next === GT && (isStart(after) || after === SLASH || after === LPAREN);
  }
  return c === TILDE && (isStart(next) || next === SLASH);
}

/** Offset of the next character after spaces and comments, from `offset`, at most to `limit`. */
function skipBlank(input, offset, limit) {
  let i = offset;
  while (i < limit) {
    if (isSpace(input.peek(i))) i++;
    else if (commentAt(input, i)) i = lineEnd(input, i, limit);
    else break;
  }
  return i;
}

/** The lower-case word (with hyphens) after blanks from `offset`, and the offset after it. */
function nextWord(input, offset) {
  const start = skipBlank(input, offset, offset + HEADER_LIMIT);
  let word = '';
  let i = start;
  for (
    let c = input.peek(i);
    (isWord(c) || c === MINUS || c === SLASH) && i - start < 64;
    c = input.peek(++i)
  ) {
    word += String.fromCharCode(fold(c));
  }
  return { word, end: i };
}

/** Whether `=` (an assignment or comparison, not `=>` / `==`) follows after spaces. */
function equalsFollows(input, offset) {
  let i = offset;
  while (input.peek(i) === SPACE) i++;
  const next = input.peek(i + 1);
  return input.peek(i) === EQUALS && next !== GT && next !== EQUALS;
}

/** Whether the word before the input position (after spaces) is in `words`, case-insensitively. */
function previousWordIn(input, words, skip = 0) {
  let i = -1;
  while (isSpace(input.peek(i))) i--;
  for (let n = 0; n < skip; n++) {
    while (isWord(input.peek(i)) || input.peek(i) === MINUS) i--;
    while (isSpace(input.peek(i))) i--;
  }
  let word = '';
  for (let c = input.peek(i); isWord(c) && word.length < 16; c = input.peek(--i)) {
    word = String.fromCharCode(fold(c)) + word;
  }
  return words.includes(word);
}

/**
 * Whether a type name ending at `end` is in type position: TYPE i, LIKE, TABLE OF, RANGE OF, REF
 * TO, or AS directly before `)` (CAST( a AS i )); other AS name aliases (`AS b`).
 */
function typePosition(input, end) {
  return (
    previousWordIn(input, ['type', 'like']) ||
    (previousWordIn(input, ['as']) &&
      input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === RPAREN) ||
    (previousWordIn(input, ['of']) && previousWordIn(input, ['table', 'range'], 1)) ||
    (previousWordIn(input, ['to']) && previousWordIn(input, ['ref'], 1))
  );
}

/**
 * The table entry of the word (with hyphens) whose last character is at `end`: undefined for a
 * name, null when no word ends there.
 */
function entryEndingAt(input, end) {
  if (!isWord(input.peek(end))) return null;
  let start = end;
  while (isWord(input.peek(start - 1)) || input.peek(start - 1) === MINUS) start--;
  // !name is an escaped name, never a keyword.
  if (input.peek(start - 1) === BANG) return undefined;
  let h = 0;
  let length = 0;
  for (let j = start; j <= end; j++) {
    const c = fold(input.peek(j));
    h = step(h, c);
    if (length < 64) prevBuf[length++] = c;
  }
  return lookup(h, length, prevBuf);
}

/** The table entry of the word before the input position after spaces (see entryEndingAt). */
function previousEntry(input) {
  let i = -1;
  while (isSpace(input.peek(i))) i--;
  return entryEndingAt(input, i);
}

/** Whether an operand ends before the word at the input position (`a LT b`, not `AT lt`). */
function operandEndsBefore(input) {
  let i = -1;
  while (isSpace(input.peek(i))) i--;
  const c = input.peek(i);
  if (c === RPAREN || c === RBRACKET || c === GT || isQuote(c)) return true;
  const entry = previousEntry(input);
  if (entry === null) return false;
  // A name or number (no table word starts with a digit) ends an operand; a keyword does not.
  const kind = entry?.kind;
  return kind !== KEYWORD && kind !== OPERATOR_WORD && kind !== BLOCK;
}

/** Whether the word at the input position is the name a definition word declares (`CLASS load`). */
function nameAfterOpener(input) {
  const c = input.peek(-1);
  return (c === SPACE || c === TAB || c === NEWLINE) && previousEntry(input)?.opener === true;
}

/**
 * The last character before the input position outside blanks and comments (-1 at the start of
 * the input or after 8 lines of comments), and whether a line break came between.
 */
function precedingChar(input) {
  let i = -1;
  let crossedLine = false;
  for (let lines = 0; lines < 8; lines++) {
    while (isLineSpace(input.peek(i))) i--;
    const c = input.peek(i);
    if (c !== NEWLINE) return { c, crossedLine };
    crossedLine = true;
    // Previous line: its last character outside a `"` comment, or skip a `*` comment line.
    let start = i - 1;
    while (input.peek(start) !== NEWLINE && input.peek(start) !== -1 && i - start < 512) start--;
    start++;
    if (input.peek(start) === STAR) {
      i = start - 1;
      continue;
    }
    i = codeEnd(input, start, i) - 1;
    while (isLineSpace(input.peek(i))) i--;
    if (input.peek(i) !== NEWLINE) return { c: input.peek(i), crossedLine };
  }
  return { c: -1, crossedLine };
}

/** Offset where the line from `start` to `end` turns into a `"` comment (literal aware), or end. */
function codeEnd(input, start, end) {
  let quote = 0;
  for (let j = start; j < end; j++) {
    const d = input.peek(j);
    if (quote) {
      if (d === quote) quote = 0;
    } else if (isQuote(d)) quote = d;
    else if (d === DQUOTE) return j;
  }
  return end;
}

/** Whether the parser is in a macro body or native SQL, where block keywords are plain words. */
const opaque = (stack) => stack.canShift(terms.END_OF_DEFINITION) || stack.canShift(terms.ENDEXEC);

// ---------------------------------------------------------------------------------------------
// SELECT / WITH statements: the statement is read once up to its period into depth-0 items
// (lower-case words, `,`, `*` and `()` for a bracket group), skipping literals, templates and
// comments.

/**
 * Offset after the string template starting at `offset` (escapes and nested `{ }` aware); its
 * literal text ends at the line end.
 */
function skipTemplate(input, offset, limit) {
  let i = offset + 1;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === PIPE) return i + 1;
    if (c === NEWLINE) return i;
    if (c === BACKSLASH) i += 2;
    else if (c === LBRACE) i = skipEmbedded(input, i + 1, limit);
    else i++;
  }
  return i;
}

/** Offset after the `}` closing an embedded expression that starts at `offset`. */
function skipEmbedded(input, offset, limit) {
  let i = offset;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === RBRACE) return i + 1;
    if (c === PIPE) i = skipTemplate(input, i, limit);
    else if (c === QUOTE || c === BACKQUOTE) i = skipLiteral(input, i, limit);
    else i++;
  }
  return i;
}

/** Offset after the `'` or backquote literal at `offset` (doubled quotes escape). */
function skipLiteral(input, offset, limit) {
  const quote = input.peek(offset);
  let i = offset + 1;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === NEWLINE) return i;
    i++;
    if (c === quote) {
      if (input.peek(i) !== quote) return i;
      i++;
    }
  }
  return i;
}

/** Offset after the word (with `-`, `/`, `~`, `@`) at `offset`; pushes it when at depth 0. */
function readItemWord(input, offset, items, depth) {
  let word = '';
  let i = offset;
  for (
    let d = input.peek(i);
    isWord(d) || d === MINUS || d === SLASH || d === TILDE || d === AT_SIGN;
    d = input.peek(++i)
  ) {
    if (word.length < 32) word += String.fromCharCode(fold(d));
  }
  if (depth === 0) items.push(word);
  return i;
}

/** Depth-0 items of the statement from `offset` to its period (or `stop`). */
function statementItems(input, offset, stop = offset + STATEMENT_LIMIT) {
  const items = [];
  const limit = Math.min(offset + STATEMENT_LIMIT, stop);
  let depth = 0;
  let i = offset;
  while (i < limit) {
    const c = input.peek(i);
    if (c === -1 || c === PERIOD) break;
    const next = skipOpaque(input, i, limit);
    if (next !== i) i = next;
    else if (isWord(c) || c === AT_SIGN || c === SLASH) i = readItemWord(input, i, items, depth);
    else {
      depth = punctuationItem(c, items, depth);
      i++;
    }
  }
  // A statement longer than the look-ahead bound cannot be classified (isSelectLoop says no).
  items.truncated = i >= limit && limit === offset + STATEMENT_LIMIT;
  return items;
}

/** Offset after the literal, template or comment at `offset`, or `offset` when none starts there. */
function skipOpaque(input, offset, limit) {
  const c = input.peek(offset);
  if (c === QUOTE || c === BACKQUOTE) return skipLiteral(input, offset, limit);
  if (c === PIPE) return skipTemplate(input, offset, limit);
  return commentAt(input, offset) ? lineEnd(input, offset, limit) : offset;
}

/** Pushes `()` for a bracket group and `,` / `*` at depth 0; the bracket depth after `c`. */
function punctuationItem(c, items, depth) {
  if (c === LPAREN) {
    if (depth === 0) items.push('()');
    return depth + 1;
  }
  if (c === RPAREN) return Math.max(depth - 1, 0);
  if (depth === 0 && (c === COMMA || c === STAR)) items.push(c === COMMA ? ',' : '*');
  return depth;
}

const AGGREGATES = new Set(
  'avg count max min sum string_agg median stddev var corr corr_spearman grouping'.split(' ')
);
const LIST_END = new Set(
  'where group having order into appending up offset union intersect except for bypassing connection client using privileged with'.split(
    ' '
  )
);
const OLD_LIST_END = new Set(['from', 'into', 'appending']);

/**
 * Whether the SELECT list `items[from, to)` holds an aggregate function (not a window function,
 * which OVER follows). Without GROUP BY that makes one result row, also in `SUM( a ) + 1`.
 */
function hasAggregate(items, from, to) {
  for (let i = from; i < to; i++) {
    if (AGGREGATES.has(items[i]) && items[i + 1] === '()' && items[i + 2] !== 'over') return true;
  }
  return false;
}

/** Whether the target is an internal table without PACKAGE SIZE, and whether GROUP BY is given. */
function selectClauses(items) {
  let tableTarget = false;
  let packageSize = false;
  let groupBy = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === 'into' || item === 'appending') tableTarget ||= intoTable(items, i + 1);
    else if (item === 'package' && items[i + 1] === 'size') packageSize = true;
    else if (item === 'group' && items[i + 1] === 'by') groupBy = true;
  }
  return { tableTarget: tableTarget && !packageSize, groupBy };
}

/** Whether the INTO / APPENDING target from `i` is [CORRESPONDING FIELDS OF] TABLE. */
function intoTable(items, i) {
  const j =
    items[i] === 'corresponding' && items[i + 1] === 'fields' && items[i + 2] === 'of' ? i + 3 : i;
  return items[j] === 'table';
}

/**
 * Whether the SELECT whose items follow the `select` word opens a loop (needs ENDSELECT). It does
 * not when SINGLE is given, when the target is an internal table (INTO / APPENDING [CORRESPONDING
 * FIELDS OF] TABLE) without PACKAGE SIZE, or when the list holds an aggregate function and there
 * is no GROUP BY (one result row). Clauses inside brackets (subqueries) do not count, nor
 * does a statement without FROM (no SELECT statement at all).
 */
function isSelectLoop(items) {
  if (items.truncated || !items.includes('from') || items[0] === 'single') return false;
  const { tableTarget, groupBy } = selectClauses(items);
  if (tableTarget) return false;
  if (groupBy) return true;
  const list = selectList(items, items[0] === 'distinct' ? 1 : 0);
  return !list || !hasAggregate(items, list[0], list[1]);
}

/** The select list's item range, old form before FROM / INTO, new form after FIELDS, or null. */
function selectList(items, start) {
  if (items[start] !== 'from') {
    let end = start;
    while (end < items.length && !OLD_LIST_END.has(items[end])) end++;
    return [start, end];
  }
  const from = items.indexOf('fields', start) + 1;
  if (from === 0) return null;
  let end = from;
  while (end < items.length && !LIST_END.has(items[end])) end++;
  return [from, end];
}

/** Whether a WITH statement's main query (after the common table expressions) opens a loop. */
function isWithLoop(items) {
  let main = -1;
  for (let i = 0; i < items.length; i++) if (items[i] === 'select') main = i;
  return main >= 0 && !items.truncated && isSelectLoop(items.slice(main + 1));
}

// ---------------------------------------------------------------------------------------------

/** Look aheads deciding whether a block word at `end` opens its block: its term, or -1. */
const CONDITIONS = {
  of: (input, stack, term, end) => (nextWord(input, end).word === 'of' ? term : -1),
  class(input, stack, term, end) {
    const kind = nextWord(input, nextWord(input, end).end);
    if (kind.word === 'implementation') return term;
    if (kind.word !== 'definition') return -1;
    const extra = nextWord(input, kind.end).word;
    return extra === 'deferred' || extra === 'load' || extra === 'local' ? -1 : term;
  },
  interface(input, stack, term, end) {
    const name = nextWord(input, end);
    if (!name.word) return -1;
    const extra = nextWord(input, name.end).word;
    return extra === 'deferred' || extra === 'load' ? -1 : term;
  },
  at(input, stack, term, end) {
    const next = nextWord(input, end).word;
    if (
      next === 'selection-screen' ||
      next === 'line-selection' ||
      next === 'user-command' ||
      /^pf\d\d?$/.test(next)
    ) {
      return terms.EventKeyword;
    }
    return stack.context?.kind === 'loop' ? term : -1;
  },
  catch: (input, stack, term, end) =>
    nextWord(input, end).word === 'system-exceptions' ? terms.CATCH_SYSTEM_EXCEPTIONS : term,
  on: (input, stack, term, end) => (nextWord(input, end).word === 'change' ? term : -1),
  exec: (input, stack, term, end) => (nextWord(input, end).word === 'sql' ? term : -1),
  select: (input, stack, term, end) => (isSelectLoop(statementItems(input, end)) ? term : -1),
  with: (input, stack, term, end) =>
    input.peek(skipBlank(input, end, end + HEADER_LIMIT)) === PLUS &&
    isWithLoop(statementItems(input, end))
      ? term
      : -1
};

/** The block term the word at the input position stands for, or -1 for a plain word. */
function blockTerm(input, stack, entry, end) {
  if (entry.cond) return CONDITIONS[entry.cond](input, stack, entry.term, end);
  // `method = 'GET'.` assigns to a variable named like a block word.
  return equalsFollows(input, end) ? -1 : entry.term;
}

/** Block terms the word can stand for, to test with canShift before any look ahead. */
function candidates(entry) {
  if (entry.cond === 'at') return [terms.AT, terms.EventKeyword];
  if (entry.cond === 'catch') return [terms.CATCH, terms.CATCH_SYSTEM_EXCEPTIONS];
  return [entry.term];
}

/**
 * Token for a block or event word: its term where it fits, a zero-length structBreak /
 * implicitPeriod that ends a half-typed structure or statement before it, or -1 (plain word).
 */
function blockToken(input, stack, entry, end) {
  // Block keywords count where the parser can use them. Mid-statement they are plain words
  // (`LOOP AT`, `CALL METHOD`, `IGNORING CASE`, `WITH KEY`); BEGIN / END only before OF.
  if (candidates(entry).some((t) => stack.canShift(t))) {
    const term = blockTerm(input, stack, entry, end);
    if (term < 0 || stack.canShift(term)) return term;
  }
  return entry.cond === 'of' ? -1 : breakBefore(input, stack, entry, end);
}

/**
 * For a block word that cannot continue the parse: a structBreak / implicitPeriod ending the
 * half-typed structure or statement before it, its term at a statement start, or -1.
 */
function breakBefore(input, stack, entry, end) {
  const { c, crossedLine } = precedingChar(input);
  const statementStart = c === PERIOD || c === -1;
  // A block word first on its line (statement start, or after a line without its period) that
  // cannot continue the open statement or structure ends them, unless brackets are open (COND /
  // SWITCH / FOR span lines), the line ends a chain item (`if TYPE i,`) or it is a macro body.
  if (!statementStart && (!crossedLine || entry.cond)) return -1;
  if (continuesStatement(input, stack, c, end)) return -1;
  const term = blockTerm(input, stack, entry, end);
  if (term < 0 || (!statementStart && sqlCaseWord(input, term))) return -1;
  if (stack.canShift(terms.structBreak)) return terms.structBreak;
  if (stack.canShift(terms.implicitPeriod)) return terms.implicitPeriod;
  // Otherwise the parser's error recovery closes what is open (ENDIF at a statement start).
  return statementStart ? term : -1;
}

/** Whether CASE / WHEN / ELSE starting a line inside an SQL statement belong to a CASE expression. */
function sqlCaseWord(input, term) {
  return SQL_CASE_TERMS.has(term) && inSqlCase(input);
}

/** Whether a chain item goes on (`if TYPE i,` after `,`), or a macro body or native SQL is open. */
function continuesStatement(input, stack, c, end) {
  if (c === COMMA) {
    const next = nextWord(input, end).word;
    if (next === 'type' || next === 'like' || !next) return true;
  }
  return opaque(stack);
}

const SQL_CASE_TERMS = new Set([terms.CASE, terms.WHEN, terms.ELSE]);
const SQL_STATEMENTS = new Set(['select', 'with', 'open', 'update', 'modify', 'insert', 'delete']);
// Words before CASE that make it an addition (IGNORING CASE), not a CASE expression.
const CASE_ADDITION = new Set(['ignoring', 'respecting', 'upper', 'lower']);

/**
 * Offset (negative) where the open statement before the input position starts: after the last
 * period outside literals and comments, at most STATEMENT_LIMIT back.
 */
function openStatementStart(input) {
  let end = 0;
  while (end > -STATEMENT_LIMIT) {
    let start = end - 1;
    while (input.peek(start) !== NEWLINE && input.peek(start) !== -1 && start > -STATEMENT_LIMIT) {
      start--;
    }
    const period = input.peek(start + 1) === STAR ? -1 : lastPeriod(input, start + 1, end);
    if (period < 0 && input.peek(start) === NEWLINE) end = start;
    else return period < 0 ? start + 1 : period + 1;
  }
  return end;
}

/** Offset of the last period in the code (not literals or a comment) from `from` to `to`, or -1. */
function lastPeriod(input, from, to) {
  let found = -1;
  let i = from;
  while (i < to) {
    const next = skipOpaque(input, i, to);
    if (next !== i) i = next;
    else if (input.peek(i++) === PERIOD) found = i - 1;
  }
  return found;
}

/** Whether the open statement is an SQL statement or holds a CASE expression without its END. */
function inSqlCase(input) {
  const items = statementItems(input, openStatementStart(input), 0);
  if (SQL_STATEMENTS.has(items[0])) return true;
  let open = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i] === 'case' && !CASE_ADDITION.has(items[i - 1])) open++;
    else if (items[i] === 'end' && open > 0) open--;
  }
  return open > 0;
}

/** Whether the word at the input position is the name in DATA( name ) / FINAL( name ). */
function declaredName(input) {
  let i = -1;
  while (input.peek(i) === SPACE) i--;
  return input.peek(i) === LPAREN && entryEndingAt(input, i - 1)?.declaration === true;
}

/**
 * The entry and end of the longest hyphenated keyword (MOVE-CORRESPONDING, END-OF-DEFINITION)
 * that starts with the word in `buf` (hash `h`, ending at `end`), before `-` selects a component.
 */
function hyphenated(input, h, end) {
  let entry = lookup(h, bufLen);
  let found = end;
  let i = end;
  let length = bufLen;
  while (input.peek(i) === MINUS && isWord(input.peek(i + 1)) && hyphenPrefixes.has(h)) {
    h = step(h, MINUS);
    if (length < 64) buf[length++] = MINUS;
    for (let c = input.peek(++i); isWord(c); c = input.peek(++i)) {
      c = fold(c);
      h = step(h, c);
      if (length < 64) buf[length++] = c;
    }
    const longer = lookup(h, length);
    if (longer) {
      entry = longer;
      found = i;
    }
  }
  return { entry, end: found };
}

// Terms of the kinds that do not depend on the context.
const KIND_TERMS = [];
KIND_TERMS[TYPE] = terms.TypeName;
KIND_TERMS[CONSTANT] = terms.BuiltinConstant;
KIND_TERMS[SELF_KIND] = terms.Self;
KIND_TERMS[SYSVAR] = terms.SystemVariable;

/** The token of a known word (table entry) at the input position that ends at `end`. */
function wordTerm(input, stack, entry, end) {
  const fixed = contextFreeTerm(input, entry, end);
  if (fixed >= 0) return fixed;
  const kind = entry.kind;
  if (kind === WEAK_TYPE) return typePosition(input, end) ? terms.TypeName : terms.Identifier;
  if (kind === OPERATOR_WORD) return operatorWordTerm(input, end);
  if (entry.section && sectionStart(input, stack, end)) return terms.SectionKeyword;
  if (kind === BLOCK) return blockWordTerm(input, stack, entry, end);
  if (kind !== KEYWORD) return terms.Identifier;
  return equalsFollows(input, end) || nameAfterOpener(input) ? terms.Identifier : terms.Keyword;
}

/** EQ, LT, MOD, ...: operators after an operand, names otherwise. */
function operatorWordTerm(input, end) {
  return operandEndsBefore(input) && !equalsFollows(input, end) && !nameAfterOpener(input)
    ? terms.OperatorWord
    : terms.Identifier;
}

/** A block word's token: its block term, a zero-length break, a keyword or a name. */
function blockWordTerm(input, stack, entry, end) {
  const block = blockToken(input, stack, entry, end);
  if (block >= 0) return block;
  return equalsFollows(input, end) ? terms.Identifier : terms.Keyword;
}

/** The term of a word before `(`, before a selector or of a fixed kind, else -1. */
function contextFreeTerm(input, entry, end) {
  const kind = entry.kind;
  if (input.peek(end) === LPAREN) {
    if (entry.declaration) return terms.DeclarationKeyword;
    if (entry.func) return terms.BuiltinFunction;
    if (kind === WEAK_TYPE) return terms.TypeName;
  }
  if (selectorAt(input, end)) {
    return kind === SELF_KIND || kind === SYSVAR ? KIND_TERMS[kind] : terms.Identifier;
  }
  return KIND_TERMS[kind] ?? -1;
}

/** Whether PUBLIC / PROTECTED / PRIVATE at the input position opens a class section. */
function sectionStart(input, stack, end) {
  return stack.canShift(terms.SectionKeyword) && nextWord(input, end).word === 'section';
}

/** A word: name, keyword, block keyword or one of the other word kinds. */
function readWord(input, stack) {
  const h = readName(input, 0);
  if (afterSelector(input)) return input.acceptToken(terms.Identifier, nameEnd);
  if (declaredName(input)) return input.acceptToken(terms.VariableDefinition, nameEnd);
  const { entry, end } =
    input.peek(nameEnd) === MINUS && hyphenPrefixes.has(h)
      ? hyphenated(input, h, nameEnd)
      : { entry: lookup(h, bufLen), end: nameEnd };
  if (!entry) return input.acceptToken(terms.Identifier, end);
  const term = wordTerm(input, stack, entry, end);
  // structBreak and implicitPeriod end what is open before the word: zero length.
  const zero = term === terms.structBreak || term === terms.implicitPeriod;
  input.acceptToken(term, zero ? 0 : end);
}

/** `-`, `->`, `->*`, `=>` and `~` directly after an operand select a component. */
function readSelector(input, ch) {
  const afterOperand = closesOperand(input.peek(-1));
  if (ch === MINUS) readMinus(input, afterOperand);
  else if (ch === EQUALS) {
    if (input.peek(1) === GT && afterOperand && selectorAt(input, 0)) {
      input.acceptToken(terms.StaticSelector, 2);
    }
  } else if (afterOperand && selectorAt(input, 0)) {
    input.acceptToken(terms.InterfaceSelector, 1);
  }
}

/** `->`, `->*`, and `-` directly between an operand and a name. */
function readMinus(input, afterOperand) {
  if (input.peek(1) === GT) {
    const deref = input.peek(2) === STAR;
    input.acceptToken(deref ? terms.Dereference : terms.InstanceSelector, deref ? 3 : 2);
  } else if (afterOperand && (isWord(input.peek(1)) || input.peek(1) === SLASH)) {
    input.acceptToken(terms.StructureSelector, 1);
  }
}

/** @lv, @( ... ), @DATA( ... ). */
function readHost(input) {
  const next = input.peek(1);
  if (next === LPAREN) return input.acceptToken(terms.HostMarker, 1);
  if (!isStart(next) && !(next === SLASH && namespaceLength(input, 1))) return;
  const h = readName(input, 1);
  const entry = input.peek(nameEnd) === LPAREN ? lookup(h, bufLen) : undefined;
  if (entry?.declaration) input.acceptToken(terms.HostMarker, 1);
  else input.acceptToken(terms.HostVariable, nameEnd);
}

/** `"` comments, and `*` comments in column 1 (also at the start of an embedded range). */
function readComment(input) {
  while (input.next !== NEWLINE && input.next !== -1) input.advance();
  input.acceptToken(terms.LineComment);
}

/** !name: an escaped name, never a keyword. */
function readEscapedName(input) {
  if (!isStart(input.peek(1))) return;
  readName(input, 1);
  input.acceptToken(terms.Identifier, nameEnd);
}

/** \_assoc: a CDS association in a path expression (zi_a\_b, BY \_child). */
function readAssociation(input) {
  if (isStart(input.peek(1))) input.acceptToken(terms.AssociationSelector, 1);
}

export const abapTokens = new ExternalTokenizer(
  (input, stack) => {
    const ch = input.next;
    if (commentAt(input, 0)) readComment(input);
    else if (ch === MINUS || ch === EQUALS || ch === TILDE) readSelector(input, ch);
    else if (ch === BACKSLASH) readAssociation(input);
    else if (ch === AT_SIGN) readHost(input);
    else if (ch === BANG) readEscapedName(input);
    else if (isStart(ch) || (ch === SLASH && namespaceLength(input, 0))) readWord(input, stack);
  },
  { contextual: true }
);

// Innermost LOOP or SELECT / WITH loop, for AT control levels (allowed directly in LOOP only).
export const loopContext = new ContextTracker({
  start: null,
  shift(context, term) {
    if (term === terms.LOOP) return { kind: 'loop', parent: context };
    if (term === terms.SELECT || term === terms.WITH) return { kind: 'sql', parent: context };
    return context;
  },
  reduce(context, term) {
    return context &&
      (term === terms.LoopBlock || term === terms.SelectBlock || term === terms.WithBlock)
      ? context.parent
      : context;
  },
  hash: (context) => (context ? (context.kind === 'loop' ? 1 : 2) : 0)
});
