import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImportDialog } from "../ImportDialog";

describe("ImportDialog", () => {
  // It is opened from the sidebar in a root of its own, so it must render without any provider.
  it("starts at the file step and cannot go on before a file is read", () => {
    const html = renderToStaticMarkup(<ImportDialog target={{ profileId: "p", database: null, schema: "public" }} onClose={() => undefined} />);
    expect(html).toContain("Import CSV or Parquet into a table");
    expect(html).toContain("Choose file…");
    const next = html.match(/<button[^>]*>Next: choose the table<\/button>/)?.[0] ?? "";
    expect(next).toContain(' disabled=""');
  });
});
