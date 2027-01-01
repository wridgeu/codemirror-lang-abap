/* Keyword lists are derived from Monaco Editor's ABAP grammar (MIT, Microsoft Corporation; see
 * NOTICE), regrouped and extended up to ABAP 7.58, and checked against abaplint's statements,
 * expressions and built-ins (scripts/check-words.test.ts). */

/** The words of a whitespace-separated list, frozen. */
const words = (list: string): readonly string[] => Object.freeze(list.trim().split(/\s+/u));

/**
 * Lower-case ABAP keywords (statement and addition words), frozen. Hyphenated ones are matched
 * before `-` splits a name into a component selector. Logical operator words (`and`, `or`, `not`,
 * `is`, `between`, `equiv`, `in`) are included here.
 */
export const KEYWORDS = words(`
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
ddmmyy deallocate decimals declarations deep default deferred defining
definition delete deleting demand department dependent descending describe destination detail dialog directory
disconnect display display-mode distinct divide divide-corresponding division dummy duplicate
duplicates duration during dynamic dynpro early edit editor-call empty enabled enabling encoding endian
ending end-lines end-of-editing end-of-file engineering enhancement-point enhancements entries entry
enum environment equiv errormessage errors escaping event events exact except exception exceptions
exception-table exclude excluding execute exists exit exit-command expand expanding expiration
explicit exponent export exporting extend extended extension extract fail fetch field field-groups
fields field-symbol field-symbols file filter filters filter-table final first first-line
fixed-point fkeq fkge flush font for format forward found fractional frame frames free friends from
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
methods minimum minor-id mmddyy mode modif modifier modify move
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
locks many mapped matched measures merge mssqlnt multiple nodetype nulls one operations oracle orphans
over parent parents partition pcre period pfcg_mapping preceding privileged projection redirected
reported response responses root row save schema session sets shortdump siblings spantree start
subtotal sybase total trace-entry unbounded uuid verbatim find replace sum length upper lower match
count left right lines escape authorization permissions features determine determination validate
validation precheck numbering substring sign
`);

/**
 * Lower-case keywords of rare statements that are everyday names (`flag`, `val`, `depth`), frozen:
 * completion offers them, while the tokenizer reads them as names.
 */
export const CONTEXT_KEYWORDS = words(`
augmenting auto bitfield bool break cache changes cid clone constant containing cycle declare
depth did expose fill flag force forwarding informix objmgr orphan
product queueonly relating required retain scalar simulation val workspace
`);

/**
 * Lower-case built-in types, frozen: types only after TYPE / TABLE OF / REF TO, after AS in an ABAP
 * SQL function, right after a constructor operator (`CONV string( ... )`) or directly before a
 * literal, otherwise names.
 */
export const TYPES = words(`
string xstring decfloat decfloat16 decfloat34 int8 utclong abap_bool any clike csequence numeric
simple xsequence
`);

/** Lower-case single-letter and dictionary types, frozen: types where those of `TYPES` are. */
export const TYPE_POSITION_TYPES = words(`
b c d f i n p s t x accp char clnt cuky curr datn dats d16d d16n d16r d34d d34n d34r dec df16_dec
df16_raw df16_scl df34_dec df34_raw df34_scl fltp geom_ewkb int1 int2 int4 lang lchr lraw numc prec
quan raw rawstring sstring timn tims unit utcl varc
`);

/** Lower-case built-in functions (ABAP and ABAP SQL), frozen: functions only when `(` follows directly. */
export const FUNCTIONS = words(`
abs acos asin atan binomial bit-set boolc boolx ceil char_off charlen cmax cmin concat_lines_of condense
contains contains_any_not_of contains_any_of cos cosh count count_any_not_of count_any_of dbmaxlen
distance erf erf_inv erfc erfc_inv escape exp factorial find find_any_not_of find_any_of find_end
floor frac from_mixed gamma gamma_lower insert ipow line_exists line_index lines log log10 log_gamma
match matches nmax nmin numofchar repeat replace rescale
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
abap_system_timezone abap_user_timezone add_days add_months curr_to_decfloat_amount dayname
days_between extract_day extract_hour extract_minute extract_month extract_second extract_year
greatest hierarchy_composite_id initcap is_masked is_valid lang_to_char least ln localtoutc
monthname power utctolocal weekday
`);

/** Lower-case built-in ABAP constants (`abap_true`, `space`, ...), frozen. */
export const CONSTANTS = words('abap_true abap_false abap_undefined abap_on abap_off space');

/** Lower-case object self-reference keywords (`me`, `super`), frozen. */
export const SELF = words('me super');

/** Lower-case built-in ABAP system structures and variables (`sy`, `syst`, `screen`, `table_line`), frozen. */
export const SYSTEM_VARIABLES = words('sy syst screen table_line');

/**
 * Lower-case comparison and arithmetic operator words, frozen. Binary operators apply only after
 * an operand (`IF a LT b`, not `LOOP AT lt`); `bit-not` is a prefix operator (`y = BIT-NOT x`).
 * Logical operator words (`and`, `or`, `not`, `is`, `between`, `equiv`, `in`) live in `KEYWORDS`.
 */
export const OPERATOR_WORDS = words(`
div mod bit-and bit-not bit-or bit-xor bt byte-ca byte-cn byte-co byte-cs byte-na byte-ns ca cn co
cp cs eq ge gt le lt na nb ne np ns m o z
`);

/**
 * Lower-case standalone report event keywords, frozen. Multi-word events (`AT SELECTION-SCREEN`,
 * `GET ...`, `PROCESS BEFORE OUTPUT`, ...) are recognized from their leading keyword.
 */
export const EVENTS = words(
  'initialization start-of-selection end-of-selection top-of-page end-of-page load-of-program',
);
