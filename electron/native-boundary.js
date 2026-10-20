const { pathToFileURL } = require("node:url");

const WINDOW_RADIUS = 22;
function devMode(app, argv = process.argv) {
  return !app.isPackaged && argv.includes("--dev");
}

function allowedRendererURL(value, { isDev, devUrl, rendererPath }) {
  try {
    const url = new URL(value);
    if (isDev) {
      const allowed = new URL(devUrl);
      return ["http:", "https:"].includes(allowed.protocol) &&
        ["127.0.0.1", "localhost", "[::1]"].includes(allowed.hostname) &&
        url.origin === allowed.origin && !url.username && !url.password;
    }
    const expected = pathToFileURL(rendererPath);
    return url.protocol === "file:" && url.hostname === expected.hostname &&
      url.pathname === expected.pathname && !url.search;
  } catch { return false; }
}

function assertTrustedSender(event, window, options) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !allowedRendererURL(event.senderFrame?.url, options)) {
    throw new Error("拒绝非主窗口的桌面调用");
  }
}

// Electron bounds and setShape rectangles both use logical pixels (DIP).
// Retain full middle edges so native dragging/resizing and pointer input work.
function roundedShape(width, height, radius = WINDOW_RADIUS) {
  width = Math.round(width); height = Math.round(height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return [];
  radius = Math.floor(Math.max(0, Math.min(radius, width / 2, height / 2)));
  if (!radius) return [{ x: 0, y: 0, width, height }];
  const rectangles = [];
  for (let y = 0; y < radius; y++) {
    const inset = Math.ceil(radius - Math.sqrt(radius ** 2 - (radius - y - 0.5) ** 2));
    rectangles.push({ x: inset, y, width: width - 2 * inset, height: 1 });
    rectangles.push({ x: inset, y: height - y - 1, width: width - 2 * inset, height: 1 });
  }
  if (height > 2 * radius) rectangles.push({ x: 0, y: radius, width, height: height - 2 * radius });
  return rectangles.filter((rectangle) => rectangle.width > 0);
}

module.exports = { WINDOW_RADIUS, devMode, allowedRendererURL, assertTrustedSender, roundedShape };
