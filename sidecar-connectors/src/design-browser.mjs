// One temporary browser profile per preview. Only pixels and selected layout data cross the pipe.
import { chromium } from "playwright-core";
import { createInterface } from "node:readline";

const widths = [390, 768, 1280];
const height = 780;
let browser, page, origin;
const point = (n, limit) => Number.isInteger(n) && n >= 0 && n < limit;

async function start({ address, width }) {
  const url = new URL(address);
  if (
    !widths.includes(width) ||
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    Number(url.port) < 1024 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("invalid");
  origin = url.origin;
  const options = {
    chromiumSandbox: true,
    headless: true,
    args: [
      "--no-proxy-server",
      "--disable-background-networking",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  };
  for (const channel of ["chrome", "msedge", undefined]) {
    try {
      browser = await chromium.launch({ ...options, channel, timeout: 5000 });
      break;
    } catch {
      /* Try the next installed browser. */
    }
  }
  if (!browser) throw Error("no-browser");
  const ctx = await browser.newContext({
    acceptDownloads: false,
    serviceWorkers: "block",
    permissions: [],
    viewport: { width, height },
    reducedMotion: "reduce",
  });
  await ctx.route("**/*", async (route) => {
    const req = route.request();
    const target = new URL(req.url());
    if (
      target.origin !== origin ||
      target.username ||
      target.password ||
      !["GET", "HEAD"].includes(req.method()) ||
      req.resourceType() === "eventsource"
    ) {
      return route.abort();
    }
    // A redirect must never bypass the origin filter.
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
      try {
        if (response.status() >= 300 && response.status() < 400)
          return await route.abort();
        await route.fulfill({
          response,
          headers: {
            ...response.headers(),
            "content-security-policy":
              "default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'none'; object-src 'none'; form-action 'none'; worker-src 'none'; base-uri 'none'",
          },
        });
      } finally {
        await response.dispose();
      }
    } catch {
      await route.abort().catch(() => {});
    }
  });
  await ctx.routeWebSocket("**/*", (socket) => socket.close());
  page = await ctx.newPage();
  ctx.on("page", (child) => {
    if (child !== page) void child.close().catch(() => {});
  });
  page.setDefaultTimeout(5000);
  page.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));
  const result = await page.goto(address, { waitUntil: "domcontentloaded" });
  if (
    !result?.ok() ||
    !/^text\/html\b/i.test(result.headers()["content-type"] ?? "")
  )
    throw Error("invalid-page");
}

let selection;
async function readSample(x, y, selector) {
  const sample = await page.evaluate(
    ([x, y, selector]) => {
      const element = selector
        ? document.querySelector("body > " + selector)
        : document.elementFromPoint(x, y);
      if (
        !element ||
        element === document.documentElement ||
        element === document.body
      )
        return null;
      const path = [];
      for (
        let node = element;
        node && node !== document.body && path.length < 24;
        node = node.parentElement
      ) {
        let index = 1;
        for (
          let prev = node.previousElementSibling;
          prev;
          prev = prev.previousElementSibling
        )
          if (prev.localName === node.localName) index++;
        path.unshift(node.localName + ":nth-of-type(" + index + ")");
      }
      if (
        selector &&
        (path.join(" > ") !== selector || !element.getClientRects().length)
      )
        return null;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        path: path.join(" > "),
        // Only standard layout tags. Never include attributes, values or text.
        structure: Array.from(element.children).slice(0, 12).map((child) =>
          /^(div|section|article|header|main|nav|footer|aside|ul|ol|li|form|label|input|textarea|button|a|span|img|p|h[1-6]|svg)$/.test(child.localName)
            ? child.localName : "element"),
        rect: [rect.x, rect.y, rect.width, rect.height].map(Math.round),
        styles: [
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
        ].map((key) => style.getPropertyValue(key)),
      };
    },
    [x, y, selector],
  );
  if (
    !sample ||
    !/^[a-z0-9:()> -]{1,2048}$/.test(sample.path) ||
    !Array.isArray(sample.structure) || sample.structure.length > 12 ||
    !sample.structure.every(tag => typeof tag === "string" && /^[a-z1-6]{1,10}$/.test(tag)) ||
    !Array.isArray(sample.rect) ||
    sample.rect.length !== 4 ||
    !sample.rect.every(Number.isSafeInteger) ||
    !Array.isArray(sample.styles) ||
    sample.styles.length !== 10 ||
    !sample.styles.every(
      (value) =>
        typeof value === "string" && /^[\w ().,%/-]{0,100}$/.test(value),
    )
  )
    return null;

  return sample;
}

async function action(input) {
  const { op, x, y, width } = input;
  const previous = selection;
  selection = undefined;
  if (op === "start" && !browser) await start(input);
  else if (!page || new URL(page.url()).origin !== origin)
    throw Error("invalid-page");
  else if (op === "reload" || op === "recheck")
    await page.reload({ waitUntil: "domcontentloaded" });
  else if (op === "resize" && widths.includes(width))
    await page.setViewportSize({ width, height });
  else if (op === "up" || op === "down")
    await page.mouse.wheel(0, op === "up" ? -540 : 540);
  else if (op === "tab" || op === "backTab" || op === "escape")
    await page.keyboard.press({tab: "Tab", backTab: "Shift+Tab", escape: "Escape"}[op]);
  else if (op === "testInput") {
    const field = page.locator('textarea:focus, input:focus:is([type="text"], [type="search"], :not([type]))');
    if (await field.count() !== 1 || !(await field.isEditable())) throw Error("no-element");
    await field.fill("PHI test", {timeout: 1500});
  } else if (op === "capture") {
    /* Capture the current animation frame. */
  } else if (
    ["pick", "click"].includes(op) &&
    point(x, page.viewportSize().width) &&
    point(y, height)
  ) {
    if (op === "click") await page.mouse.click(x, y);
    else {
      const sample = await readSample(x, y, null);
      if (!sample) throw Error("no-element");
      selection = { url: page.url(), path: sample.path };
      return { sample };
    }
  } else throw Error("invalid");
  await page.waitForTimeout(220);
  if (new URL(page.url()).origin !== origin) throw Error("invalid-page");
  const extra = {};
  if (op === "recheck") {
    extra.rechecked = null;
    if (previous && page.url() === previous.url) {
      const updated = await readSample(0, 0, previous.path);
      if (
        updated &&
        updated.path === previous.path &&
        page.url() === previous.url
      ) {
        extra.rechecked = updated;
        selection = previous;
      }
    }
  }
  const image = await page.screenshot({
    type: "jpeg",
    quality: 86,
    animations: "disabled",
    timeout: 4000,
  });
  return { image: image.toString("base64"), ...page.viewportSize(), ...extra };
}

const lines = createInterface({ input: process.stdin, terminal: false });
let timer;
function expire() {
  clearTimeout(timer);
  timer = setTimeout(() => lines.close(), 120000);
  timer.unref();
}
expire();
try {
  for await (const line of lines) {
    expire();
    try {
      console.log(JSON.stringify(await action(JSON.parse(line))));
    } catch (error) {
      console.log(
        JSON.stringify({
          error:
            error.message === "no-element" ? "no-element" : "preview-failed",
        }),
      );
      if (error.message !== "no-element") break;
    }
  }
} finally {
  clearTimeout(timer);
  await browser?.close();
  process.stdin.destroy();
}
