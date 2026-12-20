import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

const migration = readFileSync(new URL("../migrations/0001_artifacts.sql", import.meta.url), "utf8");

/** Run the Worker's SQL against the deployed schema, including conflicts and RETURNING. */
export function fakeArtifactStore(options: { replica?: D1Database; isReplica?: boolean } = {}) {
  const sqlite = new Database(":memory:", { strict: true });
  sqlite.exec(migration);

  const store = {
    sqlite,
    get size() {
      return sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM artifacts").get()!.count;
    },
    clear() {
      sqlite.exec("DELETE FROM artifacts");
    },
    withSession() {
      return options.replica ?? this;
    },
    prepare(sql: string) {
      const statement = sqlite.query(sql);
      return {
        bind(...values: (number | string)[]) {
          return {
            async all() {
              return {
                success: true,
                results: statement.all(...values),
                meta: { served_by_primary: !options.isReplica },
              };
            },
            async run() {
              const { changes } = statement.run(...values);
              return { success: true, results: [], meta: { changes } };
            },
          };
        },
      };
    },
  };
  return store as unknown as D1Database & Pick<typeof store, "sqlite" | "size" | "clear">;
}
