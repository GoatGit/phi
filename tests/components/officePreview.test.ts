import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  detectPreviewCategory,
  isBinaryPreviewCategory,
  parseDelimitedTable,
  parseOfficePreview,
} from "@/components/workspace/officePreview";

describe("officePreview", () => {
  it("detects preview categories across common formats", () => {
    expect(detectPreviewCategory("report.md")).toBe("markdown");
    expect(detectPreviewCategory("index.html")).toBe("html");
    expect(detectPreviewCategory("data.csv")).toBe("csv");
    expect(detectPreviewCategory("data.tsv")).toBe("tsv");
    expect(detectPreviewCategory("config.json")).toBe("json");
    expect(detectPreviewCategory("doc.docx")).toBe("office-docx");
    expect(detectPreviewCategory("sheet.xlsx")).toBe("office-xlsx");
    expect(detectPreviewCategory("deck.pptx")).toBe("office-pptx");
    expect(detectPreviewCategory("paper.pdf")).toBe("pdf");
    expect(detectPreviewCategory("photo.png")).toBe("image");
    expect(detectPreviewCategory("track.mp3")).toBe("audio");
    expect(detectPreviewCategory("clip.mp4")).toBe("video");
    expect(detectPreviewCategory("script.py")).toBe("text");
    expect(isBinaryPreviewCategory("office-docx")).toBe(true);
    expect(isBinaryPreviewCategory("pdf")).toBe(true);
    expect(isBinaryPreviewCategory("markdown")).toBe(false);
  });

  it("parses CSV with quoted commas and escaped quotes", () => {
    const { rows, truncated } = parseDelimitedTable(
      'Name,Note\n"Alice","Hello, ""World"""\nBob,Plain',
      ",",
    );
    expect(truncated).toBe(false);
    expect(rows).toEqual([
      ["Name", "Note"],
      ["Alice", 'Hello, "World"'],
      ["Bob", "Plain"],
    ]);
  });

  it("parses DOCX paragraphs and tables via fflate", () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>
          <w:p><w:r><w:t>正文内容</w:t></w:r></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body>
      </w:document>`;
    const bytes = zipSync({ "word/document.xml": strToU8(docXml) });
    const parsed = parseOfficePreview(bytes, "docx");
    expect(parsed.sections[0].blocks).toHaveLength(3);
    expect(parsed.sections[0].blocks[0]).toEqual({
      kind: "paragraph",
      text: "标题",
      heading: true,
    });
    expect(parsed.text).toContain("正文内容");
    expect(parsed.text).toContain("列A");
  });

  it("parses XLSX sheets and sharedStrings", () => {
    const wb = `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="汇总" r:id="rId1"/></sheets></workbook>`;
    const rels = `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
    const ss = `<?xml version="1.0"?><sst><si><t>产品</t></si><si><t>PHI</t></si></sst>`;
    const s1 = `<?xml version="1.0"?><worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>`;
    const bytes = zipSync({
      "xl/workbook.xml": strToU8(wb),
      "xl/_rels/workbook.xml.rels": strToU8(rels),
      "xl/sharedStrings.xml": strToU8(ss),
      "xl/worksheets/sheet1.xml": strToU8(s1),
    });
    const parsed = parseOfficePreview(bytes, "xlsx");
    expect(parsed.sections[0].title).toBe("汇总");
    expect(parsed.sections[0].blocks[0]).toEqual({
      kind: "table",
      rows: [["产品", "PHI"]],
    });
  });

  it("parses PPTX slides in order", () => {
    const s1 = `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const s2 = `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const bytes = zipSync({
      "ppt/slides/slide2.xml": strToU8(s2),
      "ppt/slides/slide1.xml": strToU8(s1),
    });
    const parsed = parseOfficePreview(bytes, "pptx");
    expect(parsed.sections.map((s) => s.title)).toEqual(["第 1 页", "第 2 页"]);
    expect(parsed.text).toContain("第一页");
    expect(parsed.text).toContain("第二页");
  });

  it("rejects non-ZIP bytes safely", () => {
    expect(() =>
      parseOfficePreview(new Uint8Array([1, 2, 3, 4]), "docx"),
    ).toThrow();
  });
});
