const { decodeUtf8 } = require("./native-files.js");
const MAX_STATE_BYTES = 5 * 1024 * 1024;

function createStateCodec(model) {
  if (typeof model.normalizeState !== "function" || typeof model.parseState !== "function") {
    throw new Error("共享任务校验器不可用");
  }
  function parseBuffer(buffer) {
    if (buffer.length > MAX_STATE_BYTES) throw new Error("任务数据超过 5 MiB 大小限制");
    const text = decodeUtf8(buffer);
    let version;
    try { version = JSON.parse(text)?.version; } catch { throw new Error("任务 JSON 格式无效"); }
    if (version !== 1 && version !== 2) throw new Error(`不支持的任务数据版本 ${version}，当前支持版本 1 / 2`);
    return model.parseState(text);
  }
  function normalizeInput(input) {
    const raw = JSON.stringify(input);
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_STATE_BYTES) {
      throw new Error("任务数据超过 5 MiB 大小限制或格式无效");
    }
    const state = model.normalizeState(input);
    if (Buffer.byteLength(JSON.stringify(state), "utf8") > MAX_STATE_BYTES) throw new Error("任务数据超过 5 MiB 大小限制");
    return state;
  }
  return { parseBuffer, normalizeInput, makeEmpty: () => normalizeInput(model.makeEmpty()) };
}

module.exports = { MAX_STATE_BYTES, createStateCodec };
