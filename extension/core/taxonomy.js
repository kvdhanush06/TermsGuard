/**
 * Policy category taxonomy.
 *
 * Defines the 6 groups and 71 leaf categories used to break a policy into
 * structured buckets instead of an unstructured key-point list.
 *
 * This file is the single source of truth. The prompt, the normalizer, the popup,
 * the report page, and the diff engine all read from here.
 */

export const CATEGORY_GROUPS = Object.freeze([
  Object.freeze({
    id: 'data_collection',
    label: 'Data Collection',
    description: 'What the service collects about you.',
    items: Object.freeze([
      Object.freeze({ id: 'personal_data', label: 'Personal Data' }),
      Object.freeze({ id: 'device_data', label: 'Device Data' }),
      Object.freeze({ id: 'location', label: 'Location' }),
      Object.freeze({ id: 'contacts', label: 'Contacts' }),
      Object.freeze({ id: 'browsing_activity', label: 'Browsing Activity' }),
      Object.freeze({ id: 'payment_information', label: 'Payment Information' }),
      Object.freeze({ id: 'sensitive_data', label: 'Sensitive Personal Data' }),
      Object.freeze({ id: 'precise_location', label: 'Precise Location' }),
      Object.freeze({ id: 'approximate_location', label: 'Approximate Location' }),
      Object.freeze({ id: 'biometric_data', label: 'Biometric Data' }),
      Object.freeze({ id: 'health_data', label: 'Health Information' }),
      Object.freeze({ id: 'children_data', label: "Children's Data" }),
      Object.freeze({ id: 'communications_content', label: 'Communications Content' }),
      Object.freeze({ id: 'device_fingerprinting', label: 'Device Fingerprinting' }),
      Object.freeze({ id: 'social_graph', label: 'Social Graph' }),
      Object.freeze({ id: 'inferred_interests', label: 'Inferred Interests' }),
    ]),
  }),
  Object.freeze({
    id: 'data_usage',
    label: 'Data Usage',
    description: 'What the service does with the data once collected.',
    items: Object.freeze([
      Object.freeze({ id: 'advertising', label: 'Advertising' }),
      Object.freeze({ id: 'personalization', label: 'Personalization' }),
      Object.freeze({ id: 'analytics', label: 'Analytics' }),
      Object.freeze({ id: 'ai_training', label: 'AI Training' }),
      Object.freeze({ id: 'profiling', label: 'Profiling' }),
      Object.freeze({ id: 'service_improvement', label: 'Service Improvement' }),
      Object.freeze({ id: 'human_review', label: 'Human Review' }),
      Object.freeze({ id: 'automated_decisions', label: 'Automated Decisions' }),
      Object.freeze({ id: 'cross_context_advertising', label: 'Cross-Context Advertising' }),
      Object.freeze({ id: 'fraud_prevention', label: 'Fraud Prevention and Security' }),
    ]),
  }),
  Object.freeze({
    id: 'data_sharing',
    label: 'Data Sharing',
    description: 'Who else receives your data.',
    items: Object.freeze([
      Object.freeze({ id: 'vendors', label: 'Vendors' }),
      Object.freeze({ id: 'advertisers', label: 'Advertisers' }),
      Object.freeze({ id: 'affiliates', label: 'Affiliates' }),
      Object.freeze({ id: 'government', label: 'Government' }),
      Object.freeze({ id: 'business_transfers', label: 'Business Transfers' }),
      Object.freeze({ id: 'partners', label: 'Business Partners' }),
      Object.freeze({ id: 'independent_controllers', label: 'Independent Controllers' }),
      Object.freeze({ id: 'data_brokers', label: 'Data Brokers' }),
      Object.freeze({ id: 'international_transfers', label: 'International Transfers' }),
      Object.freeze({ id: 'transfer_safeguards', label: 'Transfer Safeguards' }),
    ]),
  }),
  Object.freeze({
    id: 'retention',
    label: 'Retention',
    description: 'How long data is kept and when it is deleted.',
    items: Object.freeze([
      Object.freeze({ id: 'retention_duration', label: 'Retention Duration' }),
      Object.freeze({ id: 'deletion_conditions', label: 'Deletion Conditions' }),
      Object.freeze({ id: 'event_based_retention', label: 'Event-Based Retention' }),
      Object.freeze({ id: 'account_closure_deletion', label: 'Deletion After Account Closure' }),
      Object.freeze({ id: 'backup_retention', label: 'Backup Retention' }),
      Object.freeze({ id: 'legal_holds', label: 'Legal Holds' }),
      Object.freeze({ id: 'deidentification', label: 'De-Identification' }),
      Object.freeze({ id: 'residual_copies', label: 'Residual Copies' }),
    ]),
  }),
  Object.freeze({
    id: 'user_rights',
    label: 'User Rights',
    description: 'Controls you have over your data.',
    items: Object.freeze([
      Object.freeze({ id: 'access', label: 'Access' }),
      Object.freeze({ id: 'delete', label: 'Delete' }),
      Object.freeze({ id: 'correct', label: 'Correct' }),
      Object.freeze({ id: 'export', label: 'Export' }),
      Object.freeze({ id: 'opt_out', label: 'Opt-Out' }),
      Object.freeze({ id: 'consent_withdrawal', label: 'Consent Withdrawal' }),
      Object.freeze({ id: 'objection', label: 'Right to Object' }),
      Object.freeze({ id: 'appeals_complaints', label: 'Appeals and Complaints' }),
      Object.freeze({ id: 'regional_rights', label: 'Region-Specific Rights' }),
      Object.freeze({ id: 'identity_verification', label: 'Identity Verification for Requests' }),
    ]),
  }),
  Object.freeze({
    id: 'terms_risk',
    label: 'Terms Risk',
    description: 'Contract terms that may affect access, rights, or remedies.',
    items: Object.freeze([
      Object.freeze({ id: 'account_termination', label: 'Account Termination' }),
      Object.freeze({ id: 'liability', label: 'Liability Limits' }),
      Object.freeze({ id: 'arbitration', label: 'Arbitration' }),
      Object.freeze({ id: 'dispute_resolution', label: 'Dispute Resolution' }),
      Object.freeze({ id: 'intellectual_property', label: 'Intellectual Property' }),
      Object.freeze({ id: 'content_rights', label: 'Content Rights' }),
      Object.freeze({ id: 'automatic_renewal', label: 'Automatic Renewal' }),
      Object.freeze({ id: 'unilateral_changes', label: 'Unilateral Changes' }),
      Object.freeze({ id: 'warranty_disclaimer', label: 'Warranty Disclaimer' }),
      Object.freeze({ id: 'indemnity', label: 'Indemnity' }),
      Object.freeze({ id: 'governing_law', label: 'Governing Law' }),
      Object.freeze({ id: 'venue', label: 'Dispute Venue' }),
      Object.freeze({ id: 'cancellation', label: 'Cancellation Terms' }),
      Object.freeze({ id: 'license_duration', label: 'Content License Duration' }),
      Object.freeze({ id: 'sublicensing', label: 'Sublicensing' }),
      Object.freeze({ id: 'notice_period', label: 'Notice Period' }),
      Object.freeze({ id: 'user_remedies', label: 'User Remedies' }),
    ]),
  }),
]);

