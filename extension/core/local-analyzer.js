/**
 * Local, offline analysis.
 *
 * Runs entirely inside the browser with no network access and no API key.
 * Used for (1) "Local only" privacy mode, where the user forbids any remote
 * call, and (2) automatic fallback when every configured provider fails.
 *
 * It is deliberately transparent: this is keyword/heuristic matching, and the
 * result is tagged engine: 'local' so the UI can label it as such and never
 * pass it off as a model-generated conclusion.
 */

import { clampText, tokenSet, similarity } from './util.js';
import { CATEGORY_GROUPS, HIGH_IMPACT_CATEGORY_IDS, isCategoryId } from './taxonomy.js';
import { normalizeAnalysis } from './schema.js';
import { verifyEvidenceSpan } from './evidence.js';

/** Per-category trigger phrases plus the risk weight of a match. */
const CATEGORY_DETECTORS = {
  personal_data: {
    weight: 3,
    phrases: [
      'name', 'email address', 'phone number', 'date of birth', 'social security number',
      'personal information', 'personal data', 'identity',
    ],
  },
  device_data: { weight: 2, phrases: ['device identifier', 'device id', 'ip address', 'browser', 'operating system', 'hardware', 'mac address', 'screen resolution'] },
  location: { weight: 4, phrases: ['precise location', 'geolocation', 'gps', 'latitude', 'longitude', 'location data', 'your location'] },
  contacts: { weight: 4, phrases: ['address book', 'contacts', 'contact list', 'your contacts'] },
  browsing_activity: { weight: 3, phrases: ['browsing history', 'search history', 'pages you visit', 'clickstream', 'browsing activity', 'referrer'] },
  payment_information: { weight: 4, phrases: ['payment information', 'credit card', 'card number', 'billing information', 'bank account', 'payment details', 'cvv'] },
  advertising: { weight: 3, phrases: ['advertising', 'ad partners', 'third-party advertising', 'targeted ads', 'ad network', 'marketing purposes'] },
  personalization: { weight: 2, phrases: ['personalize', 'personalized content', 'recommendations', 'customize your experience', 'tailor content'] },
  analytics: { weight: 2, phrases: ['analytics', 'usage statistics', 'measure the performance', 'site analytics', 'telemetry', 'crash reports'] },
  ai_training: {
    weight: 5,
    phrases: [
      'train our', 'machine learning', 'artificial intelligence', 'model training',
      'training data', 'improve our models', 'large language model', 'automated decision-making',
    ],
  },
  profiling: {
    weight: 4,
    phrases: [
      'profile', 'profiling', 'create a profile', 'infer', 'user segment',
      'behavioural profile', 'behavioral profile', 'characteristics about you',
    ],
  },
  service_improvement: { weight: 2, phrases: ['improve our services', 'improve the service', 'service improvement', 'improve and develop our services'] },
  vendors: { weight: 2, phrases: ['service providers', 'third-party service providers', 'vendors', 'subprocessors', 'sub-processors', 'suppliers'] },
  advertisers: { weight: 3, phrases: ['advertisers', 'advertising partners', 'adtech', 'data broker', 'data brokers'] },
  partners: { weight: 3, phrases: ['business partners', 'our partners', 'partners and service providers'] },
  affiliates: { weight: 2, phrases: ['affiliates', 'group companies', 'our affiliates', 'companies within our group', 'related entities'] },
  government: { weight: 4, phrases: ['law enforcement', 'government authorities', 'court order', 'subpoena', 'regulatory authorities', 'lawful request'] },
  business_transfers: { weight: 3, phrases: ['merger', 'acquisition', 'sale of assets', 'business transfer', 'change of control', 'bankruptcy'] },
  retention_duration: { weight: 1, phrases: ['retain', 'retention period', 'keep your data', 'store your data for', 'for as long as', 'indefinitely'] },
  deletion_conditions: { weight: 1, phrases: ['delete your data', 'deletion request', 'right to erasure', 'delete your account', 'removal of data'] },
  access: { weight: 1, phrases: ['right to access', 'access your data', 'request a copy', 'data portability', 'right to data portability'] },
  delete: { weight: 1, phrases: ['right to delete', 'delete your personal data', 'delete your data', 'request deletion', 'deletion request', 'right to erasure'] },
  correct: { weight: 1, phrases: ['right to correct', 'correct inaccurate', 'rectif', 'update your information', 'right to rectification'] },
  export: { weight: 1, phrases: ['export your data', 'export a copy', 'download your data', 'transfer a copy', 'portability', 'json or csv'] },
  opt_out: { weight: 1, phrases: ['opt out', 'opt-out', 'optout', 'unsubscribe', 'do not sell my personal information', 'limit the use of my sensitive'] },
  consent_withdrawal: { weight: 1, phrases: ['withdraw your consent', 'withdraw consent at any time', 'withdraw consent'] },
  account_termination: { weight: 3, phrases: ['suspend your account', 'terminate your account', 'close your account', 'terminate access', 'suspend access'] },
  liability: {
    weight: 4,
    phrases: [
      'limitation of liability', 'limit our liability', 'limited liability', 'liability is limited',
      'not be liable', 'exclude liability', 'disclaim warranties',
    ],
  },
  arbitration: { weight: 4, phrases: ['binding arbitration', 'arbitration agreement', 'resolve disputes through arbitration', 'class action waiver'] },
  dispute_resolution: { weight: 3, phrases: ['dispute resolution', 'resolve disputes', 'disputes are subject', 'governing law', 'venue for disputes', 'class action waiver'] },
  intellectual_property: { weight: 3, phrases: ['intellectual property rights', 'own all rights', 'ownership of the service', 'our intellectual property'] },
  content_rights: {
    weight: 3,
    phrases: [
      'license to use your content', 'license to host', 'grant us a license',
      'rights to your content', 'content you upload', 'user content',
    ],
  },
  automatic_renewal: { weight: 4, phrases: ['automatically renew', 'automatic renewal', 'renews automatically', 'recurring subscription', 'renewal date'] },
  unilateral_changes: {
    weight: 3,
    phrases: [
      'change these terms at any time', 'modify these terms at any time',
      'change the terms without notice', 'modify the agreement without notice',
    ],
  },
};

