/**
 * Typing that goes on across the pages of a tab: a carry sealed by this service (2026-11-29, the owner's option B).
 *
 * On a site of many pages the SDK starts again on every page. Until now each page's typing check started from nothing:
 * the 80-character minimum counted only that page's text, the decision only that page's events, and the first verdict
 * waited for the organisation's packet of windows (20 by default) typed on that very page. The mouse goes on from page to
 * page since this morning, from steps the page leaves in the tab's storage (sdk/guard.js handOver). Typing cannot do
 * that: its events hold the codes of the keys typed, the text in all but name, and the owner does not want them kept in
 * the browser. So this service gives the page, with each answer to a typing check, what it needs to go on, encrypted and
 * authenticated with a key that only this service holds. The page keeps that ciphertext and nothing else of its typing,
 * in memory and, for the moment of a navigation, in the tab's sessionStorage, and sends it with the checks of the next
 * page. This service opens it, checks it, and goes on with the decision from it. It stores nothing of it: no table, no log
 * line; the only state is one value per user, the carry epoch, which a boundary changes (boundary()).
 *
 * The key: AES-256-GCM, derived with HKDF from CA_SIGNING_SECRET (a separate key for a separate use: no new secret to
 * deploy). Without that secret (development) a key made when the process starts, so a carry does not survive a restart
 * and is refused by another copy of the service: the page then goes on from its own typing, as before.
 *
 * What a carry holds:
 *   s       the digraph steps of the last windows of the typing so far, at most SCORED windows (the most any decision or
 *           sample uses), each as the two key codes, the four times its row is made of, in milliseconds, and its two
 *           client timestamps (the window keys of the user-study log). Steps, not events: no paste, no field name and no
 *           key press that made no step goes along, and no step can be formed across two pages.
 *   nb      how many of these steps came from the pages before the one that made the carry
 *   tb, pt  the characters typed on those earlier pages, and on the page that made it (the text minimum)
 *   pm, ph  how many of that page's first key presses a hash covers (their key codes and times), and the hash, which
 *           recognises a later check of the same page (that page sends all of its own typing again, so only the earlier
 *           pages' steps are taken then). Key presses, not steps: a press never changes once made, while a step can still
 *           appear later in the page's first steps when a key held down from the start is released.
 *   iat     when it was made (this service's clock); ep the user's carry epoch then; sv the organisation's settings then;
 *           g the rules steps and windows are made by
 * A readable header, authenticated with the rest: the windows a next page goes on from (w) and the characters typed (n),
 * for the panel and the SDK's own minimum. The organisation and the user are part of what is authenticated, so a carry
 * made for another user or organisation does not open.
 *
 * It is refused (and the check is judged on the page's own typing, as before):
 *   - altered, or made for another user or organisation (it does not open): "invalid"
 *   - made under other step rules ("version") or other organisation settings ("settings")
 *   - made before a boundary ("boundary"): a lock, an unlock or any passkey verified through Continuum (lib/lock.js), a
 *     typing reset, a typing top-up and its confirmation, an adaptive retrain, the organisation turning typing off, a
 *     sign-out (server.js)
 *   - old ("expired"): from another page, more than CROSS_PAGE_MS after it was made (the SDK's 30 s for typing to go on
 *     to the next page, and the trip); from the same page, more than SAME_PAGE_MS after it was made.
 */
const crypto = require("crypto");
const decisionState = require("./decisionState");

const VERSION = "kc1";
const EPOCH_KEY = "ks_carry_epoch";
// The SDK takes the last page's typing only if its last key is at most 30 s old when the new page's first check would
// carry it (KS_CARRY_IDLE_MS in sdk/guard.js, the mouse's CARRY_IDLE_MS); 5 s more here for the check's trip.
const CROSS_PAGE_MS = Number(process.env.KS_CARRY_CROSS_PAGE_MS) || 35000;
// A page's own later check: a pause longer than this on the page, and the earlier pages' typing is too old to go on with.
const SAME_PAGE_MS = Number(process.env.KS_CARRY_SAME_PAGE_MS) || 5 * 60000;
const CLOCK_SKEW_MS = 5000;
const MAX_TOKEN_CHARS = 64 * 1024;
const FP_KEYS = 8;   // the page's first key presses the hash covers (a page that makes a carry has at least eleven)

