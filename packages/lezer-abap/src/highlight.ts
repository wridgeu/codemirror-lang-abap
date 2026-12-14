import { styleTags, tags as t } from '@lezer/highlight';

export const abapHighlighting = styleTags({
  'IF ELSEIF ELSE ENDIF CASE WHEN ENDCASE LOOP ENDLOOP AT ENDAT DO ENDDO WHILE ENDWHILE':
    t.controlKeyword,
  'TRY CATCH CLEANUP ENDTRY SELECT ENDSELECT WITH ENDWITH CATCH_SYSTEM_EXCEPTIONS ENDCATCH':
    t.controlKeyword,
  'PROVIDE ENDPROVIDE ON ENDON CHAIN ENDCHAIN EXEC ENDEXEC': t.controlKeyword,
  'CLASS ENDCLASS INTERFACE ENDINTERFACE METHOD ENDMETHOD FORM ENDFORM FUNCTION ENDFUNCTION':
    t.definitionKeyword,
  'MODULE ENDMODULE DEFINE END_OF_DEFINITION BEGIN END EventKeyword DeclarationKeyword':
    t.definitionKeyword,
  SectionKeyword: t.modifier,
  'TEST_SEAM END_TEST_SEAM TEST_INJECTION END_TEST_INJECTION': t.definitionKeyword,
  'ENHANCEMENT ENDENHANCEMENT ENHANCEMENT_SECTION END_ENHANCEMENT_SECTION': t.definitionKeyword,
  Keyword: t.keyword,
  OperatorWord: t.operatorKeyword,
  TypeName: t.typeName,
  Identifier: t.variableName,
  VariableDefinition: t.definition(t.variableName),
  'InlineDeclaration/FieldSymbol': t.definition(t.special(t.variableName)),
  BuiltinFunction: t.standard(t.function(t.variableName)),
  BuiltinConstant: t.bool,
  Self: t.self,
  SystemVariable: t.standard(t.variableName),
  'FieldSymbol HostVariable HostMarker MacroParameter': t.special(t.variableName),
  Number: t.number,
  'String StringTemplate': t.string,
  TemplateEscape: t.escape,
  'InterpolationStart InterpolationEnd': t.special(t.brace),
  LineComment: t.lineComment,
  SqlComment: t.comment,
  Pragma: t.meta,
  Operator: t.operator,
  'StructureSelector OffsetSelector InterfaceSelector': t.derefOperator,
  'InstanceSelector StaticSelector Dereference AssociationSelector': t.derefOperator,
  '( )': t.paren,
  '[ ]': t.squareBracket,
  '.': t.punctuation,
  ', :': t.separator,
  Invalid: t.invalid,
});
