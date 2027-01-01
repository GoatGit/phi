/**
 * 阿里云函数计算 FC 3.0 原生 `nodejs20` HTTP 触发器入口。
 * 直接复用 `index.mjs` 中的 `createVoiceServer()` 请求处理逻辑。
 * 兼容：
 * - FC 3.0 事件对象 `(event, context)` -> 返回 `{ statusCode, headers, body }`
 * - FC HTTP 对象 `(req, resp, context)` -> 调用 `resp.setStatusCode/setHeader/send`
 */
let listenerPromise = null;

async function getListener() {
  if (!listenerPromise) {
    listenerPromise = import("./index.mjs").then((mod) => {
      const server = mod.createVoiceServer();
      return (req, res) => server.emit("request", req, res);
    });
  }
  return listenerPromise;
}

function invokeListener(listener, { method, url, headers, bodyBuf, remoteAddress }) {
  return new Promise((resolve) => {
    const chunks = [];
    const mockRes = {
      statusCode: 200,
      headers: {},
      writeHead(status, h = {}) {
        this.statusCode = status;
        Object.assign(this.headers, h);
      },
      setHeader(k, v) {
        this.headers[k] = v;
      },
      write(data) {
        if (data !== undefined && data !== null) {
          chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        }
        return true;
      },
      end(data) {
        if (data !== undefined && data !== null) {
          chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        }
        resolve({
          statusCode: this.statusCode,
          headers: this.headers,
          body: Buffer.concat(chunks),
        });
      },
    };
    const mockReq = {
      method: method || "GET",
      url: url || "/",
      headers: Object.fromEntries(
        Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      socket: { remoteAddress: remoteAddress || "unknown" },
      on(event, cb) {
        if (event === "data" && bodyBuf.length) cb(bodyBuf);
        if (event === "end") cb();
        return this;
      },
      destroy() {},
    };
    listener(mockReq, mockRes);
  });
}

exports.handler = async (event, resp) => {
  const listener = await getListener();

  // FC 3.0 HTTP 触发器（event 是 Buffer/string JSON）
  if (Buffer.isBuffer(event) || typeof event === "string") {
    const parsed = JSON.parse(Buffer.isBuffer(event) ? event.toString("utf8") : event);
    const http = parsed?.requestContext?.http || {};
    const method = http.method || parsed.httpMethod || "GET";
    const path = parsed.rawPath || http.path || "/";
    const qs = parsed.rawQueryString ? `?${parsed.rawQueryString}` : "";
    const bodyBuf = parsed.body
      ? Buffer.from(parsed.body, parsed.isBase64Encoded ? "base64" : "utf8")
      : Buffer.alloc(0);
    const result = await invokeListener(listener, {
      method,
      url: `${path}${qs}`,
      headers: parsed.headers || {},
      bodyBuf,
      remoteAddress: http.sourceIp || "unknown",
    });
    return {
      statusCode: result.statusCode,
      headers: result.headers,
      isBase64Encoded: false,
      body: result.body.toString("utf8"),
    };
  }

  // FC 2.0 兼容 (req, resp)
  const bodyBuf = Buffer.isBuffer(event?.body)
    ? event.body
    : event?.body
      ? Buffer.from(event.body)
      : Buffer.alloc(0);
  const result = await invokeListener(listener, {
    method: event?.method || "GET",
    url: event?.url || event?.path || "/",
    headers: event?.headers || {},
    bodyBuf,
    remoteAddress: event?.clientIP || "unknown",
  });
  if (resp && typeof resp.setStatusCode === "function") {
    resp.setStatusCode(result.statusCode);
  }
  if (resp && typeof resp.setHeader === "function") {
    for (const [k, v] of Object.entries(result.headers)) {
      resp.setHeader(k, String(v));
    }
  }
  if (resp && typeof resp.send === "function") {
    resp.send(result.body);
  }
  return undefined;
};
