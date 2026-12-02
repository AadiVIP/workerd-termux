export class Counter {
  constructor(state, env) {
    this.state = state;
    this.sql = state.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, n INTEGER)"
    );
    this.sql.exec("INSERT OR IGNORE INTO hits (id, n) VALUES (1, 0)");
  }

  async fetch(request) {
    this.sql.exec("UPDATE hits SET n = n + 1 WHERE id = 1");
    const [{ n }] = this.sql.exec("SELECT n FROM hits WHERE id = 1").toArray();
    return Response.json({ hits: n, storage: "sqlite durable object" });
  }
}

export default {
  async fetch(request, env) {
    const id = env.COUNTER.idFromName("global");
    const stub = env.COUNTER.get(id);
    return stub.fetch(request);
  },
};
