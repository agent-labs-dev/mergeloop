// The tests' Durable Object storage (`testing/durableStorage.ts`) holds to what it models: a
// transaction's rows and the alarm it set commit together, or are taken back together, whether the
// rollback is asked or the transaction throws; and each statement gives a cursor of its own.
import { describe, expect, it } from "vitest";
import { durableStorage } from "../src/testing.ts";

const rowsOf = (s: ReturnType<typeof durableStorage>) => [
  ...s.sql.exec("SELECT v FROM t ORDER BY v").raw(),
];

const withTable = () => {
  const s = durableStorage();
  s.sql.exec("CREATE TABLE t (v INTEGER)");
  return s;
};

describe("the tests' Durable Object storage", () => {
  it("commits a transaction's rows and its alarm together", async () => {
    const s = withTable();
    await s.transaction(async () => {
      s.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
      await s.setAlarm(100);
    });
    expect(rowsOf(s)).toEqual([[1]]);
    expect(await s.getAlarm()).toBe(100);
  });

  it("takes back the rows and the alarm of a transaction rolled back", async () => {
    const s = withTable();
    await s.setAlarm(50);
    await s.transaction(async (txn) => {
      s.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
      await s.setAlarm(100);
      txn.rollback();
    });
    expect(rowsOf(s)).toEqual([]);
    expect(await s.getAlarm()).toBe(50);
  });

  it("takes back the rows and the alarm of a transaction that throws", async () => {
    const s = withTable();
    await expect(
      s.transaction(async () => {
        s.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
        await s.deleteAlarm();
        await s.setAlarm(100);
        throw new Error("the step failed");
      }),
    ).rejects.toThrow("the step failed");
    expect(rowsOf(s)).toEqual([]);
    expect(await s.getAlarm()).toBeNull();
  });

  it("gives each statement a cursor of its own", () => {
    const s = withTable();
    s.sql.exec("INSERT INTO t (v) VALUES (1), (2)");
    const a = s.sql.exec("SELECT v FROM t ORDER BY v");
    const b = s.sql.exec("SELECT v FROM t ORDER BY v");
    expect([...a.raw()]).toEqual([[1], [2]]);
    expect([...b.raw()]).toEqual([[1], [2]]);
    const none = s.sql.exec("DELETE FROM t WHERE v = 3");
    const again = s.sql.exec("DELETE FROM t WHERE v = 3");
    expect(none).not.toBe(again);
    expect(none.columnNames).not.toBe(again.columnNames);
  });
});
