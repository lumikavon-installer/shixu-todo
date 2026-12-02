function recoverGeometry(saved, areas) {
  const valid = areas.filter(a => a.width > 0 && a.height > 0);
  if (!valid.length) return null;
  const overlap = a => Math.max(0, Math.min(saved.x + saved.width, a.x + a.width) - Math.max(saved.x, a.x)) *
    Math.max(0, Math.min(saved.y + saved.height, a.y + a.height) - Math.max(saved.y, a.y));
  const area = valid.reduce((best, a) => overlap(a) > overlap(best) ? a : best);
  const width = Math.min(Math.max(360, saved.width), area.width);
  const height = Math.min(Math.max(450, saved.height), area.height);
  return { x: Math.max(area.x, Math.min(saved.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(saved.y, area.y + area.height - height)), width, height };
}

module.exports = { recoverGeometry };
