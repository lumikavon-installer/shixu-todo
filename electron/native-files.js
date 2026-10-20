const fs = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");

function readFileGuarded(file, limit) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isFile()) throw new Error(`${path.basename(file)} 必须为普通文件，不能是链接或文件夹`);
  if (stat.size > limit) throw new Error(`${path.basename(file)} 超过文件大小限制`);
  const buffer = fs.readFileSync(file);
  if (buffer.length > limit) throw new Error(`${path.basename(file)} 超过文件大小限制`);
  return buffer;
}

function decodeUtf8(buffer) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { throw new Error("文件必须是有效的 UTF-8 文本"); }
}

function atomicWrite(file, data, { mode = 0o600 } = {}) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error(`不能替换非普通文件 ${path.basename(file)}`);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = path.join(path.dirname(file), `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx", mode });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

module.exports = { readFileGuarded, decodeUtf8, atomicWrite };
