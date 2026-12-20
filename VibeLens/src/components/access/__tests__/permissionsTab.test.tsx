import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROFILES_KEY } from "../../../hooks/useProfiles";
import type { WorkspaceTab } from "../../../store/useWorkspaceStore";
import type { AccessOverview, Principal } from "../accessModel";
import { BulkDialog, ContainedSection, PermissionsTab } from "../PermissionsTab";
import { PUBLIC_OID, objectKey, type Contained, type ObjectAcl, type PgObject } from "../pgObjectAccess";

const principal = (over: Partial<Principal>): Principal => ({ id: "app", name: "app", host: null, kind: "user", canLogin: true, superuser: false, attrs: {}, connLimit: null, validUntil: null, system: false, notes: [], ref: "16384", ...over });
const noop = () => undefined;
const schema: PgObject = { kind: "schema", schema: "", name: "sales", args: null };
const orders: PgObject = { kind: "table", schema: "sales", name: "orders", args: null };
const total: PgObject = { kind: "function", schema: "sales", name: "total", args: "a integer" };
const roles = [principal({ id: "postgres", name: "postgres", ref: "10", superuser: true }), principal({ id: "readers", name: "readers", kind: "role", canLogin: false, ref: "16385" }), principal({ id: "pg_monitor", name: "pg_monitor", kind: "role", ref: "3373", system: true })];

function renderTab(obj: PgObject, acl: ObjectAcl, contained: Contained[] = []) {
  const qc = new QueryClient();
  const tab: WorkspaceTab = { id: "t", kind: "permissions", title: "Permissions", profileId: "p1", database: "shop", valkeyDb: 0, path: null, contents: "", dirty: false, selectedText: null, objectRef: { schema: obj.schema, name: obj.name, kind: obj.kind, signature: obj.args } };
  qc.setQueryData(PROFILES_KEY, [{ id: "p1", name: "Shop (dev)", engine: "postgres", environment: "dev", pg: {} }]);
  const base = ["access", "p1", "shop"];
  const overview: AccessOverview = { me: "postgres", canManage: true, principals: roles, memberships: [], warnings: [] };
  qc.setQueryData([...base, "overview"], overview);
  qc.setQueryData([...base, "object", objectKey(obj), "acl"], acl);
  qc.setQueryData([...base, "object", objectKey(obj), "contained"], { objects: contained, truncated: false, warnings: [] });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <PermissionsTab tab={tab} active />
    </QueryClientProvider>,
  );
}

describe("Permissions tab", () => {
  it("shows the grid of roles against privileges, the owner, and what was granted by someone else", () => {
    const acl: ObjectAcl = {
      found: true,
      ownerOid: "10",
      isDefault: false,
      versionNum: 170011,
      columnAcls: 1,
      held: new Map([
        [PUBLIC_OID, new Map([["SELECT", false]])],
        ["16385", new Map([["SELECT", true], ["INSERT", false]])],
        ["99999", new Map([["DELETE", false]])],
      ]),
      grantors: new Map([["16385", ["16384"]]]),
      warnings: [],
    };
    const html = renderTab(orders, acl);
    expect(html).toContain("sales.orders");
    expect(html).toContain("owner postgres");
    for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"]) expect(html).toContain(`>${p}</th>`);
    expect(html).toContain('aria-label="SELECT for PUBLIC: granted"');
    expect(html).toContain('aria-label="SELECT for readers: granted, and may grant it on"');
    expect(html).toContain('aria-label="UPDATE for readers: not granted"');
    // A role whose name could not be read is shown by number and cannot be changed.
    expect(html).toContain("role #99999");
    expect(html).toContain("via role #16384");
    expect(html).toContain("1 column has privileges of its own");
    // A table contains nothing to list.
    expect(html).not.toContain("Grant on selected");
  });

  it("says when the list is PostgreSQL's default, and lists what a schema contains", () => {
    const acl: ObjectAcl = { found: true, ownerOid: "10", isDefault: true, versionNum: 160004, columnAcls: 0, held: new Map([["10", new Map([["USAGE", false], ["CREATE", false]])]]), grantors: new Map(), warnings: [] };
    const html = renderTab(schema, acl, [
      { object: orders, ownerOid: "10" },
      { object: total, ownerOid: "16385" },
    ]);
    expect(html).toContain("built-in defaults");
    expect(html).toContain("Objects in this schema");
    expect(html).toContain("0 of 2 selected");
    expect(html).toContain("total(a integer)");
    expect(html).toContain(">readers</span>");
    expect(html).not.toContain(">MAINTAIN</th>");
  });

  it("shows what the privileges read could not make out, next to the grants it could", () => {
    const warning = "2 grants were left out because they could not be read as text. Use a SQL tab to see them.";
    const html = renderTab(orders, { found: true, ownerOid: null, isDefault: false, versionNum: null, columnAcls: 0, held: new Map([["16385", new Map([["SELECT", false]])]]), grantors: new Map(), warnings: [warning] });
    expect(html).toContain(warning);
    expect(html).toContain('aria-label="SELECT for readers: granted"');
    // No version was read: MAINTAIN is not offered.
    expect(html).not.toContain(">MAINTAIN</th>");
  });

  it("says when the object is gone", () => {
    const html = renderTab(orders, { found: false, ownerOid: null, isDefault: false, versionNum: null, columnAcls: 0, held: new Map(), grantors: new Map(), warnings: [] });
    expect(html).toContain("was not found in database shop");
    expect(html).not.toContain("Who may do what");
  });

  it("offers each kind of contained object its own privileges when granting on a selection", () => {
    const html = renderToStaticMarkup(<BulkDialog action="grant" parent={schema} objects={[orders, total]} roles={roles} me="postgres" versionNum={170011} onSubmit={noop} onClose={noop} />);
    expect(html).toContain("Grant on 2 objects in sales");
    expect(html).toContain("Tables and views (1)");
    expect(html).toContain("Functions and procedures (1)");
    expect(html).toContain("MAINTAIN");
    expect(html).toContain("Also grant USAGE on schema sales");
    expect(html).toContain("Also for objects created later");
    expect(html).toContain("PUBLIC");
    // Built-in roles are not offered as grantees of a bulk change.
    expect(html).not.toContain("pg_monitor");
    const revoke = renderToStaticMarkup(<BulkDialog action="revoke" parent={{ kind: "database", schema: "", name: "shop", args: null }} objects={[schema]} roles={roles} me={null} versionNum={null} onSubmit={noop} onClose={noop} />);
    expect(revoke).toContain("Also revoke CONNECT on database shop");
    expect(revoke).not.toContain("With grant option");
  });

  it("explains that a schema privilege does not reach its objects", () => {
    const html = renderToStaticMarkup(<ContainedSection title="Objects in this schema" parent={schema} loading={false} error={null} objects={[]} warnings={["cut"]} ownerLabel={() => ""} onOpen={noop} onBulk={noop} />);
    expect(html).toContain("does not reach the objects in it");
    expect(html).toContain("Nothing here.");
    expect(html).toContain("cut");
  });
});