const NEGATING_PREFIX = /\b(not|no|never|will not|do not|does not|without)\b[^.]{0,40}$/;
const SENTENCE_MIN = 40;
const SENTENCE_MAX = 420;

function splitSentences(text) {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z(])/)
    .map((sentence) => sentence.trim())
    .filter((s) => s.length >= SENTENCE_MIN && s.length <= SENTENCE_MAX);
}

/**
 * Returns the complete sentence around `index`, extended at most `padding`
 * characters in each direction and always snapped to sentence boundaries.
 *
 * A fixed character window produces excerpts that begin mid-word and run
 * across sentence boundaries, which read badly and highlight the wrong span on
 * the page. Snapping keeps every evidence quote a complete, quotable thought.
 */
function sentenceAround(text, index, phraseLength) {
  const boundary = /[.!?][)"']?\s/g;

  // The sentence that CONTAINS the phrase is the one to quote. Looking at the
  // phrase rather than at a padded window is what keeps the excerpt centred on
  // the text that actually matched instead of on its neighbour.
  const phraseEnd = index + phraseLength;
  let sentenceStart = 0;
  let match;
  while ((match = boundary.exec(text)) !== null) {
    if (match.index + match[0].length > index) break;
    sentenceStart = match.index + match[0].length;
  }

  let sentenceEnd = text.length;
  boundary.lastIndex = phraseEnd;
  while ((match = boundary.exec(text)) !== null) {
    if (match.index >= phraseEnd) {
      sentenceEnd = match.index + match[0].length;
      break;
    }
  }

  return text.slice(sentenceStart, Math.max(phraseEnd, sentenceEnd)).trim();
}

function findEvidence(text, phrases) {
  const lower = text.toLowerCase();
  for (const phrase of phrases) {
    const index = lower.indexOf(phrase);
    if (index === -1) continue;
    // Skip phrases inside a negation window ("we do not sell your data").
    if (NEGATING_PREFIX.test(lower.slice(Math.max(0, index - 60), index))) continue;
    return clampText(sentenceAround(text, index, phrase.length), 300);
  }
  return null;
}

function detectCategories(text) {
  const categories = {};
  for (const [id, detector] of Object.entries(CATEGORY_DETECTORS)) {
    if (!isCategoryId(id)) continue;
    const quote = findEvidence(text, detector.phrases);
    if (!quote) continue;
    const weight = detector.weight + (HIGH_IMPACT_CATEGORY_IDS.includes(id) ? 1 : 0);
    categories[id] = {
      present: true,
      severity: weight >= 7 ? 'High' : weight >= 4 ? 'Medium' : 'Low',
      // Quote the policy's own wording rather than a fixed label, so that a
      // change in the actual retention term produces a change in `detail`
      // and is therefore detectable by the diff engine.
      detail: quote,
      evidence: [quote],
    };
  }
  return categories;
}

