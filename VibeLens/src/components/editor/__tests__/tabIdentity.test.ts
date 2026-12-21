import { describe, expect, it } from "vitest";
import type { ConnectionProfile } from "../../../ipc/types";
import { tabIdentity, tabTooltip } from "../tabIdentity";

const profile = (over: Partial<ConnectionProfile> = {}) => ({ id: "p", name: "orders", engine: "postgres", environment: "dev", database: "app", ...over }) as ConnectionProfile;
const tab = (over: { kind?: "sql" | "valkey" | "table"; database?: string | null; valkeyDb?: number } = {}) => ({ kind: "sql" as const, database: null, valkeyDb: 0, ...over });

describe("tabIdentity", () => {
  it("is empty for a tab with no connection, or one whose connection is gone", () => {
    expect(tabIdentity(tab(), null)).toEqual({ connection: "", database: "", where: "", isProd: false });
    expect(tabIdentity(tab({ database: "x" }), undefined).where).toBe("");
  });

  it("names the tab's own database, else the connection's default", () => {
    expect(tabIdentity(tab({ database: "reporting" }), profile()).where).toBe("orders / reporting");
    expect(tabIdentity(tab(), profile()).where).toBe("orders / app");
    expect(tabIdentity(tab(), profile({ database: null })).where).toBe("orders");
    expect(tabIdentity(tab({ database: "  " }), profile({ database: null })).database).toBe("");
  });

  it("uses the Redshift options for the default database", () => {
    const rs = profile({ engine: "redshift", database: null, redshift: { database: "dev" } as ConnectionProfile["redshift"] });
    expect(tabIdentity(tab(), rs).where).toBe("orders / dev");
  });

  it("names the logical database of a Valkey console", () => {
    expect(tabIdentity(tab({ kind: "valkey", valkeyDb: 3 }), profile({ engine: "valkey", name: "cache", database: null })).where).toBe("cache / db 3");
  });

  it("flags production only for production connections", () => {
    expect(tabIdentity(tab(), profile({ environment: "prod" })).isProd).toBe(true);
    expect(tabIdentity(tab(), profile({ environment: "staging" })).isProd).toBe(false);
  });
});

describe("tabTooltip", () => {
  it("adds where the tab runs and spells out production", () => {
    expect(tabTooltip("Worksheet", "query-1.sql", tabIdentity(tab(), null))).toBe("Worksheet: query-1.sql");
    expect(tabTooltip("Worksheet", "query-1.sql", tabIdentity(tab(), profile()))).toBe("Worksheet: query-1.sql\norders / app");
    expect(tabTooltip("Table", "users", tabIdentity(tab(), profile({ environment: "prod" })))).toBe("Table: users\norders / app\nProduction connection");
  });
});
