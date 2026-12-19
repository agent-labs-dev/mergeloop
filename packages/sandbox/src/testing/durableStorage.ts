// A Durable Object's storage as the object's SQLite client and alarm use it, in `node:sqlite`, in
// memory: what lets a test activate an object as the platform does, without the platform. Test
// only. A transaction is one `BEGIN`/`COMMIT`, and a rollback (asked, or a throw) takes back its
// rows and the alarm it set, as the platform's does.
//
// What it does not model:
// - nested transactions: the platform's are savepoints, here a nested `BEGIN` fails;
// - the input and output gates, and any concurrency between calls;
// - the key-value API, `sync`, `deleteAll`, and the storage's size limits;
// - an alarm firing: it is only held, for a test to read and run;
// - a cursor's other reads (`one`, `toArray`, `rowsRead`): only `columnNames` and `raw`.
import { DatabaseSync } from "node:sqlite";

export const durableStorage = () => {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  return {
    sql: {
      // A cursor of its own each call, as the platform's.
      exec: (q: string, ...params: Array<unknown>) => {
        const statement = db.prepare(q);
        const columns = statement.columns().map((c) => c.name);
        if (columns.length === 0) {
          statement.run(...(params as Array<never>));
          return { columnNames: [] as Array<string>, raw: () => [][Symbol.iterator]() };
        }
        statement.setReturnArrays(true);
        const rows = statement.all(...(params as Array<never>)) as unknown as Array<Array<unknown>>;
        return { columnNames: columns, raw: () => rows[Symbol.iterator]() };
      },
    },
    transaction: async (f: (txn: { rollback(): void }) => Promise<unknown>) => {
      const before = alarm;
      db.exec("BEGIN");
      let rolledBack = false;
      try {
        const out = await f({
          rollback: () => {
            rolledBack = true;
          },
        });
        if (rolledBack) {
          db.exec("ROLLBACK");
          alarm = before;
        } else db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        alarm = before;
        throw e;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
};
