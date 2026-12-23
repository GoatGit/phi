import { describe, expect, it } from "vitest";
import {
  extractFilePathLinks,
  uniqueAttachmentFilename,
} from "@/lib/filePathLinks";

describe("extractFilePathLinks (I-021)", () => {
  it("extracts paths cleanly inside CJK full-width brackets and punctuation", () => {
    const sample =
      "请检查【src/main.rs:42】、以及（src/components/App.tsx:12:5），还有「crates/core/lib.rs」。";
    const hits = extractFilePathLinks(sample);
    expect(hits.map((h) => h.raw)).toEqual([
      "src/main.rs:42",
      "src/components/App.tsx:12:5",
      "crates/core/lib.rs",
    ]);
    expect(hits[0]).toMatchObject({ path: "src/main.rs", line: 42 });
    expect(hits[1]).toMatchObject({
      path: "src/components/App.tsx",
      line: 12,
      column: 5,
    });
  });

  it("handles plain whitespace boundaries and empty input", () => {
    expect(extractFilePathLinks("")).toEqual([]);
    expect(extractFilePathLinks("error at ./src/net/client.rs:9 done")).toEqual(
      [
        expect.objectContaining({
          path: "./src/net/client.rs",
          line: 9,
          raw: "./src/net/client.rs:9",
        }),
      ],
    );
  });
});

describe("uniqueAttachmentFilename (I-059)", () => {
  it("produces unique timestamped names with sanitized prefix and extension", () => {
    const a = uniqueAttachmentFilename("screen shot!", ".PNG", 1700000000000);
    const b = uniqueAttachmentFilename("screen shot!", ".PNG", 1700000000000);
    expect(a).toMatch(/^screenshot-1700000000000-[a-f0-9]+\.png$/);
    expect(b).toMatch(/^screenshot-1700000000000-[a-f0-9]+\.png$/);
    expect(a).not.toBe(b);
  });
});