const SECRET = process.env.CA_SIGNING_SECRET;
const KEY = SECRET && SECRET !== "dev-continuum-risk-secret"
  ? Buffer.from(crypto.hkdfSync("sha256", SECRET, "continuum-typing-carry", "typing carry v1", 32))
  : crypto.randomBytes(32);

// ---- the carry epoch: a boundary gives the user a new one, and every carry made before it is refused ----
async function epoch(userId) { return String(await decisionState.get(userId, EPOCH_KEY, "0")); }
async function boundary(userId) { await decisionState.set(userId, EPOCH_KEY, crypto.randomBytes(9).toString("base64url")); }

// The organisation turning typing off is a boundary too. This service sees the settings only inside each request (the
// gateway signs them into the identity assertion), so the first request of a user that says "off" (a settings read, a
// mouse check, a refused typing check) changes the user's epoch; once per user and process while it stays off.
const offSeen = new Set();
function noteSettings(identity, keystroke) {
  if (!identity || identity.principalId == null) return;
  const k = `${identity.tenantId}|${identity.principalId}`;
  if (keystroke !== "off") { offSeen.delete(k); return; }
  if (offSeen.has(k)) return;
  if (offSeen.size > 100000) offSeen.clear();
  offSeen.add(k);
  boundary(Number(identity.principalId)).catch((e) => console.error(`[carry] typing turned off: the epoch of user ${identity.principalId} was not changed (${e.message})`));
}

// ---- sealing ----
const aad = (header, identity) => Buffer.from(`${VERSION}.${header}|${identity.tenantId}|${identity.principalId}`);
function seal(identity, header, body) {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  c.setAAD(aad(h, identity));
  const ct = Buffer.concat([c.update(JSON.stringify(body), "utf8"), c.final()]);
  return `${VERSION}.${h}.${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64url")}`;
}
function unseal(identity, token) {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) return null;
  const p = token.split(".");
  if (p.length !== 3 || p[0] !== VERSION || !p[1] || !p[2]) return null;
  try {
    const raw = Buffer.from(p[2], "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", KEY, raw.subarray(0, 12));
    d.setAAD(aad(p[1], identity));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const body = JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8"));
    return { header: JSON.parse(Buffer.from(p[1], "base64url").toString("utf8")), body };
  } catch (e) { return null; }   // never logged: the reason alone goes back
}

// ---- steps ----
// A step as it travels: its parts and its two timestamps ([key1, key2, dwell1, dwell2, dd, ud, t0, t1]).
const encode = (s) => s.parts.concat([s.t0, s.t1]);
const isStep = (a) => Array.isArray(a) && a.length === 8 && a.every((x) => typeof x === "number" && Number.isFinite(x));
// presses: the page's key presses in time order, as [key code, time]
const fingerprint = (presses) => crypto.createHash("sha256").update(JSON.stringify(presses)).digest("base64url");
const windowsOf = (n, size, stride) => (n >= size ? Math.floor((n - size) / stride) + 1 : 0);
const lengthOf = (w, size, stride) => (w > 0 ? size + stride * (w - 1) : 0);

// Did the client take part (it sends `typingCarry`, with the token of its last answer when it has one)? Clients that do
// not (the browser extension, an older SDK) are answered as before, with no carry.
const requested = (body) => !!body && !!body.typingCarry && typeof body.typingCarry === "object";
const tokenOf = (body) => (requested(body) && typeof body.typingCarry.token === "string" ? body.typingCarry.token : null);

