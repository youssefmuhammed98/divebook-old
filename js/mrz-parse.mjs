// node_modules/web-mrz-reader/dist/parsers-CLZSd1dg.js
function y(t) {
  const s = [7, 3, 1];
  let e = 0;
  for (let r = 0; r < t.length; r++) {
    const a = t[r];
    let n;
    if (a >= "0" && a <= "9")
      n = a.charCodeAt(0) - 48;
    else if (a >= "A" && a <= "Z")
      n = a.charCodeAt(0) - 65 + 10;
    else if (a === "<")
      n = 0;
    else
      return NaN;
    e += n * s[r % 3];
  }
  return e % 10;
}
function o(t, s) {
  return /^[0-9]$/.test(s) && y(t) === Number(s);
}
function v(t, s) {
  const e = o(t.substring(5, 14), t[14]), r = o(s.substring(0, 6), s[6]), a = o(s.substring(8, 14), s[14]), n = t.substring(5, 30) + s.substring(0, 7) + s.substring(8, 15) + s.substring(18, 29), i = t.length === 30 && s.length === 30 && o(n, s[29]);
  return {
    documentNumber: e,
    dateOfBirth: r,
    expirationDate: a,
    composite: i,
    isValid: e && r && a && i
  };
}
function x(t) {
  const s = o(t.substring(0, 9), t[9]), e = o(t.substring(13, 19), t[19]), r = o(t.substring(21, 27), t[27]), a = t.substring(0, 10) + t.substring(13, 20) + t.substring(21, 28) + t.substring(28, 35), n = t.length === 36 && o(a, t[35]);
  return {
    documentNumber: s,
    dateOfBirth: e,
    expirationDate: r,
    composite: n,
    isValid: s && e && r && n
  };
}
function C(t) {
  const s = o(t.substring(0, 9), t[9]), e = o(t.substring(13, 19), t[19]), r = o(t.substring(21, 27), t[27]), a = o(t.substring(28, 42), t[42]) || t.substring(28, 43) === "<".repeat(15), n = t.substring(0, 10) + t.substring(13, 20) + t.substring(21, 43), i = t.length === 44 && o(n, t[43]);
  return {
    passportNumber: s,
    dateOfBirth: e,
    expirationDate: r,
    personalNumber: a,
    composite: i,
    isValid: s && e && r && a && i
  };
}
function m(t) {
  return t === "M" ? "Male" : t === "F" ? "Female" : "Unspecified";
}
var d = [
  { width: 30, patterns: [/^[IAC][A-Z<][A-Z<]{3}[A-Z0-9<]{9}[0-9<][A-Z0-9<]{15}$/, /^[0-9<]{6}[0-9][MF<][0-9<]{6}[0-9][A-Z<]{3}[A-Z0-9<]{11}[0-9]$/, /^[A-Z<]{30}$/] },
  { width: 36, patterns: [/^[IAC][A-Z<][A-Z<]{3}[A-Z<]{31}$/, /^[A-Z0-9<]{9}[0-9<][A-Z<]{3}[0-9<]{6}[0-9][MF<][0-9<]{6}[0-9][A-Z0-9<]{7}[0-9]$/] },
  { width: 44, patterns: [/^P[A-Z<][A-Z<]{3}[A-Z<]{39}$/, /^[A-Z0-9<]{9}[0-9<][A-Z<]{3}[0-9<]{6}[0-9][MF<][0-9<]{6}[0-9][A-Z0-9<]{14}[0-9<][0-9]$/] }
];
function N(t) {
  return t.toUpperCase().split(/\r\n|[\r\n]/).map((s) => s.replace(/[ \t]/g, "").trim()).filter(Boolean);
}
function T(t) {
  return d.some(({ patterns: s }) => t.length === s.length && s.every((e, r) => e.test(t[r])));
}
function* A(t) {
  const s = N(t);
  for (let e = 0; e < s.length; e++)
    for (const { width: r, patterns: a } of d) {
      const n = s[e].length === r * a.length ? Array.from({ length: a.length }, (i, c) => s[e].slice(c * r, (c + 1) * r)) : s.slice(e, e + a.length);
      n.length === a.length && a.every((i, c) => i.test(n[c])) && (yield n.join(""));
    }
}
function O(t) {
  return !A(t).next().done;
}
function D(t) {
  const s = t.indexOf("<<"), e = (r) => r.replace(/<+/g, " ").trim();
  return {
    surname: e(s < 0 ? t : t.slice(0, s)),
    givenNames: s < 0 ? "" : e(t.slice(s + 2))
  };
}
function V(t) {
  return t.length === 90 ? t.substr(0, 30) + `
` + t.substr(30, 30) + `
` + t.substr(60) : t.length === 88 ? t.substr(0, 44) + `
` + t.substr(44) : t.length === 72 ? t.substr(0, 36) + `
` + t.substr(36) : "Unrecognized MRZ length: " + t.length;
}
function M(t) {
  const s = t.slice(0, 30), e = t.slice(30, 60), r = t.slice(60, 90), a = s.substring(0, 2).replace(/</g, "").trim(), n = s.substring(2, 5).replace(/</g, "").trim(), i = s.substring(5, 14).replace(/</g, "").trim(), c = s.substring(15, 30).replace(/</g, "").trim(), u = e.substring(0, 6), l = e[7], g = e.substring(8, 14), p = e.substring(15, 18).replace(/</g, "").trim(), h = e.substring(18, 29).replace(/</g, "").trim(), { surname: b, givenNames: f } = D(r), Z = v(s, e);
  return {
    "Document Type": a,
    Nationality: p,
    Surname: b,
    "Given Names": f,
    "Document Number": i,
    "Issuing Country": n,
    "Date of Birth": u,
    Gender: m(l),
    "Expiration Date": g,
    "Optional Data 1": c,
    "Optional Data 2": h,
    Validation: Z
  };
}
function B(t) {
  const s = t.slice(0, 36), e = t.slice(36, 72), r = s.substring(0, 2).replace(/</g, "").trim(), a = s.substring(2, 5).replace(/</g, "").trim(), n = s.substring(5, 36), { surname: i, givenNames: c } = D(n), u = e.substring(0, 9).replace(/</g, "").trim(), l = e.substring(10, 13).replace(/</g, "").trim(), g = e.substring(13, 19), p = e[20], h = e.substring(21, 27), b = e.substring(28, 35).replace(/</g, "").trim(), f = x(e);
  return {
    "Document Type": r,
    Nationality: l,
    Surname: i,
    "Given Names": c,
    "Document Number": u,
    "Issuing Country": a,
    "Date of Birth": g,
    Gender: m(p),
    "Expiration Date": h,
    "Optional Data": b,
    Validation: f
  };
}
function w(t) {
  const s = N(t);
  if (s.length === 1) {
    const e = d.find(({ width: a, patterns: n }) => s[0].length === a * n.length);
    if (!e) return "Invalid MRZ length. Expected 88 (TD3), 72 (TD2), or 90 (TD1) characters.";
    const r = s[0];
    s.splice(0, 1, ...Array.from({ length: e.patterns.length }, (a, n) => r.slice(n * e.width, (n + 1) * e.width)));
  }
  if (!T(s)) return "Invalid MRZ structure or characters.";
  if (t = s.join(""), t.length === 90)
    return M(t);
  if (t.length === 72)
    return B(t);
  if (t.length === 88) {
    const e = t.slice(0, 44), r = e.slice(2, 5).replace(/</g, ""), { surname: a, givenNames: n } = D(e.slice(5)), i = t.slice(44), c = i.slice(0, 9).replace(/</g, ""), u = i.slice(10, 13).replace(/</g, ""), l = i.slice(13, 19), g = i[20], p = i.slice(21, 27), h = i.slice(28, 42).replace(/</g, ""), b = C(i);
    return {
      Nationality: u,
      Surname: a,
      "Given Names": n,
      "Passport Number": c,
      "Issuing Country": r,
      "Date of Birth": l,
      Gender: m(g),
      "Expiration Date": p,
      "Personal Number": h,
      Validation: b
    };
  } else
    return "Invalid MRZ length. Expected 88 (TD3), 72 (TD2), or 90 (TD1) characters, got " + t.length + ".";
}
function I(t) {
  let s;
  for (const n of A(t)) {
    const i = w(n);
    if (typeof i != "string" && ((!s || i.Validation.isValid) && (s = { raw: n, parsed: i }), i.Validation.isValid))
      break;
  }
  if (!s) return;
  const { raw: e, parsed: r } = s;
  let a = V(e);
  if ("Validation" in r && !r.Validation.isValid) {
    const n = [], i = r.Validation;
    "passportNumber" in i && i.passportNumber === false && n.push("Passport Number"), "documentNumber" in i && i.documentNumber === false && n.push("Document Number"), i.dateOfBirth || n.push("Date of Birth"), i.expirationDate || n.push("Expiration Date"), "personalNumber" in i && i.personalNumber === false && n.push("Personal Number"), i.composite || n.push("Composite"), a += `

Warning: Check digit validation failed for: ` + n.join(", ");
  }
  return { raw: a, parsed: r };
}
export {
  I as extractMRZData,
  O as isMRZ,
  w as parseMrz
};