export const CATEGORY_IDS = Object.freeze(
  CATEGORY_GROUPS.flatMap((group) => group.items.map((item) => item.id)),
);

export const GROUP_IDS = Object.freeze(CATEGORY_GROUPS.map((group) => group.id));

const LEAF_INDEX = new Map();
const GROUP_INDEX = new Map();
for (const group of CATEGORY_GROUPS) {
  GROUP_INDEX.set(group.id, group);
  for (const item of group.items) {
    LEAF_INDEX.set(item.id, { ...item, groupId: group.id, groupLabel: group.label });
  }
}

export const CATEGORY_BY_ID = Object.freeze(Object.fromEntries(LEAF_INDEX));
export const GROUP_BY_ID = Object.freeze(Object.fromEntries(GROUP_INDEX));

/** Categories whose absence or addition materially changes user exposure. */
export const HIGH_IMPACT_CATEGORY_IDS = Object.freeze([
  'ai_training',
  'government',
  'business_transfers',
  'location',
  'contacts',
  'payment_information',
  'profiling',
  'account_termination',
  'liability',
  'arbitration',
  'dispute_resolution',
  'automatic_renewal',
  'unilateral_changes',
  'sensitive_data',
  'precise_location',
  'biometric_data',
  'health_data',
  'children_data',
  'communications_content',
  'device_fingerprinting',
  'human_review',
  'automated_decisions',
  'cross_context_advertising',
  'data_brokers',
  'international_transfers',
]);

/** User-right categories: losing one is always a significant change. */
export const RIGHT_CATEGORY_IDS = Object.freeze([
  'access',
  'delete',
  'correct',
  'export',
  'opt_out',
  'consent_withdrawal',
  'objection',
  'appeals_complaints',
  'regional_rights',
]);

export function isCategoryId(value) {
  return LEAF_INDEX.has(value);
}

export function categoryLabel(id) {
  return LEAF_INDEX.get(id)?.label ?? id;
}

export function groupOfCategory(id) {
  const leaf = LEAF_INDEX.get(id);
  return leaf ? GROUP_INDEX.get(leaf.groupId) : null;
}

/**
 * Builds the empty category bucket used by every normalized analysis:
 * every leaf id maps to a well-formed, "not mentioned" entry.
 */
export function emptyCategories() {
  const out = {};
  for (const id of CATEGORY_IDS) {
    out[id] = { present: false, detail: '', severity: null, evidence: [] };
  }
  return out;
}
