// A starter fleet for a fresh install, so the lists screen is not empty on the
// first day. A boat belongs to the centre and is renamed or replaced from
// القوائم; nothing here is anybody's brand.
//
// Each boat may carry an English name beside the Arabic one, and a printed
// field that cannot hold both drops the bracket rather than shrinking the type,
// which the print code does by measuring the line after layout.

export const BOATS = [
  { name: 'Boat 1' },
  { name: 'Mr. O' },
  { name: 'Blue Diamond' },
  { name: 'Boat 2' },
  { name: 'Black Eye' },
  { name: 'Makadi Explorer' },
  { name: 'Boat 3' },
  { name: 'Boat 4' },
  { name: 'Boat 5' },
];

// Lookups cover the seeded boats and any boat the manager adds in the lists
// screen during this session (app.js registers those here as they load).
const registry = new Map(BOATS.map((b) => [b.name, b.nameEn]));

export function registerBoats(items = []) {
  for (const it of items) {
    if (it && it.name && it.nameEn) registry.set(it.name, it.nameEn);
  }
}

export function boatEn(name) {
  return registry.get(String(name || '').trim()) || '';
}

// A boat carries one name now: whatever he types, Arabic or English. The
// English name stays in the seed only for the boats already on his centre, so
// an old export or a stored record can still be read; nothing shows it.
export function boatPair(name) {
  return String(name || '').trim();
}
