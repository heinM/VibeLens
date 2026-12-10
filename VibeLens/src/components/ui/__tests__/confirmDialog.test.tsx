import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmDialog, typedMatches } from "..";

describe("ConfirmDialog with a typed confirmation", () => {
  const html = renderToStaticMarkup(
    <ConfirmDialog open title="Confirm" body="Really?" confirmText="Run anyway" requireTyping="Orders Prod" danger onConfirm={() => undefined} onCancel={() => undefined} />,
  );

  it("starts with the confirm button disabled, so a click cannot silently do nothing", () => {
    const button = html.match(/<button[^>]*>Run anyway<\/button>/)?.[0] ?? "";
    expect(button).toContain(' disabled=""');
  });

  it("shows the name as written, outside any capitalised label", () => {
    const name = html.match(/<span[^>]*>Orders Prod<\/span>/)?.[0] ?? "";
    expect(name).not.toBe("");
    expect(name).not.toContain("uppercase");
  });

  it("leaves the button enabled when nothing has to be typed", () => {
    const plain = renderToStaticMarkup(<ConfirmDialog open title="Confirm" body="Really?" confirmText="Run anyway" onConfirm={() => undefined} onCancel={() => undefined} />);
    expect(plain.match(/<button[^>]*>Run anyway<\/button>/)?.[0]).not.toContain(' disabled=""');
  });

  it("ignores case and stray spaces, nothing else", () => {
    expect(typedMatches("  ORDERS   prod ", "Orders Prod")).toBe(true);
    expect(typedMatches("Orders-Prod", "Orders Prod")).toBe(false);
    expect(typedMatches("", "Orders Prod")).toBe(false);
  });
});
