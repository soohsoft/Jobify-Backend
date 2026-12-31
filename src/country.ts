// Port of src/country.rs — which country a vacancy is in, derived once at ingest from its
// `location` text.
//
// The product is Somalia-wide, and a member in Somalia must not be shown a Djibouti
// listing just because the same board carries both. The job document therefore stores a
// short ISO-ish code (`so`, `dj`, `et`, `ke`, `ug`, …) or `null` when the text names no
// place this module knows, and every list filters on it.
//
// Two rules matter for correctness:
//
// - **Somaliland and Puntland are Somalia.** Hargeisa, Garowe, Bosaso and every region
//   name resolve to `so`; treating them as unknown is how a Somali member's feed emptied.
// - **Somali place names win over a foreign one in the same string.** "Mogadishu and
//   Nairobi" is a Somali posting that also mentions Kenya, so it resolves to `so`. A
//   string that only names a foreign country ("Jigjiga, Ethiopia") resolves to that
//   country, so it is excluded from the Somali default.
//
// The mapping is deliberately curated rather than a geocoder: a wrong answer here silently
// hides a job, so an unrecognised location stays `null` instead of being guessed at.

/** The default country for every list, and the one the product is built around. */
export const SOMALIA = 'so';

/** `?country=all` — the escape hatch that turns the filter off. */
export const ALL_COUNTRIES = 'all';

/**
 * Cities, regions and spellings that mean Somalia. Both the English and the Somali
 * spelling of each place is listed because the sources use both ("Mogadishu"/"Muqdisho",
 * "Garowe"/"Garoowe"), and near-spellings are listed rather than guessed at.
 */
const SOMALI_PLACES: readonly string[] = [
  // The country itself.
  'somalia',
  'soomaaliya',
  'somali republic',
  // Administrative regions / states, which appear as a location on their own.
  'somaliland',
  'puntland',
  'jubaland',
  'galmudug',
  'hirshabelle',
  // The state the sources call "South West" (the literal name is on the task list, and
  // some boards store only that).
  'south west',
  'southwest',
  'south west state',
  'banadir',
  'benadir',
  // Cities and towns, both spellings where they differ.
  'mogadishu',
  'muqdisho',
  'hargeisa',
  'hargeysa',
  'bosaso',
  'boosaaso',
  'kismayo',
  'kismaayo',
  'baidoa',
  'baydhabo',
  'galkayo',
  'gaalkacyo',
  'garowe',
  'garoowe',
  'beledweyne',
  'belet weyne',
  'dhuusamareeb',
  'dhusamareeb',
  'dhusamareb',
  'jowhar',
  'joohar',
  'marka',
  'merka',
  'baraawe',
  'brava',
  'berbera',
  'burao',
  'burco',
  'las anod',
  'laascaanood',
  'lascanood',
  'lasanod',
  'baardheere',
  'bardhere',
  'afgooye',
  'afgoye',
  'hudur',
  'dhobley',
  'dhoobley',
  'dobley',
  'jamaame',
  'jilib',
  'guriel',
  'sheekh',
  'heliwa',
  'baledogle',
  'balad',
  'qardho',
  'eyl',
  'lasqoray',
  'isle of somalia',
];

/**
 * Places that are NOT Somalia, with the code each one implies. Matched only when no Somali
 * place appears in the same string (see `fromLocation`).
 */
