import type { AbapSchema } from 'codemirror-lang-abap';

export const DEMO_SCHEMA: AbapSchema = {
  tables: {
    MARA: [
      { label: 'MATNR', detail: 'Material Number' },
      { label: 'MTART', detail: 'Material Type' },
      { label: 'MEINS', detail: 'Base Unit of Measure' },
      { label: 'ERSDA', detail: 'Created On' },
    ],
    MAKT: [
      { label: 'MATNR', detail: 'Material Number' },
      { label: 'SPRAS', detail: 'Language Key' },
      { label: 'MAKTX', detail: 'Material Description' },
    ],
    SFLIGHT: [
      { label: 'CARRID', detail: 'Airline Code' },
      { label: 'CONNID', detail: 'Flight Connection Number' },
      { label: 'FLDATE', detail: 'Flight Date' },
      { label: 'PRICE', detail: 'Airfare' },
      { label: 'CURRENCY', detail: 'Local Currency' },
    ],
    VBAK: [
      { label: 'VBELN', detail: 'Sales Document' },
      { label: 'ERDAT', detail: 'Created On' },
      { label: 'KUNNR', detail: 'Sold-To Party' },
      { label: 'NETWR', detail: 'Net Value' },
    ],
  },
  types: [
    { label: 'MATNR', detail: 'Material Number (CHAR 40)' },
    { label: 'WERKS_D', detail: 'Plant (CHAR 4)' },
    { label: 'BUKRS', detail: 'Company Code (CHAR 4)' },
    { label: 'SPRAS', detail: 'Language Key (LANG 1)' },
  ],
};

export interface DemoSample {
  id: string;
  label: string;
  filename: string;
  code: string;
}

