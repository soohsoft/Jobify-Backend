// Port of src/categories.rs — canonical job-category taxonomy.
//
// **The table below is copied verbatim from the previous backend.** Slugs are the wire and
// database contract: they are what the scraper sends in `JobInput.category` and what
// `GET /jobs?category=` matches against, so a variant must never be renamed without
// migrating stored values. `categoryLabel()` is the human-facing display name and may
// change freely.
//
// In Rust `Category` / `CategoryGroup` are enums whose serde representation is the
// snake_case slug; here the type is the slug string itself, so JSON/DB values are identical.

/** `CategoryGroup::AllFields`. Only one group today (the taxonomy is flat). */
export type CategoryGroup = 'all_fields';

/** Every `CategoryGroup`, in display order (`CategoryGroup::ALL`). */
export const CATEGORY_GROUP_ALL: readonly CategoryGroup[] = ['all_fields'];

/** `CategoryGroup::slug`. */
export function categoryGroupSlug(group: CategoryGroup): string {
  switch (group) {
    case 'all_fields':
      return 'all_fields';
  }
}

/** `CategoryGroup::label`. */
export function categoryGroupLabel(group: CategoryGroup): string {
  switch (group) {
    case 'all_fields':
      return 'All fields';
  }
}

/** `CategoryGroup::from_slug` — trims and lowercases before matching. */
export function categoryGroupFromSlug(slug: string): CategoryGroup | undefined {
  const value = slug.trim().toLowerCase();
  return CATEGORY_GROUP_ALL.find((group) => categoryGroupSlug(group) === value);
}

/** `CategoryGroup::categories` — categories belonging to this group, in display order. */
export function categoryGroupCategories(group: CategoryGroup): readonly Category[] {
  switch (group) {
    case 'all_fields':
      return CATEGORY_ALL;
  }
}

/** A canonical job category, represented by its stable machine slug. */
export type Category =
  | 'health'
  | 'education'
  | 'business_and_finance'
  | 'ict'
  | 'energy_electrical_and_solar'
  | 'agriculture'
  | 'fishery'
  | 'livestock'
  | 'engineering_and_construction'
  | 'logistics_and_supply_chain'
  | 'telecommunications_and_media'
  | 'legal_and_regulatory_services'
  | 'environment_and_climate'
  | 'manufacturing_and_production'
  | 'hospitality_and_tourism'
  // Humanitarian & development
  | 'human_rights_and_advocacy'
  | 'humanitarian_aid_and_emergency_relief'
  | 'peacebuilding_and_security'
  | 'gender_equality_and_social_inclusion'
  | 'youth_and_child_development'
  | 'migration_refugees_and_displaced'
  | 'arts_culture_and_heritage'
  | 'governance_democracy_and_civic_participation'
  | 'protection'
  | 'livelihoods_and_resilience'
  | 'food_security'
  | 'shelter_and_non_food_items'
  | 'wash'
  | 'management_and_leadership'
  | 'technical_affairs'
  | 'programme_affairs'
  | 'project_management'
  | 'communication_and_advocacy'
  | 'human_resources_and_administration'
  | 'monitoring_and_evaluation'
  | 'planning_and_coordination'
  | 'policy_affairs'
  | 'assistant'
  | 'cleaner_and_cooker'
  | 'consultancies'
  | 'data_clerk_and_enumerators';

/** Every category, in display order (`Category::ALL`). */
export const CATEGORY_ALL: readonly Category[] = [
  'health',
  'wash',
  'management_and_leadership',
  'technical_affairs',
  'business_and_finance',
  'peacebuilding_and_security',
  'legal_and_regulatory_services',
  'programme_affairs',
  'project_management',
  'communication_and_advocacy',
  'engineering_and_construction',
  'human_resources_and_administration',
  'ict',
  'monitoring_and_evaluation',
  'planning_and_coordination',
  'policy_affairs',
  'protection',
  'assistant',
  'cleaner_and_cooker',
  'consultancies',
  'data_clerk_and_enumerators',
  'gender_equality_and_social_inclusion',
  'education',
  'agriculture',
  'fishery',
  'livestock',
  'energy_electrical_and_solar',
  'logistics_and_supply_chain',
  'telecommunications_and_media',
  'environment_and_climate',
  'manufacturing_and_production',
  'hospitality_and_tourism',
  'human_rights_and_advocacy',
  'humanitarian_aid_and_emergency_relief',
  'youth_and_child_development',
  'migration_refugees_and_displaced',
  'arts_culture_and_heritage',
  'governance_democracy_and_civic_participation',
  'livelihoods_and_resilience',
  'food_security',
  'shelter_and_non_food_items',
];

