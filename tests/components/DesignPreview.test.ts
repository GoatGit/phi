import { expect, it } from "vitest";
import {
  renderSnapshot,
  sampleElement,
} from "@/components/plugins/visual/design";

it("keeps local styles and structure without executable or remote content", () => {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  try {
    const doc = iframe.contentDocument!;
    renderSnapshot(
      doc,
      `<style>button{padding:9px;background:url(https://example.invalid)}</style>
    <main><button></button><button id="sensitive" onclick="bad()" style="color:red;background:url(x)">private</button>
    <form><input value="password"></form><img src="x"><script>bad()</script></main>`,
    );
    expect(doc.querySelector("script,input,form,img,[onclick]")).toBeNull();
    expect(doc.body.innerHTML).not.toContain("url(");
    expect(doc.body.innerHTML).toContain("padding:9px");
    const result = sampleElement(doc.querySelectorAll("button")[1]);
    expect(result).toContain(
      "body > main:nth-of-type(1) > button:nth-of-type(2)",
    );
    expect(result).not.toMatch(/sensitive|private|password/);
  } finally {
    iframe.remove();
  }
});

it("rejects empty or excessively nested previews", () => {
  const doc = document.implementation.createHTMLDocument();
  expect(() => renderSnapshot(doc, "<script>bad()</script>")).toThrow(
    "empty-snapshot",
  );
  expect(() => renderSnapshot(doc, "<div>".repeat(90))).toThrow(
    "snapshot-too-complex",
  );
});