export const SAMPLES: readonly DemoSample[] = [
  {
    id: 'modern',
    label: 'Modern 7.40+ (VALUE / FOR / LET / Tables)',
    filename: 'z_modern_abap.prog.abap',
    code: `REPORT z_modern_abap.

TYPES: BEGIN OF ty_detail,
         code   TYPE i,
         label  TYPE string,
       END OF ty_detail,
       BEGIN OF ty_item,
         id     TYPE i,
         detail TYPE ty_detail,
       END OF ty_item,
       tt_items TYPE STANDARD TABLE OF ty_item WITH EMPTY KEY.

CLASS lcl_store DEFINITION.
  PUBLIC SECTION.
    METHODS get_items RETURNING VALUE(rt_items) TYPE tt_items.
    METHODS format    IMPORTING iv_code TYPE i
                      RETURNING VALUE(rv_text) TYPE string.
ENDCLASS.

CLASS lcl_store IMPLEMENTATION.
  METHOD get_items.
    rt_items = VALUE #(
      ( id = 1 detail = VALUE #( code = 10 label = |Alpha| ) )
      ( id = 2 detail = VALUE #( code = 20 label = |Beta| ) )
    ).
  ENDMETHOD.

  METHOD format.
    rv_text = |Code: { iv_code }|.
  ENDMETHOD.
ENDCLASS.

START-OF-SELECTION.
  DATA(lo_store) = NEW lcl_store( ).
  DATA(lt_items) = lo_store->get_items( ).

  " Table-expression chains: try completing after lt_items[ 1 ]- or lo_store->get_items( )[ 1 ]-
  DATA(lv_first) = lt_items[ 1 ]-detail-label.
  DATA(lv_chain) = lo_store->get_items( )[ 1 ]-id.

  " FOR / LET / FOR GROUPS / REF # typing
  DATA(lt_labels) = VALUE string_table(
    FOR wa IN lt_items
    LET sub = wa-detail
        lr  = REF #( lt_items[ 1 ] )
    IN ( |{ sub-label } / { lr->id }| )
  ).

  DATA(lt_grouped) = VALUE string_table(
    FOR GROUPS grp OF row IN lt_items GROUP BY row-id
    ( REDUCE string(
        INIT out = \`\`
        FOR m IN GROUP grp
        NEXT out = |{ out }{ m-detail-label }| ) )
  ).

  ASSIGN lt_items[ 1 ] TO FIELD-SYMBOL(<ls_item>).
  WRITE: / lv_first, lv_chain, <ls_item>-detail-code.
`,
  },
  {
    id: 'ddic',
    label: 'DDIC Schema & Open SQL (MARA / MAKT / SFLIGHT)',
    filename: 'z_ddic_open_sql.prog.abap',
    code: `REPORT z_ddic_open_sql.

START-OF-SELECTION.
  " Static DDIC schema completion: try FROM, JOIN, m~, k~, TYPE mara-, and ls-
  SELECT m~matnr, m~mtart, k~maktx
    FROM mara AS m
    INNER JOIN makt AS k
      ON k~matnr = m~matnr
    WHERE m~mtart = 'FERT'
      AND k~spras = sy-langu
    INTO TABLE @DATA(lt_joined).

  " Single-table SELECT * infers MARA row type automatically
  SELECT * FROM mara
    WHERE mtart = 'HALB'
    INTO TABLE @DATA(lt_mara).

  DATA lv_matnr TYPE mara-matnr.
  DATA ls_mara  TYPE mara.
  DATA lr_mara  TYPE REF TO mara.

  IF lt_mara IS NOT INITIAL.
    lv_matnr = lt_mara[ 1 ]-matnr.
    ls_mara  = lt_mara[ 1 ].
    WRITE: / lv_matnr, ls_mara-meins, lr_mara->mtart.
  ENDIF.
`,
  },
  {
    id: 'oo',
    label: 'OO / Interfaces / Aliases / Visibility',
    filename: 'z_oo_showcase.prog.abap',
    code: `REPORT z_oo_showcase.

INTERFACE lif_logger.
  CONSTANTS gc_prefix TYPE string VALUE '[LOG]'.
  METHODS log IMPORTING iv_msg TYPE string.
ENDINTERFACE.

CLASS lcl_base DEFINITION.
  PUBLIC SECTION.
    INTERFACES lif_logger.
    ALIASES log FOR lif_logger~log.
  PROTECTED SECTION.
    DATA mv_count TYPE i.
ENDCLASS.

CLASS lcl_base IMPLEMENTATION.
  METHOD lif_logger~log.
    mv_count += 1.
    WRITE: / lif_logger=>gc_prefix, iv_msg.
  ENDMETHOD.
ENDCLASS.

CLASS lcl_app DEFINITION INHERITING FROM lcl_base FINAL.
  PUBLIC SECTION.
    CLASS-METHODS create RETURNING VALUE(ro_app) TYPE REF TO lcl_app.
    METHODS run.
ENDCLASS.

CLASS lcl_app IMPLEMENTATION.
  METHOD create.
    ro_app = NEW lcl_app( ).
  ENDMETHOD.

  METHOD run.
    me->log( iv_msg = |Started #{ mv_count }| ).
    DATA lo_obj TYPE REF TO object.
    lo_obj = me.
    CASE TYPE OF lo_obj.
      WHEN TYPE lcl_app INTO DATA(lo_self).
        lo_self->log( iv_msg = |Downcast ok| ).
    ENDCASE.
  ENDMETHOD.
ENDCLASS.

START-OF-SELECTION.
  lcl_app=>create( )->run( ).
`,
  },
  {
    id: 'sql',
    label: 'Native EXEC SQL & AMDP SQLScript',
    filename: 'zcl_amdp_demo.clas.abap',
    code: `CLASS zcl_amdp_demo DEFINITION PUBLIC FINAL CREATE PUBLIC.
  PUBLIC SECTION.
    INTERFACES if_amdp_marker_hdb.
    TYPES: BEGIN OF ty_flight,
             carrid TYPE c LENGTH 3,
             price  TYPE p LENGTH 8 DECIMALS 2,
           END OF ty_flight,
           tt_flights TYPE STANDARD TABLE OF ty_flight WITH EMPTY KEY.
    CLASS-METHODS get_flights
      IMPORTING VALUE(iv_carrid)  TYPE c
      EXPORTING VALUE(et_flights) TYPE tt_flights.
    METHODS native_demo.
ENDCLASS.

CLASS zcl_amdp_demo IMPLEMENTATION.
  METHOD get_flights BY DATABASE PROCEDURE
                     FOR HDB
                     LANGUAGE SQLSCRIPT
                     OPTIONS READ-ONLY
                     USING sflight.
    -- SQLScript body highlighted and completed by @codemirror/lang-sql
    et_flights = SELECT carrid, price
                   FROM sflight
                  WHERE carrid = :iv_carrid
                  ORDER BY price DESC;
  ENDMETHOD.

  METHOD native_demo.
    DATA lv_cnt TYPE i.
    EXEC SQL.
      /* Native SQL block comment with ABAP host variable :lv_cnt */
      SELECT COUNT(*) INTO :lv_cnt FROM sflight
*     ABAP column-1 comment stays ABAP
    ENDEXEC.
    WRITE lv_cnt.
  ENDMETHOD.
ENDCLASS.
`,
  },
  {
    id: 'classic',
    label: 'Classic ABAP (Events / Enums / Mesh / Macros)',
    filename: 'z_classic_quirks.prog.abap',
    code: `REPORT z_classic_quirks.

TYPES: BEGIN OF ENUM ty_status STRUCTURE st,
         open,
         closed,
       END OF ENUM ty_status STRUCTURE st.

TYPES: BEGIN OF MESH ty_mesh,
         flights TYPE STANDARD TABLE OF sflight WITH EMPTY KEY,
       END OF MESH ty_mesh.

DEFINE _log_line.
  IF &1 IS NOT INITIAL.
    WRITE: / &1.
  ENDIF.
END-OF-DEFINITION.

INITIALIZATION.
  DATA lv_status TYPE ty_status VALUE st-open.
  DATA ls_mesh   TYPE ty_mesh.

START-OF-SELECTION.
  PERFORM: print_header, print_footer.
  _log_line 'Hello from macro'.
  WRITE ls_mesh-flights.

FORM print_header.
  WRITE: / '=== Header ===' ##NO_TEXT.
ENDFORM.

FORM print_footer.
  WRITE: / '=== Footer ===' ##NO_TEXT.
ENDFORM.
`,
  },
];
