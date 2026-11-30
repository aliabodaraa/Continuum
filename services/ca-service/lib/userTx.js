// One user's changes to what waits for his passkey, one at a time (2026-11-30). A transaction that holds an advisory lock
// per user on PostgreSQL (SQLite has a single writer, and db.tx holds it). lib/mouse.js runs in it an enrolment sample,
// a collection from ordinary use and a confirmation, each from the checks of the user's state to the write, a reset and
// a top-up's opening with their deletes, and lib/lock.js the lock with its deletes. Two of them for one user at once
// are so put in order: two samples cannot both pass as new movement, two confirmations cannot move the samples twice, a
// sample that meets a lock is either made before it, and deleted by it, or after it, and refused (it sees the lock), and
// a sample that meets a reset or an opening is either deleted by it or the first of what comes after it. No movement
// from around a lock is learned, and none outlives a reset.
const db = require("../db");

function userTx(userId, fn) {
  return db.tx(async () => {
    if (db.kind === "postgres") await db.get("SELECT pg_advisory_xact_lock(4100418, hashtext(?))", String(userId));
    return fn();
  });
}

module.exports = { userTx };
