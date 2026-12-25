// Hotels of Makadi Bay, seeded so the picker is never empty.
//
// The names are the ones he gave on 15/12: the Arabic he uses at the desk and
// the English the guest and the ticket use. Both travel together the way the
// boat names do. The list is his to edit: he deletes the ones that are not his
// and adds others, so nothing in the app depends on this exact set.

export const MAKADI_HOTELS = [
  { name: 'جاز مكادينا', nameEn: 'JAZ Makadina', aliases: ['Sol Y Mar Club Makadi'] },
  { name: 'جاز مكادي أوازيس', nameEn: 'JAZ Makadi Oasis', aliases: ['JAZ Makadi Oasis Resort'] },
  { name: 'جاز مكادي ستار', nameEn: 'JAZ Makadi Star & Spa', aliases: [] },
  { name: 'جاز أكوافيفا', nameEn: 'JAZ Aquaviva', aliases: [] },
  { name: 'إيبروتيل مكادي بيتش', nameEn: 'Iberotel Makadi Beach', aliases: [] },
  { name: 'صن رايز رويال مكادي', nameEn: 'Sunrise Royal Makadi', aliases: [] },
  { name: 'صن رايز توكانا', nameEn: 'Sunrise Tucana Resort', aliases: [] },
  { name: 'صن رايز مكادي بوتيك', nameEn: 'Sunrise Makadi Boutique', aliases: [] },
  { name: 'جراند مكادي', nameEn: 'Grand Makadi', aliases: [] },
  { name: 'جراند ووتر وورلد مكادي', nameEn: 'Grand Waterworld Makadi', aliases: [] },
  { name: 'شتيجنبرجر مكادي', nameEn: 'Steigenberger Makadi', aliases: [] },
  { name: 'فورت أرابيسك', nameEn: 'Fort Arabesque', aliases: [] },
  { name: 'لابراندا كلوب مكادي', nameEn: 'LABRANDA Club Makadi', aliases: [] },
  { name: 'كليوباترا مكادي', nameEn: 'Cleopatra Luxury Resort Makadi', aliases: [] },
  { name: 'ستيلا مكادي بيتش', nameEn: 'Stella Makadi Beach', aliases: [] },
  { name: 'بريما لايف مكادي', nameEn: 'Prima Life Makadi', aliases: [] },
  { name: 'هارموني مكادي', nameEn: 'Harmony Makadi', aliases: [] },
  { name: 'زانادو مكادي', nameEn: 'Xanadu Makadi Bay', aliases: [] },
  { name: 'مكادي سبا', nameEn: 'The Makadi Spa Hotel', aliases: [] },
  { name: 'سيرينيتي مكادي بيتش', nameEn: 'Serenity Makadi Beach', aliases: [] },
  { name: 'تيا هايتس مكادي', nameEn: 'Tia Heights Makadi', aliases: [] },
];

// Lookups cover the seeded hotels and any the manager adds. Arabic first, the
// English in brackets, exactly like the boats.
const registry = new Map(MAKADI_HOTELS.map((h) => [h.name, h.nameEn]));

export function registerHotels(items = []) {
  for (const it of items) if (it && it.name && it.nameEn) registry.set(it.name, it.nameEn);
}

export function hotelEn(name) {
  return registry.get(String(name || '').trim()) || '';
}

export function hotelPair(name) {
  const ar = String(name || '').trim();
  const en = hotelEn(ar);
  // Two lines, no brackets: the Arabic name, then the Latin name on its own
  // line. Brackets around a Latin run inside an Arabic line get split by bidi
  // (the opening bracket ends up at the start of the next line), and an isolate
  // did not hold in Chrome; a separate line cannot be split that way and a long
  // Latin name still wraps between words. Displayed with white-space: pre-line.
  return en ? `${ar}\n${en}` : ar;
}
