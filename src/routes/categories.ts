// GET /categories — the canonical taxonomy as an API. Port of src/routes/categories.rs.
//
// The bot's onboarding asks a member to pick their sectors from a multi-select, and the
// scraper/client already mirror this table. Rather than shipping a third hand-maintained
// copy (which is exactly how "logistics" and "logistics_and_supply_chain" end up meaning
// different things), the list is served from `categories.ts` — the one source of truth
// `/jobs?category=` and the match profile are validated against.
import type { RouteDef } from '../http';
import { ok } from '../http';
import {
  CATEGORY_ALL,
  CATEGORY_GROUP_ALL,
  categoryGroup,
  categoryGroupLabel,
  categoryGroupSlug,
  categoryLabel,
  categorySlug,
} from '../categories';

export interface CatalogueRow {
  slug: string;
  label: string;
  group: string;
}

/**
 * The pure part, so the contract is unit-testable without a database.
 *
 * `group` is `all_fields` for every row today: the taxonomy is flat, and the field stays
 * in the payload because consumers key on it and a future second group must not be a
 * breaking change.
 */
export function catalogue(): CatalogueRow[] {
  return CATEGORY_ALL.map((category) => ({
    slug: categorySlug(category),
    label: categoryLabel(category),
    group: categoryGroupSlug(categoryGroup(category)),
  }));
}

export const routes: RouteDef[] = [
  {
    method: 'GET',
    pattern: '/categories',
    auth: 'public',
    cache: true,
    handler: async () => {
      const categories = catalogue();
      return ok(
        { categories, count: categories.length },
        {
          groups: CATEGORY_GROUP_ALL.map((group) => ({
            slug: categoryGroupSlug(group),
            label: categoryGroupLabel(group),
          })),
        },
      );
    },
  },
];
