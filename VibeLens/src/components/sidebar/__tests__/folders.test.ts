import { describe, expect, it } from "vitest";
import type { ConnectionProfile, Environment } from "../../../ipc/types";
import { checkFolderName, folderNames, folderOf, layoutConnections, MAX_FOLDER_CHARS } from "../folders";

const p = (id: string, environment: Environment, folder?: string | null) => ({ id, name: id, environment, folder }) as ConnectionProfile;

describe("folderOf", () => {
  it("treats absent, null and blank as no folder", () => {
    expect(folderOf(p("a", "dev"))).toBeNull();
    expect(folderOf(p("a", "dev", null))).toBeNull();
    expect(folderOf(p("a", "dev", "  "))).toBeNull();
    expect(folderOf(p("a", "dev", "Team"))).toBe("Team");
  });
});

describe("checkFolderName", () => {
  it("trims and collapses spaces", () => {
    expect(checkFolderName("  Team   A ")).toEqual({ name: "Team A", error: null });
  });
  it("refuses blank and over-long names", () => {
    expect(checkFolderName("   ").error).toMatch(/Type a folder name/);
    expect(checkFolderName("x".repeat(MAX_FOLDER_CHARS)).error).toBeNull();
    expect(checkFolderName("x".repeat(MAX_FOLDER_CHARS + 1)).error).toMatch(/at most 60/);
  });
});

describe("layoutConnections", () => {
  const all = [p("dev-1", "dev", "Orders"), p("loose-prod", "prod"), p("prod-1", "prod", "Orders"), p("b", "test", "billing"), p("loose-dev", "dev", null)];

  it("lists folders by name, ignoring case, then the unfiled connections in list order", () => {
    const l = layoutConnections(all, false);
    expect(l.folders.map((f) => f.name)).toEqual(["billing", "Orders"]);
    expect(l.folders[1].items.map((x) => x.id)).toEqual(["dev-1", "prod-1"]);
    expect(l.unfiled.map((x) => x.id)).toEqual(["loose-prod", "loose-dev"]);
    expect(folderNames(all)).toEqual(["billing", "Orders"]);
  });

  it("puts production first inside a folder when grouping by environment", () => {
    const l = layoutConnections(all, true);
    expect(l.folders[1].items.map((x) => x.id)).toEqual(["prod-1", "dev-1"]);
    // Unfiled connections are left for the caller's environment groups.
    expect(l.unfiled.map((x) => x.id)).toEqual(["loose-prod", "loose-dev"]);
  });

  it("is just the list when nothing is in a folder", () => {
    const l = layoutConnections([p("a", "dev"), p("b", "prod")], true);
    expect(l.folders).toEqual([]);
    expect(l.unfiled.map((x) => x.id)).toEqual(["a", "b"]);
  });
});