const FOREIGN_PLACES: readonly (readonly [string, string])[] = [
  // Neighbours — the ones that actually appear on the Somali boards.
  ['djibouti', 'dj'],
  ['jibouti', 'dj'],
  ['tadjourah', 'dj'],
  ['ethiopia', 'et'],
  ['ethiopian', 'et'],
  ['addis ababa', 'et'],
  ['addis', 'et'],
  ['jigjiga', 'et'],
  ['jijiga', 'et'],
  ['harar', 'et'],
  ['dire dawa', 'et'],
  ['kenya', 'ke'],
  ['kenyan', 'ke'],
  ['nairobi', 'ke'],
  ['mombasa', 'ke'],
  ['kisumu', 'ke'],
  ['uganda', 'ug'],
  ['ugandan', 'ug'],
  ['kampala', 'ug'],
  ['tanzania', 'tz'],
  ['dar es salaam', 'tz'],
  ['rwanda', 'rw'],
  ['kigali', 'rw'],
  ['burundi', 'bi'],
  ['south sudan', 'ss'],
  ['sudan', 'sd'],
  ['khartoum', 'sd'],
  ['egypt', 'eg'],
  ['cairo', 'eg'],
  // Gulf and the wider region, which appear on UN and INGO postings.
  ['yemen', 'ye'],
  ['sanaa', 'ye'],
  ['aden', 'ye'],
  ['saudi arabia', 'sa'],
  ['riyadh', 'sa'],
  ['dubai', 'ae'],
  ['abu dhabi', 'ae'],
  ['united arab emirates', 'ae'],
  ['qatar', 'qa'],
  ['doha', 'qa'],
  ['kuwait', 'kw'],
  ['jordan', 'jo'],
  ['amman', 'jo'],
  ['lebanon', 'lb'],
  ['beirut', 'lb'],
  ['iraq', 'iq'],
  ['baghdad', 'iq'],
  ['syria', 'sy'],
  ['damascus', 'sy'],
  ['turkey', 'tr'],
  ['ankara', 'tr'],
  ['istanbul', 'tr'],
  // Donor and HQ countries.
  ['united kingdom', 'gb'],
  ['london', 'gb'],
  ['united states', 'us'],
  ['washington', 'us'],
  ['new york', 'us'],
  ['canada', 'ca'],
  ['ottawa', 'ca'],
  ['switzerland', 'ch'],
  ['geneva', 'ch'],
  ['belgium', 'be'],
  ['brussels', 'be'],
  ['netherlands', 'nl'],
  ['the hague', 'nl'],
  ['amsterdam', 'nl'],
  ['germany', 'de'],
  ['berlin', 'de'],
  ['france', 'fr'],
  ['paris', 'fr'],
  ['italy', 'it'],
  ['rome', 'it'],
  ['spain', 'es'],
  ['madrid', 'es'],
  ['sweden', 'se'],
  ['stockholm', 'se'],
  ['norway', 'no'],
  ['oslo', 'no'],
  ['denmark', 'dk'],
  ['copenhagen', 'dk'],
  ['poland', 'pl'],
  ['warsaw', 'pl'],
  ['ukraine', 'ua'],
  ['russia', 'ru'],
  ['moscow', 'ru'],
  // Further afield, same reason: a location is either in Somalia or it is not.
  ['australia', 'au'],
  ['japan', 'jp'],
  ['tokyo', 'jp'],
  ['china', 'cn'],
  ['beijing', 'cn'],
  ['india', 'in'],
  ['new delhi', 'in'],
  ['pakistan', 'pk'],
  ['islamabad', 'pk'],
  ['bangladesh', 'bd'],
  ['dhaka', 'bd'],
  ['afghanistan', 'af'],
  ['kabul', 'af'],
  ['nigeria', 'ng'],
  ['abuja', 'ng'],
  ['ghana', 'gh'],
  ['accra', 'gh'],
  ['senegal', 'sn'],
  ['dakar', 'sn'],
  ['south africa', 'za'],
  ['johannesburg', 'za'],
];

// Rust `char::is_alphanumeric` (Unicode letters + numbers).
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

/**
 * Lowercase alphanumeric words separated by single spaces, so a place name can be matched
 * as whole words rather than as a substring ("Aden" is not inside "Braden").
 */
function normalise(value: string): string {
  let out = '';
  let pendingSpace = false;
  for (const character of value) {
    if (ALPHANUMERIC.test(character)) {
      if (pendingSpace && out.length > 0) {
        out += ' ';
      }
      pendingSpace = false;
      out += character.toLowerCase();
    } else {
      pendingSpace = true;
    }
  }
  return out;
}

function containsPlace(text: string, place: string): boolean {
  // `text` and `place` are both normalised, so padding with a space on each side makes a
  // single-word and a multi-word needle the same test.
  return ` ${text} `.includes(` ${place} `);
}

/**
 * The country a location text belongs to, or `undefined` when it names no place this
 * module knows. An unrecognised location is never guessed at.
 */
export function fromLocation(location: string | null | undefined): string | undefined {
  if (location === null || location === undefined) return undefined;
  const text = normalise(location);
  if (text.length === 0) return undefined;
  // Somali names first: "Mogadishu and Nairobi" is a Somali posting, and the same string
  // naming a foreign city must not move it abroad.
  if (SOMALI_PLACES.some((place) => containsPlace(text, place))) {
    return SOMALIA;
  }
  const foreign = FOREIGN_PLACES.find(([place]) => containsPlace(text, place));
  return foreign ? foreign[1] : undefined;
}

/**
 * The country a list defaults to for one member: their own location when it maps to a
 * country, Somalia otherwise. Every account in the product that has no location is a
 * Somalia account, which is why `so` is the fallback rather than "no filter".
 */
export function defaultForMember(location: string | null | undefined): string {
  return fromLocation(location) ?? SOMALIA;
}

/**
 * True when the text names a country that is not Somalia. Used for a job whose `country`
 * was never derived: such a row is kept in the Somali default ONLY when its location says
 * nothing foreign, because showing a Djibouti job to a Somali member is the failure this
 * whole module exists to prevent.
 */
export function isForeignLooking(location: string | null | undefined): boolean {
  const code = fromLocation(location);
  return code !== undefined && code !== SOMALIA;
}
