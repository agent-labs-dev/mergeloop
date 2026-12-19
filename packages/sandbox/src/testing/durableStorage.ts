// A Durable Object's storage as the object's SQLite client and alarm use it, in `node:sqlite`, in
// memory: what lets a test activate an object as the platform does, without the platform. Test
// only: its transactions are one `BEGIN`/`COMMIT` each, and nothing else of the storage is here.
import { DatabaseSync } from "node:sqlite";

export const durableStorage = () => {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const empty = { columnNames: [] as Array<string>, raw: () => [][Symbol.iterator]() };
  return {
    sql: {
      exec: (q: string, ...params: Array<unknown>) => {
        const statement = db.prepare(q);
        const columns = statement.columns().map((c) => c.name);
        if (columns.length === 0) {
          statement.run(...(params as Array<never>));
          return empty;
        }
        statement.setReturnArrays(true);
        const rows = statement.all(...(params as Array<never>)) as unknown as Array<Array<unknown>>;
        return { columnNames: columns, raw: () => rows[Symbol.iterator]() };
      },
    },
    transaction: async (f: (txn: { rollback(): void }) => Promise<unknown>) => {
      db.exec("BEGIN");
      let rolledBack = false;
      try {
        const out = await f({
          rollback: () => {
            rolledBack = true;
          },
        });
        db.exec(rolledBack ? "ROLLBACK" : "COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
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