const CATEGORY_LABELS: Record<Category, string> = {
  health: 'Health',
  education: 'Education',
  business_and_finance: 'Business & Finance',
  ict: 'ICT',
  energy_electrical_and_solar: 'Energy (Electrical & Solar)',
  agriculture: 'Agriculture',
  fishery: 'Fishery',
  livestock: 'Livestock',
  engineering_and_construction: 'Engineering & Construction',
  logistics_and_supply_chain: 'Logistics & Supply Chain',
  telecommunications_and_media: 'Telecommunications & Media',
  legal_and_regulatory_services: 'Legal & Regulatory Services',
  environment_and_climate: 'Environment & Climate',
  manufacturing_and_production: 'Manufacturing & Production',
  hospitality_and_tourism: 'Hospitality & Tourism',
  human_rights_and_advocacy: 'Human Rights, Civil Rights & Advocacy',
  humanitarian_aid_and_emergency_relief: 'Humanitarian Aid & Emergency Relief',
  peacebuilding_and_security: 'Peacebuilding, Conflict Resolution & Security',
  gender_equality_and_social_inclusion: 'Gender Equality & Social Inclusion',
  youth_and_child_development: 'Youth & Child Development',
  migration_refugees_and_displaced: 'Migration, Refugees & Displaced Persons',
  arts_culture_and_heritage: 'Arts, Culture & Heritage Preservation',
  governance_democracy_and_civic_participation: 'Governance, Democracy & Civic Participation',
  protection: 'Protection',
  livelihoods_and_resilience: 'Livelihoods & Resilience',
  food_security: 'Food Security',
  shelter_and_non_food_items: 'Shelter & Non-Food Items (NFIs)',
  wash: 'WASH (Water, Sanitation & Hygiene)',
  management_and_leadership: 'Management & Leadership',
  technical_affairs: 'Technical Affairs',
  programme_affairs: 'Programme Affairs',
  project_management: 'Project Management',
  communication_and_advocacy: 'Communication & Advocacy',
  human_resources_and_administration: 'Human Resources & Administration',
  monitoring_and_evaluation: 'Monitoring & Evaluation',
  planning_and_coordination: 'Planning & Coordination',
  policy_affairs: 'Policy Affairs',
  assistant: 'Assistant',
  cleaner_and_cooker: 'Cleaner / Cooker',
  consultancies: 'Consultancies',
  data_clerk_and_enumerators: 'Data Clerks, Collection & Enumerators',
};

/** `Category::slug` — the machine slug (already the value itself). */
export function categorySlug(category: Category): string {
  return category;
}

/** `Category::label` — human-facing display name. */
export function categoryLabel(category: Category): string {
  return CATEGORY_LABELS[category];
}

/** `Category::group`. */
export function categoryGroup(_category: Category): CategoryGroup {
  return 'all_fields';
}

/** `Category::from_slug` — trims and lowercases before matching; `undefined` when unknown. */
export function categoryFromSlug(slug: string): Category | undefined {
  const value = slug.trim().toLowerCase();
  return CATEGORY_ALL.find((category) => category === value);
}

/** Prompt-ready list of "- slug — Label" lines for the extraction prompt. */
export function categoryPromptList(): string {
  return CATEGORY_ALL.map((category) => `- ${categorySlug(category)} — ${categoryLabel(category)}`).join(
    '\n',
  );
}

/**
 * The same list with the labels stripped: one bare slug per line.
 *
 * The labels exist to help a reader tell 28 similar names apart. The extractor only ever
 * has to COPY a slug it was given, so once the account already has a work area the labels
 * are overhead paid on every remaining turn of the chat — which is the bulk of them.
 */
export function categoryPromptListSlugs(): string {
  return CATEGORY_ALL.map((category) => categorySlug(category)).join('\n');
}

/**
 * Slugs of the OTHER categories in the same group as `slug`.
 *
 * With a flat taxonomy every category is in the same group, so answering "the rest of the
 * group" would mean "everything" — useless for widening a search. It therefore returns an
 * empty list, and the caller widens to the newest live jobs instead.
 */
export function siblingSlugs(_slug: string): string[] {
  return [];
}
