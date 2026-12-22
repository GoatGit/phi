/**
 * 解析 16-bit/8-bit PCM WAV 时长（秒）。非 WAV 或头不完整时按保守码率估算。
 */
export function estimateAudioDurationSeconds(buffer, mimeType = "") {
  if (buffer && buffer.length >= 44) {
    const riff = buffer.subarray(0, 4).toString("ascii");
    const wave = buffer.subarray(8, 12).toString("ascii");
    if (riff === "RIFF" && wave === "WAVE") {
      let byteRate = 0;
      let dataSize = 0;
      let offset = 12;
      while (offset + 8 <= buffer.length) {
        const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
        const chunkSize = buffer.readUInt32LE(offset + 4);
        const bodyStart = offset + 8;
        if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= buffer.length) {
          byteRate = buffer.readUInt32LE(bodyStart + 8);
        } else if (chunkId === "data") {
          dataSize = Math.min(chunkSize, Math.max(0, buffer.length - bodyStart));
          break;
        }
        offset = bodyStart + chunkSize + (chunkSize % 2);
      }
      if (byteRate > 0 && dataSize > 0) {
        return Math.max(1, Math.ceil(dataSize / byteRate));
      }
    }
  }
  const bytes = buffer ? buffer.length : 0;
  // 非 WAV（webm/opus / m4a）按 ~4 KB/s 保守估算，避免绕过扣费
  const approxBps = mimeType.includes("wav") ? 32000 : 4000;
  return Math.max(1, Math.ceil(bytes / approxBps));
}
