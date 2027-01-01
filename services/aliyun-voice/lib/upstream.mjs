/**
 * 上游 STT 适配层：
 * - `dashscope`（方案 B / 国内杭州 FC）：阿里云百炼（千问 Qwen3-ASR / Paraformer，走 DashScope OpenAI 兼容接口）
 * - `groq`（方案 A / 海外香港 FC）：Groq Whisper (`whisper-large-v3-turbo`)
 */
export async function transcribeUpstream({
  audioBuffer,
  mimeType = "audio/wav",
  filename = "audio.wav",
  language = "",
  env = process.env,
  fetchImpl = fetch,
}) {
  const provider = String(env.UPSTREAM_PROVIDER || "dashscope")
    .trim()
    .toLowerCase();

  if (provider === "groq") {
    const apiKey = String(env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error("missing_upstream_key: GROQ_API_KEY not configured");
    }
    const baseUrl = String(
      env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    ).replace(/\/+$/, "");
    const model = String(env.GROQ_MODEL || "whisper-large-v3-turbo").trim();

    const form = new FormData();
    form.append("model", model);
    form.append("response_format", "json");
    if (language) form.append("language", language);
    form.append(
      "file",
      new Blob([audioBuffer], { type: mimeType || "audio/wav" }),
      filename,
    );

    const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    const textBody = await res.text();
    if (!res.ok) {
      throw new Error(`upstream_error:${res.status}:${textBody.slice(0, 300)}`);
    }
    const data = JSON.parse(textBody);
    return String(data?.text || "").trim();
  }

  // 默认：阿里云百炼 DashScope（国内直连）
  const apiKey = String(env.DASHSCOPE_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("missing_upstream_key: DASHSCOPE_API_KEY not configured");
  }
  const baseUrl = String(
    env.DASHSCOPE_BASE_URL ||
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
  ).replace(/\/+$/, "");
  const model = String(env.DASHSCOPE_MODEL || "qwen3-asr-flash").trim();

  // 百炼千问 ASR 支持 OpenAI chat/completions + input_audio data URL
  if (model.startsWith("qwen")) {
    const format = mimeType.includes("mp4") || mimeType.includes("m4a")
      ? "mp4"
      : mimeType.includes("webm")
        ? "webm"
        : mimeType.includes("mpeg") || mimeType.includes("mp3")
          ? "mp3"
          : "wav";
    const dataUrl = `data:${mimeType || "audio/wav"};base64,${audioBuffer.toString("base64")}`;
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: { data: dataUrl, format },
              },
            ],
          },
        ],
        stream: false,
      }),
    });
    const textBody = await res.text();
    if (!res.ok) {
      throw new Error(`upstream_error:${res.status}:${textBody.slice(0, 300)}`);
    }
    const data = JSON.parse(textBody);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
        .trim();
    }
    return "";
  }

  // 兼容标准 /audio/transcriptions（如 paraformer / sensevoice）
  const form = new FormData();
  form.append("model", model);
  if (language) form.append("language", language);
  form.append(
    "file",
    new Blob([audioBuffer], { type: mimeType || "audio/wav" }),
    filename,
  );
  const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  const textBody = await res.text();
  if (!res.ok) {
    throw new Error(`upstream_error:${res.status}:${textBody.slice(0, 300)}`);
  }
  const data = JSON.parse(textBody);
  return String(data?.text || "").trim();
}
