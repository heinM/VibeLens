import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROFILES_KEY } from "../../../hooks/useProfiles";
import type { WorkspaceTab } from "../../../store/useWorkspaceStore";
import { sanitizePersisted, toPersisted } from "../../../store/workspacePersist";
import { CompareTab, compareKey, type SideChoice } from "../CompareTab";
import { compareSchemas, type Comparison } from "../pgSchemaCompare";
import { MASKED, col, con, en, fn, idx, snap, tbl, view } from "./fixtures";

const source: SideChoice = { profileId: "dev", database: "shop", schema: "sales" };
const target: SideChoice = { profileId: "prod", database: null, schema: "sales" };
const tab: WorkspaceTab = { id: "t", kind: "compare", title: "Compare: sales", profileId: "dev", database: "shop", valkeyDb: 0, path: null, contents: "", dirty: false, selectedText: null, objectRef: { schema: "sales", name: "sales" } };

function renderTab(cmp: Comparison | null, to: SideChoice | null = target) {
  const qc = new QueryClient();
  qc.setQueryData(PROFILES_KEY, [
    { id: "dev", name: "Shop (dev)", engine: "postgres", environment: "dev", pg: {} },
    { id: "prod", name: "Shop (live)", engine: "postgres", environment: "prod", pg: {} },
    { id: "cache", name: "Cache", engine: "valkey", environment: "dev" },
  ]);
  if (cmp && to) qc.setQueryData(compareKey(source, to), cmp);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <CompareTab tab={tab} active={false} initialTarget={to ?? undefined} />
    </QueryClientProvider>,
  );
}

const comparison = (): Comparison =>
  compareSchemas(
    snap("sales", {
      tables: [tbl("orders", { trigger_count: "1" }), tbl("same"), tbl("secret")],
      columns: [col("orders", "id", "bigint"), col("orders", "note", "character varying(20)"), col("orders", "added", "text"), col("same", "id", "integer"), col("secret", "id", "integer", { default_expr: MASKED })],
      constraints: [con("orders", "orders_pkey", "p", "PRIMARY KEY (id)")],
      indexes: [idx("orders", "orders_note_idx", "CREATE INDEX orders_note_idx ON sales.orders USING btree (note)")],
      views: [view("v_new", " SELECT id FROM sales.orders", "id bigint")],
      routines: [fn("total", "a integer", "integer", "CREATE OR REPLACE FUNCTION sales.total(a integer)\n RETURNS integer\n LANGUAGE sql\nBEGIN ATOMIC\n SELECT a;\nEND")],
      enums: en("mood", "sad", "ok"),
    }),
    snap("sales", {
      tables: [tbl("orders"), tbl("same"), tbl("old"), tbl("secret")],
      columns: [col("orders", "id", "integer"), col("orders", "note", "text"), col("orders", "legacy", "text"), col("same", "id", "integer"), col("old", "id", "integer"), col("secret", "id", "integer")],
      enums: en("mood", "sad"),
    }),
  );

describe("Compare schemas tab", () => {
  it("offers PostgreSQL connections for both sides and says what is not compared, before anything is read", () => {
    const html = renderTab(null, null);
    expect(html).toContain("Compare schemas");
    expect(html).toContain('aria-label="Source connection"');
    expect(html).toContain('aria-label="Target schema"');
    expect(html).toContain("Shop (dev) (dev)");
    expect(html).toContain("Shop (live) (prod)");
    expect(html).not.toContain("Cache");
    expect(html).toContain("Nothing compared yet");
    for (const gap of ["privileges (GRANT) and owners", "comments", "triggers and rules", "row-level security policies", "partitions and their bounds", "extensions", "table data"]) expect(html).toContain(gap);
    // The Compare button waits for a complete target.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Compare<\/button>/);
    expect(html).not.toContain("Review and run on target");
  });

  it("shows each difference by object, with destructive ones marked and unticked", () => {
    const html = renderTab(comparison());
    expect(html).toContain("6 objects differ.");
    expect(html).toContain("1 identical object is hidden.");
    expect(html).toContain("Tables · 3 differences, 1 identical");
    expect(html).not.toContain("Identical: same");
    for (const status of ["only in source", "only in target", "different", "could not be read"]) expect(html).toContain(`>${status}</span>`);
    // Safe changes are ticked, destructive ones are not, and what has no SQL cannot be ticked.
    const box = (title: string) => new RegExp(`<input type="checkbox"[^>]*aria-label="Include in the script: ${title}"[^>]*>`).exec(html)?.[0] ?? "";
    expect(box("Add column added")).toContain('checked=""');
    expect(box("Column id: type")).toContain('checked=""');
    expect(box("Add primary key orders_pkey")).toContain('checked=""');
    expect(box("Drop column legacy")).not.toContain("checked");
    expect(box("Column note: type")).not.toContain("checked");
    expect(box("Drop the table")).not.toContain("checked");
    expect(box("Create the function")).toContain('disabled=""');
    expect(html.match(/>destructive<\/span>/g)).toHaveLength(3);
    expect(html).toContain("no SQL written");
    // Old and new side by side, and the statement.
    expect(html).toContain("Target now");
    expect(html).toContain("character varying(20)");
    expect(html).toContain("ALTER TABLE &quot;sales&quot;.&quot;orders&quot; ADD COLUMN &quot;added&quot; text;");
    // What the comparison does not cover is flagged on the table that has it.
    expect(html).toContain("The source table has 1 trigger. Triggers are not compared and not created.");
    expect(html).toContain("did not arrive as plain text");
    expect(html).toContain("Source tables with triggers, which are not compared and not created: orders.");
    // The script counts only what is ticked, and names where it would run.
    expect(html).toContain("6 statements for the target");
    expect(html).not.toContain(">3 destructive<");
    expect(html).toContain("runs on Shop (live)");
    expect(html).toContain("Copy SQL");
    expect(html).toContain("Open in SQL tab");
    expect(html).toContain("Review and run on target…");
  });

  it("says when nothing differs, and when source and target are the same schema", () => {
    const same = snap("sales", { tables: [tbl("t")], columns: [col("t", "id", "integer")] });
    const html = renderTab(compareSchemas(same, same));
    expect(html).toContain("No differences found in what was compared.");
    expect(html).toContain("1 identical object is hidden.");
    expect(html).not.toContain("Review and run on target");
    expect(renderTab(null, source)).toContain("Source and target are the same schema.");
  });

  it("shows the warnings of a comparison that could not read everything", () => {
    const cut = compareSchemas(snap("sales", { path: [{ path_list: "sales\npublic" }] }), { ...snap("sales", {}), skipped: new Set(["table"] as const), warnings: ["Schema sales has more than 40,000 columns; they were not read to the end."] });
    const html = renderTab(cut);
    expect(html).toContain("Target: Schema sales has more than 40,000 columns");
    expect(html).toContain("Tables were not compared");
    expect(html).toContain("The search_path of the two connections does not line up (source: sales, public; target: public).");
  });

  it("is restored as a tab, with the source it was opened from", () => {
    const restored = sanitizePersisted(JSON.parse(JSON.stringify(toPersisted([tab], "t"))));
    expect(restored.tabs[0]).toMatchObject({ kind: "compare", objectRef: { schema: "sales", name: "sales" } });
  });
});
