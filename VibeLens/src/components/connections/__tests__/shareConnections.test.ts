import { describe, expect, it } from "vitest";
import type { ConnectionProfile } from "../../../ipc/types";
import { exportIds, machinePaths, profileTarget } from "../shareConnections";

const base = (over: Partial<ConnectionProfile> = {}): ConnectionProfile =>
  ({
    id: "a",
    name: "orders",
    engine: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "app",
    auth: { kind: "password", username: "u" },
    tls: { mode: "verifyFull", caCertPath: null, useRdsBundle: false },
    tunnel: null,
    environment: "dev",
    aiDataAccess: "schemaOnly",
    piiMasking: "mask",
    color: null,
    createdAt: null,
    updatedAt: null,
    ...over,
  }) as ConnectionProfile;

describe("profileTarget", () => {
  it("reads host, port and database for server engines", () => {
    expect(profileTarget(base())).toBe("db.example.com:5432/app");
    expect(profileTarget(base({ engine: "valkey", port: 6379, database: null }))).toBe("db.example.com:6379");
    expect(profileTarget(base({ engine: "mysql", port: 3306, database: "shop" }))).toBe("db.example.com:3306/shop");
  });

  it("names the catalog of an Iceberg connection, which has no host", () => {
    const iceberg = { catalog: { kind: "rest", uri: "https://catalog.example.com", warehouse: null, auth: { kind: "none" }, headers: {} } };
    expect(profileTarget(base({ engine: "iceberg", host: "", port: 0, iceberg: iceberg as ConnectionProfile["iceberg"] }))).toBe("https://catalog.example.com");
    expect(profileTarget(base({ engine: "iceberg", host: "", port: 0, iceberg: null }))).toBe("");
  });
});

describe("machinePaths", () => {
  it("is empty when the connection uses no local file", () => {
    expect(machinePaths(base())).toEqual([]);
  });

  it("lists the CA file and the SSH key once each", () => {
    const p = base({
      tls: { mode: "verifyFull", caCertPath: "/certs/ca.pem", useRdsBundle: false },
      tunnel: { kind: "ssh", host: "bastion", port: 22, username: "j", auth: { kind: "privateKey", path: "/home/me/.ssh/id" }, knownHostFingerprint: null },
    });
    expect(machinePaths(p)).toEqual(["/certs/ca.pem", "/home/me/.ssh/id"]);
  });

  it("ignores SSH agent and password tunnels", () => {
    const p = base({ tunnel: { kind: "ssh", host: "bastion", port: 22, username: "j", auth: { kind: "agent" }, knownHostFingerprint: null } });
    expect(machinePaths(p)).toEqual([]);
  });
});

describe("exportIds", () => {
  const profiles = [base({ id: "a" }), base({ id: "b" }), base({ id: "c" })];
  it("sends null for everything, so Rust reads the whole list itself", () => {
    expect(exportIds(profiles, new Set(["a", "b", "c"]))).toBeNull();
  });
  it("sends the chosen ids in list order, ignoring ids that no longer exist", () => {
    expect(exportIds(profiles, new Set(["c", "a", "gone"]))).toEqual(["a", "c"]);
    expect(exportIds(profiles, new Set())).toEqual([]);
  });
});