/** Builds Feature-B shaped clause objects from matched sentences. */
function buildClauses(text, categories) {
  const sentences = splitSentences(text);
  const categoryByEvidence = new Map();
  for (const [id, bucket] of Object.entries(categories)) {
    for (const evidence of bucket.evidence) categoryByEvidence.set(evidence, id);
  }

  const seen = new Set();
  const clauses = [];

  for (const sentence of sentences) {
    const categoryId = Object.entries(CATEGORY_DETECTORS)
      .map(([id, detector]) => (findEvidence(sentence, detector.phrases) ? id : null))
      .find(Boolean) ?? null;
    if (!categoryId) continue;

    const tokens = tokenSet(sentence);
    // Skip near-duplicates: many sentences repeat the same clause wording.
    let duplicate = false;
    for (const existing of seen) {
      if (similarity(tokens, existing) > 0.82) { duplicate = true; break; }
    }
    if (duplicate) continue;
    seen.add(tokens);

    const bucket = categories[categoryId];
    clauses.push({
      id: `clause-${clauses.length + 1}`,
      category: categoryId,
      clauseText: clampText(sentence, 400),
      plainEnglish: `The policy states terms about ${categoryId.replace(/_/g, ' ')}.`,
      whyItMatters: bucket.detail,
      userImpact: userImpactFor(categoryId),
      severity: bucket.severity,
      evidence: [clampText(sentence, 300)],
    });
    if (clauses.length >= 20) break;
  }
  return clauses;
}

const IMPACT_TEXT = {
  ai_training: 'Content or data you provide may be used to train AI models, which can be hard to reverse.',
  location: 'Your physical location can reveal where you live, work and travel.',
  contacts: 'Your address book exposes the personal data of people who did not consent.',
  browsing_activity: 'Your browsing history exposes what you do outside this service.',
  payment_information: 'Payment data is among the most sensitive information you hold.',
  government: 'Authorities can compel disclosure of your data.',
  business_transfers: 'A merger or sale can move your data to a new owner with different rules.',
  profiling: 'Inferred traits can drive decisions about you that you never see.',
  advertisers: 'Third parties receive your data and may use it for their own purposes.',
  retention_duration: 'Data kept longer is exposed to more breach and subpoena risk.',
  account_termination: 'Suspension or termination language may affect continued access to the service or your content.',
  liability: 'Liability limits may restrict remedies if a dispute or loss occurs; legal effect depends on context and law.',
  arbitration: 'Arbitration language may change how disputes are resolved and which procedures are available.',
  dispute_resolution: 'Dispute terms may set the forum, process, or governing law for disagreements.',
  intellectual_property: 'Intellectual-property terms describe ownership and permitted use of service materials.',
  content_rights: 'A content license may let the service use material you submit; review its scope and duration.',
  automatic_renewal: 'Automatic renewal can continue charges unless you cancel within the stated process or deadline.',
  unilateral_changes: 'Broad change rights can alter terms over time; review notice and effective-date language.',
  service_improvement: 'Data used to improve a service may be retained or analyzed beyond providing the feature you requested.',
  partners: 'Business partners may receive or use data under terms that differ from the service itself.',
  consent_withdrawal: 'The policy describes whether and how you can withdraw consent for optional data use.',
};

/** Short, human-readable headlines for the "what should I care about" list. */
const CATEGORY_TITLES = {
  ai_training: 'Your content may train AI models',
  location: 'Your precise location is collected',
  contacts: 'Your contacts are collected',
  browsing_activity: 'Your browsing activity is collected',
  payment_information: 'Payment information is collected',
  government: 'Data can be disclosed to authorities',
  business_transfers: 'Your data can change owner on a merger',
  profiling: 'A profile is built about you',
  advertisers: 'Your data is shared with advertisers',
  vendors: 'Your data is shared with vendors',
  affiliates: 'Your data is shared with affiliates',
  advertising: 'Your data is used for advertising',
  personalization: 'Content is personalised for you',
  analytics: 'Your usage is measured with analytics',
  personal_data: 'Personal details are collected',
  device_data: 'Device information is collected',
  retention_duration: 'How long your data is kept',
  deletion_conditions: 'When your data is deleted',
  access: 'You can request a copy of your data',
  delete: 'You can request deletion',
  correct: 'You can correct your information',
  export: 'You can export your data',
  opt_out: 'You can opt out',
  account_termination: 'The service can suspend or end an account',
  liability: 'The service limits liability or warranties',
  arbitration: 'Disputes may go to arbitration',
  dispute_resolution: 'Dispute procedures or forum are specified',
  intellectual_property: 'The terms define ownership of intellectual property',
  content_rights: 'The service receives rights over submitted content',
  automatic_renewal: 'A subscription renews automatically',
  unilateral_changes: 'The service can change terms',
  service_improvement: 'Data is used to improve the service',
  partners: 'Data is shared with business partners',
  consent_withdrawal: 'You can withdraw consent',
};

