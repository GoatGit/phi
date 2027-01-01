import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

test(
  "dynamic DOM picking, origin isolation, resizing and interaction",
  { timeout: 90000 },
  async (t) => {
    let leaks = 0,
      writes = 0;
    async function serve(fn) {
      const server = createServer(fn);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(() => server.close());
      return "http://127.0.0.1:" + server.address().port;
    }
    const other = await serve((req, res) => {
      leaks++;
      res.end("blocked");
    });
    const address = await serve((req, res) => {
      if (req.method !== "GET") writes++;
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: other });
        res.end();
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<body style="margin:0"><img style="position:absolute;left:300px" src="${other}/x"><script>
      document.body.insertAdjacentHTML("afterbegin",'<button style="width:200px;height:80px;padding:13px">private text</button>');
      document.querySelector("button").onclick=e=>{e.target.style.padding="23px";};
      fetch("/redirect").catch(()=>{});fetch("/mutate",{method:"POST"}).catch(()=>{});
      </script></body>`);
    });
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./design-browser.mjs", import.meta.url))],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    t.after(() => child.stdin.end());
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    async function send(op, data = {}) {
      child.stdin.write(JSON.stringify({ op, ...data }) + "\n");
      const result = JSON.parse((await lines.next()).value);
      assert.ok(!result.error, result.error);
      return result;
    }
    const frame = await send("start", { address, width: 390 });
    assert.equal(frame.width, 390);
    assert.ok(frame.image.startsWith("/9j/"));
    const pos = { x: 45, y: 40 };
    const first = await send("pick", pos);
    assert.equal(first.sample.styles[6], "13px");
    assert.doesNotMatch(JSON.stringify(first), /private/);
    await send("click", pos);
    assert.equal((await send("pick", pos)).sample.styles[6], "23px");
    assert.equal((await send("resize", { width: 768 })).width, 768);
    await send("reload");
    assert.equal((await send("pick", pos)).sample.styles[6], "13px");
    const missing = await send("resize", { width: 390 });
    assert.equal(missing.width, 390);
    assert.equal((await send("recheck")).rechecked, null);
    assert.equal(leaks, 0);
    assert.equal(writes, 0);
  },
);

test(
  "20 layouts: pick, change CSS, reload, verify and isolate a second session",
  { timeout: 120000 },
  async (t) => {
    const layouts = [
      "header",
      "main",
      "section",
      "nav",
      "footer",
      "aside",
      "div",
      "article",
      "form",
      "blockquote",
      "figure",
      "ul",
      "ol",
      "dl",
      "p",
      "pre",
      "label",
      "address",
      "details open",
      "fieldset",
    ];
    let revised = false;
    const server = createServer((req, res) => {
      const i = Number(req.url.slice(1));
      if (!Number.isInteger(i) || !layouts[i]) {
        res.writeHead(404).end();
        return;
      }
      const tag = layouts[i];
      res.setHeader("Content-Type", "text/html");
      res.setHeader("Cache-Control", "no-store");
      res.end(`<!doctype html><style>*{margin:0;padding:0;border:0}
      a{display:block;width:60vw;height:100px;padding:${i + 1 + (revised ? 10 : 0)}px}</style>
      <body><${tag}><a href="/${i + 1}">Next</a></${tag.split(" ")[0]}>
      <script>if(!${i} && !${revised} && localStorage.read) document.querySelector("a").style.padding="100px";
      localStorage.read="yes";</script>`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    function session() {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./design-browser.mjs", import.meta.url))],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      t.after(() => child.stdin.end());
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      return async (op, data = {}) => {
        child.stdin.write(JSON.stringify({ op, ...data }) + "\n");
        const result = JSON.parse((await lines.next()).value);
        assert.ok(!result.error, result.error);
        return result;
      };
    }
    const send = session();
    const url = {
      address: "http://127.0.0.1:" + server.address().port + "/0",
      width: 1280,
    };
    await send("start", url);
    const pos = { x: 55, y: 65 };
    for (let i = 0; i < layouts.length; i++) {
      if (i) await send("click", pos);
      const before = (await send("pick", pos)).sample;
      assert.equal(before.styles[6], i + 1 + "px");
      assert.ok(before.path.startsWith(layouts[i].split(" ")[0] + ":"));
      revised = true;
      const updated = await send("recheck");
      assert.ok(updated.image.startsWith("/9j/"));
      const after = updated.rechecked;
      assert.deepEqual(after, (await send("pick", pos)).sample);
      assert.equal(after.path, before.path);
      assert.equal(after.styles[6], i + 11 + "px");
      revised = false;
    }
    const other = session();
    await other("start", url);
    assert.equal((await other("pick", pos)).sample.styles[6], "1px");
  },
);
