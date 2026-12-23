import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db";

const URL_WITH_SECRET = "postgres://user:s3cret@127.0.0.1:1/none";
const dropped = () =>
  Object.assign(new Error(`terminating connection to ${URL_WITH_SECRET}`), { code: "57P01" });

describe("createDb", () => {
  function setup() {
    const logged: unknown[] = [];
    const handle = createDb(URL_WITH_SECRET, (entry) => void logged.push(entry));
    return { logged, handle, pool: handle.db.$client as unknown as EventEmitter };
  }

  it("logs a lost idle connection instead of crashing, without secrets", async () => {
    const { logged, handle, pool } = setup();
    expect(() => pool.emit("error", dropped())).not.toThrow();
    expect(logged).toEqual([{ code: "57P01" }]);
    await handle.close();
  });

  it("survives a connection lost while it is checked out", async () => {
    const { logged, handle, pool } = setup();
    const client = new EventEmitter();
    pool.emit("connect", client);
    expect(() => client.emit("error", dropped())).not.toThrow();
    expect(JSON.stringify(logged)).not.toContain("s3cret");
    await handle.close();
  });
});
