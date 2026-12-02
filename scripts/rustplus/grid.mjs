/**
 * Rust 地图网格换算（例如 M14 / B11）：
 * 地图按 ceil(worldSize / 150) 均分格子；y 轴 0 在南边，行号需用 worldSize - y 计算。
 */
export function gridCellCount(worldSize) {
  return Math.max(1, Math.ceil(worldSize / 150));
}

export function gridCellSize(worldSize) {
  return worldSize / gridCellCount(worldSize);
}

export function columnLabel(col) {
  let n = col;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

export function gridRef(x, y, worldSize) {
  if (!worldSize || !Number.isFinite(x) || !Number.isFinite(y)) return '—';
  const cells = gridCellCount(worldSize);
  const size = gridCellSize(worldSize);
  const col = Math.max(0, Math.min(cells - 1, Math.floor(x / size)));
  const row = Math.max(0, Math.min(cells - 1, Math.floor((worldSize - y) / size)));
  return `${columnLabel(col)}${row}`;
}
