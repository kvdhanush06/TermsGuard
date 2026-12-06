/**
 * Policy category taxonomy.
 *
 * Defines the 6 groups and 34 leaf categories used to break a policy into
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
    ]),
  }),
  Object.freeze({
    id: 'retention',
    label: 'Retention',
    description: 'How long data is kept and when it is deleted.',
    items: Object.freeze([
      Object.freeze({ id: 'retention_duration', label: 'Retention Duration' }),
      Object.freeze({ id: 'deletion_conditions', label: 'Deletion Conditions' }),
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
]);

/** User-right categories: losing one is always a significant change. */
export const RIGHT_CATEGORY_IDS = Object.freeze([
  'access',
  'delete',
  'correct',
  'export',
  'opt_out',
  'consent_withdrawal',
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
