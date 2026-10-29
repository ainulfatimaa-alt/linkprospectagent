/**
 * UAE place names used to GROUND extracted locations: a city or area is only
 * kept when one of its spellings actually appears in the post. Nothing here
 * is used to guess a location the post does not state.
 */
export const UAE_CITIES: Record<string, string[]> = {
  Dubai: ['dubai', 'dxb'],
  'Abu Dhabi': ['abu dhabi', 'abudhabi', 'auh'],
  Sharjah: ['sharjah', 'shj'],
  Ajman: ['ajman'],
  'Ras Al Khaimah': ['ras al khaimah', 'ras al-khaimah', 'rak'],
  Fujairah: ['fujairah'],
  'Umm Al Quwain': ['umm al quwain', 'umm al-quwain', 'uaq'],
  'Al Ain': ['al ain']
};

/** Well-known areas -> their city. Spellings are matched case-insensitively on word boundaries. */
export const UAE_AREAS: Record<string, { city: string; aliases: string[] }> = {
  'Dubai Marina': { city: 'Dubai', aliases: ['dubai marina', 'marina'] },
  JLT: { city: 'Dubai', aliases: ['jlt', 'jumeirah lake towers', 'jumeirah lakes towers'] },
  JVC: { city: 'Dubai', aliases: ['jvc', 'jumeirah village circle'] },
  JVT: { city: 'Dubai', aliases: ['jvt', 'jumeirah village triangle'] },
  'Downtown Dubai': { city: 'Dubai', aliases: ['downtown dubai', 'downtown'] },
  'Business Bay': { city: 'Dubai', aliases: ['business bay'] },
  'Palm Jumeirah': { city: 'Dubai', aliases: ['palm jumeirah', 'the palm'] },
  JBR: { city: 'Dubai', aliases: ['jbr', 'jumeirah beach residence'] },
  'Al Barsha': { city: 'Dubai', aliases: ['al barsha', 'barsha'] },
  'Dubai Hills': { city: 'Dubai', aliases: ['dubai hills'] },
  'Arabian Ranches': { city: 'Dubai', aliases: ['arabian ranches'] },
  Deira: { city: 'Dubai', aliases: ['deira'] },
  'Bur Dubai': { city: 'Dubai', aliases: ['bur dubai'] },
  Karama: { city: 'Dubai', aliases: ['karama'] },
  Mirdif: { city: 'Dubai', aliases: ['mirdif', 'mirdiff'] },
  'Silicon Oasis': { city: 'Dubai', aliases: ['silicon oasis', 'dso'] },
  'Sports City': { city: 'Dubai', aliases: ['sports city'] },
  'Motor City': { city: 'Dubai', aliases: ['motor city'] },
  'Al Quoz': { city: 'Dubai', aliases: ['al quoz'] },
  DIFC: { city: 'Dubai', aliases: ['difc'] },
  Jumeirah: { city: 'Dubai', aliases: ['jumeirah'] },
  'Al Furjan': { city: 'Dubai', aliases: ['al furjan', 'furjan'] },
  'Damac Hills': { city: 'Dubai', aliases: ['damac hills'] },
  'International City': { city: 'Dubai', aliases: ['international city'] },
  'Al Nahda': { city: 'Sharjah', aliases: ['al nahda', 'nahda'] },
  'Al Majaz': { city: 'Sharjah', aliases: ['al majaz', 'majaz'] },
  'Al Khan': { city: 'Sharjah', aliases: ['al khan'] },
  'Aljada': { city: 'Sharjah', aliases: ['aljada'] },
  'Al Reem Island': { city: 'Abu Dhabi', aliases: ['al reem', 'reem island'] },
  'Yas Island': { city: 'Abu Dhabi', aliases: ['yas island', 'yas'] },
  'Saadiyat Island': { city: 'Abu Dhabi', aliases: ['saadiyat'] },
  'Khalifa City': { city: 'Abu Dhabi', aliases: ['khalifa city'] },
  'Al Raha': { city: 'Abu Dhabi', aliases: ['al raha', 'raha beach'] },
  'Mohammed Bin Zayed City': { city: 'Abu Dhabi', aliases: ['mbz', 'mohammed bin zayed city'] },
  'Al Nuaimiya': { city: 'Ajman', aliases: ['al nuaimiya', 'nuaimiya'] },
  'Al Hamra': { city: 'Ras Al Khaimah', aliases: ['al hamra'] }
};

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (alias: string): RegExp => new RegExp(`(^|[^\\p{L}\\p{N}])${escape(alias)}($|[^\\p{L}\\p{N}])`, 'iu');

/** Canonical cities whose spellings appear in the text, in order of first appearance. */
export function citiesIn(text: string): string[] {
  const found: { city: string; at: number }[] = [];
  for (const [city, aliases] of Object.entries(UAE_CITIES)) {
    for (const a of aliases) {
      const m = wordRe(a).exec(text);
      if (m) {
        found.push({ city, at: m.index });
        break;
      }
    }
  }
  return found.sort((x, y) => x.at - y.at).map((f) => f.city);
}

/** Canonical areas (with their city) whose spellings appear in the text. Ambiguous short aliases need a UAE context. */
export function areasIn(text: string): { area: string; city: string }[] {
  const out: { area: string; city: string; at: number }[] = [];
  for (const [area, def] of Object.entries(UAE_AREAS)) {
    for (const a of def.aliases) {
      const m = wordRe(a).exec(text);
      if (m) {
        out.push({ area, city: def.city, at: m.index });
        break;
      }
    }
  }
  return out.sort((x, y) => x.at - y.at).map(({ area, city }) => ({ area, city }));
}

/** Resolve a model-proposed city to a canonical UAE city ONLY when the post itself names it. */
export function groundCity(proposed: string | null | undefined, text: string): string | null {
  const present = citiesIn(text);
  if (!proposed) return null;
  const p = proposed.trim().toLowerCase();
  for (const city of present) {
    if (city.toLowerCase() === p || UAE_CITIES[city].includes(p)) return city;
  }
  // The model may give a city implied by a named area ("JLT" -> Dubai): accept only if that area is in the text.
  for (const { city } of areasIn(text)) if (city.toLowerCase() === p) return city;
  return null;
}

export function groundArea(proposed: string | null | undefined, text: string): string | null {
  if (!proposed) return null;
  const p = proposed.trim().toLowerCase();
  for (const { area } of areasIn(text)) {
    if (area.toLowerCase() === p || UAE_AREAS[area].aliases.includes(p)) return area;
  }
  // An area not in the list is kept only when it is literally in the post.
  return containsPhrase(text, proposed) ? proposed.trim() : null;
}

/** Case/whitespace-insensitive literal containment. */
export function containsPhrase(text: string, phrase: string | null | undefined): boolean {
  if (!phrase) return false;
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const p = norm(phrase);
  return p.length > 0 && norm(text).includes(p);
}
