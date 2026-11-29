// Persisted "passkey step-up pending" flag, keyed by userId. Shared source of
// truth so ANY app embedding the SDK — not just apps/demo's own Express
// session — can tell on page load that the passkey must come first (sdk/guard.js gatewayFlow), and so that a
// locked account adds nothing to its profile (server.js refuseIfLocked).
const db = require("../db");
const typingCarry = require("./typingCarry");

async function setLocked(userId) {
  await db.run(
    "INSERT INTO session_locks (user_id, locked_at) VALUES (?, CURRENT_TIMESTAMP) " +
      "ON CONFLICT(user_id) DO UPDATE SET locked_at = CURRENT_TIMESTAMP",
    userId,
  );
  // No movement from around a lock is learned (2026-11-27): the mouse samples waiting for a passkey to confirm them,
  // and the windows collected toward the next one (lib/mouse.js collectUse), are dropped. The lock says the session
  // may not have been the user's, and the passkey that lifts it proves who is there afterwards, not who moved before.
  await db.run("DELETE FROM mouse_topup_samples WHERE user_id = ?", userId);
  await db.run("DELETE FROM mouse_use_windows WHERE user_id = ?", userId);
  // and the collection's own state: which client feeds it, whose first check was remembered, its pace (lib/mouse.js)
  await db.run("DELETE FROM decision_state WHERE user_id = ? AND key IN ('mouse_use_extension', 'mouse_use_primed', 'mouse_use_budget')", userId);
  // Nor does any typing from before the lock go on to another page of the site (2026-11-29, lib/typingCarry.js).
  await typingCarry.boundary(userId);
}

// Called after every passkey the gateway verifies (and the demo app's own), locked or not: the passkey says who is there
// from now on, so the typing carried between pages starts again after it too (lib/typingCarry.js).
async function clearLocked(userId) {
  await db.run("DELETE FROM session_locks WHERE user_id = ?", userId);
  await typingCarry.boundary(userId);
}

async function isLocked(userId) {
  return !!(await db.get("SELECT 1 FROM session_locks WHERE user_id = ?", userId));
}

module.exports = { setLocked, clearLocked, isLocked };
