// What a licence means for the phone in his hand. Pure: no storage and no
// network, so the same rules can be checked without an app around them.
//
// The rule the whole thing is built on: a centre that cannot reach the licence
// server is never cut off on the spot. A dive centre sells at the door and on a
// boat, often with no signal, and stopping the counter because a router died
// would cost him more than the licence does. So the phone keeps the last answer
// it got and keeps working for a while; only a licence server that says
// «suspended», or a long silence, takes the pen away.
export const OFFLINE_GRACE_DAYS = 14;
export const EXPIRY_GRACE_DAYS = 7;

const DAY = 24 * 60 * 60 * 1000;
const asDate = (iso) => {
  const d = new Date(String(iso || ''));
  return Number.isFinite(d.getTime()) ? d : null;
};
const daysSince = (fromIso, now) => {
  const from = asDate(fromIso);
  if (!from) return Infinity;
  return (now.getTime() - from.getTime()) / DAY;
};

// modes:
//   off       the gate is not switched on in this build (no licence address)
//   ok        licensed and in touch
//   warn      still working, but he should hear about it
//   readonly  the app keeps showing and printing what it has, and stops taking
//             new bookings, payments and cancellations
export function decideLicence({ licence, lastCheckAt, now = new Date(), configured = true } = {}) {
  if (!configured) return { mode: 'off', reason: 'off', paidUntil: '', daysLeft: null };

  // A device that has never checked is at its first check, not at the end of a
  // silence it never had: an empty stamp is not fourteen days of nothing.
  const checked = !!asDate(lastCheckAt);
  const silence = checked ? daysSince(lastCheckAt, now) : 0;
  const offlineTooLong = checked && silence > OFFLINE_GRACE_DAYS;

  if (!checked) {
    return {
      mode: 'warn',
      reason: 'first-check',
      paidUntil: (licence && licence.paidUntil) || '',
      daysLeft: null,
      detail: 'لسه ما اتأكدش من الاشتراك — شغال عادي',
    };
  }

  if (offlineTooLong) {
    return {
      mode: 'readonly',
      reason: 'offline',
      paidUntil: (licence && licence.paidUntil) || '',
      daysLeft: null,
      // How long the phone has been silent, for the sentence on the strip: the
      // banner says «for 15 days», not «for days».
      silentDays: Math.floor(silence),
      detail: `مفيش اتصال بسرفر الاشتراك بقاله ${Math.floor(silence)} يوم`,
    };
  }

  if (!licence || !licence.centre) {
    return {
      mode: 'readonly',
      reason: 'no-licence',
      paidUntil: '',
      daysLeft: null,
      detail: 'مفيش اشتراك متسجل للسنتر ده',
    };
  }

  const paidUntil = String(licence.paidUntil || '');
  const until = asDate(paidUntil);
  // Counted in whole calendar days, not elapsed hours: a licence paid to
  // 2027-01-01 has one day left on 2026-12-31 whatever the time of day.
  const dayStart = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const daysLeft = until ? Math.round((dayStart(until) - dayStart(now)) / DAY) : null;

  if (String(licence.state || 'active') === 'suspended') {
    return { mode: 'readonly', reason: 'suspended', paidUntil, daysLeft, detail: 'الاشتراك موقوف' };
  }

  if (until && daysLeft < -EXPIRY_GRACE_DAYS) {
    return { mode: 'readonly', reason: 'expired', paidUntil, daysLeft, detail: 'الاشتراك خلص' };
  }


  if (!until || daysLeft <= EXPIRY_GRACE_DAYS) {
    return { mode: 'warn', reason: 'expiring', paidUntil, daysLeft, detail: 'الاشتراك قرب يخلص' };
  }

  if (silence > OFFLINE_GRACE_DAYS - 4) {
    return { mode: 'warn', reason: 'offline-soon', paidUntil, daysLeft, detail: 'الاشتراك محتاج نت عشان يتأكد' };
  }

  return { mode: 'ok', reason: 'ok', paidUntil, daysLeft, detail: '' };
}
