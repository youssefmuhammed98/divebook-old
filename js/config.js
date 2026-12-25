// Address of the sync server. Set this once when the app is deployed so a new
// device only needs the centre code; it can still be overridden in settings.
export const DEFAULT_SYNC_URL = 'https://divebook.youssef-muhammed.workers.dev';

// Licence server. Empty means the gate is not switched on: the app behaves
// exactly as it does today. A build that turns the gate on sets this address.
//
// Switched on 25 Dec 2026, with a licence in the table to test against: the
// gate was on before while the licence table was empty, and a centre the server
// does not know is answered 404, which the app reads as «no licence» and refuses
// every write — a new booking, an edit, a cancel, a collection, a refund. That
// build would have refused bookings at the door.
//
// Before turning it on again after any change here, check the table has a row
// for the centre you are testing with: GET /v1/licence?centre=<id> must answer
// 200, not 404.
export const LICENCE_URL = 'https://divebook-licence.youssef-muhammed.workers.dev';
