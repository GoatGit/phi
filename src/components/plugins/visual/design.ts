/** 固定空文档。用户文件不拼进 srcdoc，外部资源由子文档策略单独禁止。 */
export const previewShell = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>body{background:white;color:#18181b;font-family:system-ui}*{cursor:crosshair!important;animation:none!important;transition:none!important}body *:hover:not(:has(:hover)){outline:2px solid #c2410c!important}</style></head><body></body></html>`;
export const maxHtmlBytes = 1024 * 1024;
const tags = new Set(
  "main header footer nav section article aside div span h1 h2 h3 h4 h5 h6 p br hr ol ul li dl dt dd b strong i em code pre blockquote small a label button table caption thead tbody tfoot tr th td figure figcaption style".split(
    " ",
  ),
);

// 只重建普通选择器和声明。拒绝嵌套、转义和资源函数，CSP 作为第二层保护。
function declarations(text: string) {
  return text
    .split(";")
    .filter(
      (part) =>
        /^[\w\s-]+:\s*[\w\s#%.,()+/-]+$/.test(part.trim()) &&
        !part.includes("/*") &&
        !/(?:url|src|image|image-set|cross-fade|element|paint)\s*\(/i.test(
          part,
        ),
    )
    .join(";");
}

function styles(text: string) {
  if (/[\\@]|\/\*|\{[^}]*\{/.test(text)) return "";
  return Array.from(
    text.matchAll(/([^{}]+)\{([^{}]*)\}/gy),
    ([, selector, body]) =>
      /^[\w\s.#,:>+~-]+$/.test(selector)
        ? selector + "{" + declarations(body) + "}"
        : "",
  ).join("\n");
}

export function renderSnapshot(doc: Document, html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  let count = 0;
  function copy(node: Node, depth: number): Node | null {
    if (++count > 10000 || depth > 80) throw new Error("snapshot-too-complex");
    if (node.nodeType === Node.TEXT_NODE)
      return doc.createTextNode(node.textContent ?? "");
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const source = node as Element;
    if (
      !tags.has(source.localName) ||
      source.namespaceURI !== "http://www.w3.org/1999/xhtml"
    )
      return null;
    const element = doc.createElement(source.localName);
    if (source.localName === "style") {
      element.textContent = styles(source.textContent ?? "");
      return element;
    }
    for (const name of ["class", "id", "style"]) {
      const value = source.getAttribute(name);
      if (value)
        element.setAttribute(
          name,
          name === "style" ? declarations(value) : value,
        );
    }
    for (const child of source.childNodes) {
      const result = copy(child, depth + 1);
      if (result) element.appendChild(result);
    }
    return element;
  }
  const result = doc.createDocumentFragment();
  for (const child of template.content.childNodes) {
    const next = copy(child, 0);
    if (next) result.appendChild(next);
  }
  if (!result.querySelector(":not(style)")) throw new Error("empty-snapshot");
  doc.body.replaceChildren(result);
}

/** 只提取结构和固定样式，避免泄露页面文字、表单值、链接和业务标识。 */
export function sampleElement(element: Element) {
  const doc = element.ownerDocument;
  const parts: string[] = [];
  for (
    let el: Element | null = element;
    el && el !== doc.body;
    el = el.parentElement
  ) {
    let index = 1;
    for (
      let prev = el.previousElementSibling;
      prev;
      prev = prev.previousElementSibling
    )
      if (prev.localName === el.localName) index++;
    parts.unshift(el.localName + ":nth-of-type(" + index + ")");
  }
  const css = doc.defaultView!.getComputedStyle(element);
  const fields = [
    "display",
    "color",
    "background-color",
    "font-size",
    "font-weight",
    "line-height",
    "padding",
    "margin",
    "gap",
    "border-radius",
  ];
  const { width, height } = element.getBoundingClientRect();
  return [
    "body > " + parts.join(" > "),
    Math.round(width) + " × " + Math.round(height) + " px",
    ...fields
      .map((key) => key + ": " + css.getPropertyValue(key))
      .filter((line) => !line.endsWith(": ")),
  ].join("\n");
}
