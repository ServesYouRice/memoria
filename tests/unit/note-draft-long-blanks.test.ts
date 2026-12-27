import { describe, expect, it } from "vitest";
import { buildNoteDocument, parseNoteDraft } from "@/lib/uploads/note-draft";

const build = (text: string) => {
  const draft = parseNoteDraft(text, "Fallback");
  buildNoteDocument({
    draft,
    originalUrl: "/api/v1/upload/file.png",
    originalLabel: "file.png",
    emptyBody: "Nothing readable",
  });
  return draft;
};

describe("note clean-up on long runs of blanks", () => {
  const blanks = " ".repeat(500_000);

  it.each([
    ["in the title", `Shopping${blanks}list\nmilk`],
    ["in the body", `Shopping list\nmilk${blanks}eggs`],
    ["as empty lines", `${"\n".repeat(500_000)}Shopping list\nmilk`],
  ])("stays quick %s", (_name, text) => {
    const started = performance.now();
    const draft = build(text);
    // Linear work takes milliseconds; the old expressions took minutes.
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(draft.title).toBe("Shopping list");
    expect(draft.body).toMatch(/^milk/);
  });

  it("still trims marks and blanks around the title", () => {
    expect(parseNoteDraft('## Title: **"Trip plan"** \nx', "F").title).toBe(
      "Trip plan",
    );
    expect(parseNoteDraft(" \n\t\n", "Fallback")).toEqual({
      title: "Fallback",
      body: "",
    });
  });
});
