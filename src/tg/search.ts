/**
 * Advanced search — the `/search` wizard.
 *
 * The feed answers "what fits me"; this answers "show me anything that matches these words".
 * Nothing here is scored or personalised: it is a plain query over live listings with four
 * knobs — keywords, location, sector and order — and it pages through its own results so a
 * member can keep reading instead of being capped at one screen.
 *
 * Every screen is a single message that gets edited in place (`srch:` callbacks), so walking
 * the wizard never leaves a trail of stale prompts behind it.
 */
import type { InlineKeyboard } from './client.js';

/** Cities the boards actually use. Free-text location is still allowed for anything else. */
export const CITIES: ReadonlyArray<string> = [
  'Mogadishu',
  'Hargeisa',
  'Kismayo',
  'Baidoa',
  'Garowe',
  'Bosaso',
  'Beledweyne',
  'Galkayo',
];

/** How many sector buttons one screen carries: 8 keeps the keyboard two taps tall. */
export const CATEGORY_PAGE_SIZE = 8;

/** How many postings one results screen shows. */
export const RESULTS_PAGE_SIZE = 5;

export type SearchStep = 'keyword' | 'location' | 'category' | 'sort';

export interface SearchState {
  step: SearchStep;
  /** The free-text query, exactly as typed. Empty means "any words". */
  q: string;
  /** Empty means anywhere. */
  location: string;
  /** A taxonomy slug, or empty for any sector. */
  category: string;
  sort: 'newest' | 'closing';
  /** 1-based page of results. */
  page: number;
  /** Which slice of the sector list the picker is showing. */
  categoryPage: number;
  updatedAt: number;
}

export function newSearch(q = ''): SearchState {
  return {
    step: 'keyword',
    q,
    location: '',
    category: '',
    sort: 'closing',
    page: 1,
    categoryPage: 0,
    updatedAt: Date.now(),
  };
}

function summary(state: SearchState): string {
  const words = state.q ? `“${state.q}”` : 'any words';
  const where = state.location || 'anywhere';
  const sector = state.category ? state.category.replace(/_/g, ' ') : 'any sector';
  return `Searching ${words} · ${where} · ${sector} · ${state.sort === 'closing' ? 'closing soonest' : 'newest first'}`;
}

export function keywordPrompt(state: SearchState): { text: string; keyboard: InlineKeyboard } {
  return {
    text: [
      'Search jobs',
      '',
      'Type what you are looking for — one word or a few.',
      'For example: ict · program manager · health · midwifery · doctor',
      '',
      'Results come back immediately; place, sector and order are one tap away if you want them.',
    ].join('\n'),
    keyboard: [[{ text: 'Show everything live', callback_data: 'srch:key:any' }]],
  };
}

export function locationPrompt(state: SearchState): { text: string; keyboard: InlineKeyboard } {
  const rows: InlineKeyboard = [];
  for (let i = 0; i < CITIES.length; i += 2) {
    rows.push(
      CITIES.slice(i, i + 2).map((city) => ({
        text: city,
        callback_data: `srch:loc:${city}`,
      })),
    );
  }
  rows.push([{ text: 'Anywhere', callback_data: 'srch:loc:any' }]);
  rows.push([{ text: '← Back', callback_data: 'srch:back' }]);
  return {
    text: [
      'Filter — place',
      '',
      'Where should it be? Pick a city, or type any other place.',
      'Tapping a city searches again with it applied.',
      '',
      `Current: ${summary(state)}`,
    ].join('\n'),
    keyboard: rows,
  };
}

export function categoryPrompt(
  state: SearchState,
  categories: ReadonlyArray<{ slug: string; label: string }>,
): { text: string; keyboard: InlineKeyboard } {
  const pages = Math.max(1, Math.ceil(categories.length / CATEGORY_PAGE_SIZE));
  const page = Math.min(Math.max(state.categoryPage, 0), pages - 1);
  const slice = categories.slice(page * CATEGORY_PAGE_SIZE, (page + 1) * CATEGORY_PAGE_SIZE);
  const rows: InlineKeyboard = [];
  for (let i = 0; i < slice.length; i += 2) {
    rows.push(
      slice.slice(i, i + 2).map((category) => ({
        text: category.label,
        callback_data: `srch:cat:${category.slug}`,
      })),
    );
  }
  const nav: Array<{ text: string; callback_data: string }> = [];
  if (page > 0) nav.push({ text: '◀', callback_data: `srch:catpage:${page - 1}` });
  nav.push({ text: `${page + 1}/${pages}`, callback_data: 'srch:noop' });
  if (page < pages - 1) nav.push({ text: '▶', callback_data: `srch:catpage:${page + 1}` });
  rows.push(nav);
  rows.push([{ text: 'Any sector', callback_data: 'srch:cat:any' }]);
  rows.push([{ text: '← Back', callback_data: 'srch:back' }]);
  return {
    text: [
      'Filter — sector',
      '',
      'Which sector? Tap one, or keep it open.',
      '',
      `Current: ${summary(state)}`,
    ].join('\n'),
    keyboard: rows,
  };
}

export function sortPrompt(state: SearchState): { text: string; keyboard: InlineKeyboard } {
  return {
    text: [
      'Filter — order',
      '',
      'In what order?',
      '',
      `Current: ${summary(state)}`,
    ].join('\n'),
    keyboard: [
      [
        { text: 'Closing soonest', callback_data: 'srch:sort:closing' },
        { text: 'Newest first', callback_data: 'srch:sort:newest' },
      ],
      [{ text: '← Back', callback_data: 'srch:back' }],
    ],
  };
}

/** The header line above a results screen. */
export function resultsTitle(state: SearchState, total: number, page: number, pages: number): string {
  const words = state.q ? `“${state.q}”` : 'any words';
  const where = state.location ? ` in ${state.location}` : '';
  const sector = state.category ? ` · ${state.category.replace(/_/g, ' ')}` : '';
  const counter = total === 0 ? 'nothing found' : `${total} found · page ${page} of ${pages}`;
  return `${words}${where}${sector} — ${counter}`;
}

export function emptyText(state: SearchState): string {
  return [
    `Nothing matched ${state.q ? `“${state.q}”` : 'that search'}.`,
    '',
    'Try fewer words, or widen the place and the sector.',
  ].join('\n');
}
