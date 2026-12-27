// The store lock: taken over when stale, waited for, released only by its holder.

import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Engine, VetaError } from "./index.mjs";
import { readLines } from "./journal.mjs";
import { withLock } from "./lock.mjs";
import { ask, cliAsync, makeConfig, workspace } from "./support.mjs";

function age(file, seconds) {
  const then = Date.now() / 1000 - seconds;
  fs.utimesSync(file, then, then);
}

test("test_stale_lock_taken_over", async (t) => {
  const config = makeConfig(workspace(t));
  const local = path.join(path.dirname(config), "r");
  const lock = path.join(local, "lock");
  fs.mkdirSync(local);
  fs.writeFileSync(lock, "crashed");
  age(lock, 11);
  await new Engine(config).ask(ask({ ask_id: "a-1" }));
  assert.equal(readLines(path.join(local, "journal.jsonl")).length, 1);
  assert.ok(!fs.existsSync(lock), "released");
});

test("test_lock_waited_for_and_refused", (t) => {
  const local = workspace(t);
  const lock = path.join(local, "lock");
  withLock(local, () => assert.match(fs.readFileSync(lock, "utf8"), /^[0-9a-f]+$/));
  assert.ok(!fs.existsSync(lock));

  // another holder's token is left alone
  withLock(local, () => fs.writeFileSync(lock, "another"));
  assert.equal(fs.readFileSync(lock, "utf8"), "another");

  assert.throws(
    () => withLock(local, () => assert.fail("entered"), { askId: "a-1", waitMs: 50 }),
    (exc) => {
      assert.ok(exc instanceof VetaError);
      assert.deepEqual(exc.message, { schema: "veta.error", error: `cannot lock ${lock}`, ask_id: "a-1" });
      return true;
    }
  );
});

test("test_parallel_processes_one_journal", async (t) => {
  const config = makeConfig(workspace(t));
  const runs = await Promise.all(
    [0, 1, 2].map((p) => cliAsync(config, "ask", [0, 1, 2].map((i) => ask({ ask_id: `a-${p}-${i}` }))))
  );
  assert.deepEqual(runs.map(([code]) => code), [0, 0, 0]);
  assert.equal(readLines(path.join(path.dirname(config), "r", "journal.jsonl")).length, 9);
});