/**
 * Open the carry a check brings. ctx: { identity, token, settingsVersion, epoch, geometry, now, pageSteps, pagePresses }
 * (the page's own steps, as keystrokeSecurity.eventStepsTimed makes them, and its key presses in time order as [key code,
 * time]). Returns { status: "none" } without a token, { status: "refused", reason } when it may not be used, and otherwise
 * { status: "used", samePage, lead, typedBefore }: the steps that come before the page's own (as [key1, key2, dwell1,
 * dwell2, dd, ud, t0, t1]), a whole number of strides long, and the characters typed on the pages before this one.
 */
function open(ctx) {
  if (!ctx.token) return { status: "none" };
  const refused = (reason) => ({ status: "refused", reason });
  const u = unseal(ctx.identity, ctx.token);
  if (!u) return refused("invalid");
  const b = u.body, [size, stride] = ctx.geometry;
  if (!b || b.v !== 1 || !Array.isArray(b.s) || !b.s.every(isStep) || !Number.isInteger(b.nb) || b.nb < 0 || b.nb > b.s.length || b.nb % stride !== 0
    || !Number.isFinite(b.tb) || !Number.isFinite(b.pt) || !Number.isInteger(b.pm) || !Number.isFinite(b.iat)) return refused("invalid");
  if (JSON.stringify(b.g) !== JSON.stringify(ctx.geometry)) return refused("version");
  if (b.sv !== ctx.settingsVersion) return refused("settings");
  if (b.ep !== ctx.epoch) return refused("boundary");
  // A later check of the page that made it: that page's typing begins with the key presses the hash covers.
  const presses = ctx.pagePresses || [];
  const samePage = b.pm > 0 && presses.length >= b.pm && fingerprint(presses.slice(0, b.pm)) === b.ph;
  const age = ctx.now - b.iat;
  if (age < -CLOCK_SKEW_MS || age > (samePage ? SAME_PAGE_MS : CROSS_PAGE_MS)) return refused("expired");
  // The same page: the steps of the pages before it (the page sends its own again). Another page: every whole window of
  // it, and not the few steps after the last one, so the new page's own windows are cut as they would be alone.
  const lead = samePage ? b.s.slice(0, b.nb) : b.s.slice(0, lengthOf(windowsOf(b.s.length, size, stride), size, stride));
  return { status: "used", samePage, lead, typedBefore: samePage ? b.tb : b.tb + b.pt };
}

/**
 * The carry an answer gives: the last windows of the typing so far (the lead, then the page's own steps). ctx as for
 * open() plus lead (step objects with parts, t0, t1), typedBefore, pageTyped and keepWindows. Null when there is no whole
 * window yet, or the page has typed less than a stride of its own (the new typing a next page needs before its first
 * verdict is the same).
 */
function make(ctx) {
  const [size, stride] = ctx.geometry, page = ctx.pageSteps || [], lead = ctx.lead || [], presses = ctx.pagePresses || [];
  const all = lead.concat(page), w = windowsOf(all.length, size, stride);
  if (!w || page.length < stride || !presses.length) return null;
  const k = Math.min(w, ctx.keepWindows), start = (w - k) * stride;
  const pm = Math.min(FP_KEYS, presses.length);
  return seal(ctx.identity, { v: 1, w: k, n: ctx.typedBefore + ctx.pageTyped }, {
    v: 1, iat: ctx.now, ep: ctx.epoch, sv: ctx.settingsVersion, g: ctx.geometry,
    s: all.slice(start).map(encode), nb: Math.max(0, lead.length - start),
    tb: ctx.typedBefore, pt: ctx.pageTyped, pm, ph: fingerprint(presses.slice(0, pm)),
  });
}

module.exports = { VERSION, EPOCH_KEY, CROSS_PAGE_MS, SAME_PAGE_MS, requested, tokenOf, open, make, epoch, boundary, noteSettings,
  // for the tests: the same sealing, with this process's key
  seal, unseal };
