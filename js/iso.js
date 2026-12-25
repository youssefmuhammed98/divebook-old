import { COUNTRIES } from './countries.js';

// Country codes on the paper.
//
// A passport prints the three-letter code in its MRZ (DEU, GBR, USA) and that
// is what a coast guard or CDWS officer reads the manifest against. A guest
// typed by hand may be written the two-letter way, so the app stores and prints
// one form: the three-letter one. Nothing else about the record changes.

// Two letters to three, for every country the picker offers. Built from the
// one table so a country a seller can pick is a country that normalises.
const ALPHA2 = COUNTRIES.reduce((m, c) => {
  m[c.a2] = c.a3;
  return m;
}, {});

const ALPHA3 = new Set(Object.values(ALPHA2));

export function iso3(code) {
  const c = String(code == null ? '' : code).trim().toUpperCase();
  if (!c) return '';
  if (ALPHA3.has(c)) return c;
  return ALPHA2[c] || c;
}
