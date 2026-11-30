// The samples that wait for a passkey say where they come from (2026-11-30): mouse_topup_samples.source, "work" for the
// work session's and "use" for the others (lib/mouse.js topUpWaiting). A database from before the column gets it when
// a copy of the service opens it (db.js ADDED_COLUMNS), and the samples that were already waiting, all of them from
// ordinary use or a top-up then, read "use"; so does a row an older copy of the service writes during a rollout.
// On a SQLite file made with the table as it was, or, when TEST_DATABASE_URL names a throwaway PostgreSQL, on a new
// database whose column is dropped first. node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-topup-source-"));
const DB_PATH = path.join(DIR, "old.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
const db = require("../db");
const Database = require("better-sqlite3");

test.after(async () => {
  await db.close();
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) { /* a lock on Windows: the system cleans the temp folder */ }
});

test("a database from before the column gets it, and the samples already waiting read as ordinary use", async () => {
  if (ON_PG) {
    process.env.DATABASE_URL = await PG.freshDatabase("ca_topup_source");
    await db.open();
    await db.exec("ALTER TABLE mouse_topup_samples DROP COLUMN source");
    await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count) VALUES (?, ?, ?)", 1, "[]", 55);
    await db.close();
  } else {
    const h = new Database(DB_PATH);   // the table as it was until 2026-11-30, with a sample waiting
    h.exec(`CREATE TABLE mouse_topup_samples (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, windows TEXT NOT NULL,
      window_count INTEGER NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    h.prepare("INSERT INTO mouse_topup_samples (user_id, windows, window_count) VALUES (?, ?, ?)").run(1, "[]", 55);
    h.close();
  }
  await db.open();
  assert.deepEqual(await db.all("SELECT user_id, source FROM mouse_topup_samples ORDER BY id"), [{ user_id: 1, source: "use" }]);
  // an older copy of the service, which does not name the column, writes "use" too; this one names its own
  await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count) VALUES (?, ?, ?)", 2, "[]", 55);
  await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count, source) VALUES (?, ?, ?, ?)", 3, "[]", 55, "work");
  assert.deepEqual((await db.all("SELECT source FROM mouse_topup_samples ORDER BY id")).map((r) => r.source), ["use", "use", "work"]);
  // opened again, as at every start: nothing changes
  await db.close();
  await db.open();
  assert.equal((await db.all("SELECT source FROM mouse_topup_samples")).length, 3);
});