function userImpactFor(categoryId) {
  return IMPACT_TEXT[categoryId] ?? 'This affects how much of your data the service holds and uses.';
}

/** Risk score blends detected category weights with user-right coverage. */
function scoreRisk(categories) {
  let score = 8;
  let high = 0;
  let medium = 0;
  const rights = ['access', 'delete', 'correct', 'export', 'opt_out', 'consent_withdrawal'];
  let rightsFound = 0;

  for (const [id, bucket] of Object.entries(categories)) {
    if (bucket.severity === 'High') { high += 1; score += 9; }
    else if (bucket.severity === 'Medium') { medium += 1; score += 5; }
    else score += 2;
    if (rights.includes(id)) rightsFound += 1;
  }

  // A policy with strong data practices and no user rights is still a risk.
  score += (rights.length - rightsFound) * 4;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const level = score >= 65 ? 'High' : score >= 35 ? 'Medium' : 'Low';
  return { level, score, high, medium, rightsFound };
}

function buildSummary(categories, risk, docType) {
  const detectedCategories = Object.keys(categories);
  if (detectedCategories.length === 0) {
    return `This ${docType.replace(/_/g, ' ')} was scanned locally. No common data-collection, sharing or user-rights language was detected.`;
  }
  const summaryGroups = CATEGORY_GROUPS
    .map((group) => {
      const hits = group.items.filter((item) => categories[item.id]?.present).map((item) => item.label);
      return hits.length ? `${group.label}: ${hits.join(', ')}` : null;
    })
    .filter(Boolean);
  const practiceLabel = detectedCategories.length === 1 ? 'practice' : 'practices';
  return `Local analysis of this ${docType.replace(/_/g, ' ')} detected ${detectedCategories.length} data ${practiceLabel}. `
    + `${summaryGroups.join('. ')}. Overall risk is ${risk.level}.`;
}

function buildCareAbout(categories) {
  const order = { High: 0, Medium: 1, Low: 2 };
  return Object.entries(categories)
    .map(([id, bucket]) => ({
      title: CATEGORY_TITLES[id] ?? `Covers ${id.replace(/_/g, ' ')}.`,
      detail: bucket.detail,
      severity: bucket.severity,
    }))
    .sort((a, b) => order[a.severity] - order[b.severity])
    .slice(0, 6)
    .map(({ title, detail, severity }) => ({ title, detail, severity }));
}


/**
 * Runs a full offline analysis.
 *
 * @param {string} rawText extracted document text
 * @param {object} context  { url, title, host, docType, version, effectiveDate, contentHash }
 * @returns {object} normalized v2 analysis tagged engine: 'local'
 */
export function analyzeLocally(rawText, context = {}) {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  const categories = detectCategories(text);
  const risk = scoreRisk(categories);
  const clauses = buildClauses(text, categories);

  const raw = {
    summary: buildSummary(categories, { level: risk.level }, context.docType || 'legal document'),
    careAbout: buildCareAbout(categories),
    risk: {
      level: risk.level,
      score: risk.score,
      rationale: `Local heuristic scan found ${risk.high} high-impact and ${risk.medium} moderate data practices, and ${risk.rightsFound} of 6 user rights referenced.`,
    },
    categories: Object.fromEntries(Object.entries(categories).map(([id, bucket]) => [id, {
      ...bucket,
      evidence: bucket.evidence.map((quote) => verifyEvidenceSpan(text, { quote })),
    }])),
    clauses: clauses.map((clause) => ({
      ...clause,
      evidence: clause.evidence.map((quote) => verifyEvidenceSpan(text, { quote })),
    })),
    keyPoints: Object.entries(categories)
      .sort((a, b) => (b[1].severity === 'High' ? 1 : 0) - (a[1].severity === 'High' ? 1 : 0))
      .slice(0, 10)
      .map(([id, bucket]) => `${bucket.detail} (${bucket.severity})`),
    redFlags: clauses.filter((clause) => clause.severity === 'High').slice(0, 10)
      .map((clause) => clause.clauseText),
    retention: {
      duration: categories.retention_duration?.detail ?? null,
      deletionConditions: categories.deletion_conditions?.detail ?? null,
    },
  };

  return normalizeAnalysis(raw, {
    ...context,
    // Pass the text through so meta.contentHash / docType are populated;
    // without it every locally produced record would lack a change-detection key.
    text,
    engine: 'local',
    provider: 'local',
    providerLabel: 'TermsGuard local engine',
    extraction: context.extraction ?? { complete: true, analyzedChars: text.length, sourceChars: text.length, omittedChars: 0, reason: null },
  });
}

