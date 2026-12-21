// Native -> rule mapping: BLOCKED. There is no verified native schema for conditional visibility, validation rules, default values,
// plain date inputs or typed signatures. The importer already REJECTS any node that carries such a property (lib/votel/form-adapter.ts
// BEHAVIOUR_KEYS), so nothing is guessed or silently dropped. When a sanitized native schema is captured (see the evidence checklist in
// docs/votel/M2-S4-FORM-COMPATIBILITY.md) this is the single place a mapper to FieldRules will be added; the shared engine does not change.
export const NATIVE_RULE_MAPPING_STATUS = {
  conditionalVisibility: 'blocked_no_native_schema_evidence',
  nestedConditions: 'blocked_no_native_schema_evidence',
  matchAllAny: 'blocked_no_native_schema_evidence',
  minMaxValue: 'blocked_no_native_schema_evidence',
  minMaxLength: 'blocked_no_native_schema_evidence',
  pattern: 'blocked_no_native_schema_evidence',
  defaultValues: 'blocked_no_native_schema_evidence',
  plainDateNode: 'blocked_no_native_schema_evidence',
  typedSignature: 'blocked_no_native_schema_evidence',
} as const;
export type NativeRuleCapability = keyof typeof NATIVE_RULE_MAPPING_STATUS;
/** Always blocked today; exists so callers (and tests) cannot accidentally treat the overlay as native compatibility. */
export const nativeRulesAvailable = (_c: NativeRuleCapability): false => false;
