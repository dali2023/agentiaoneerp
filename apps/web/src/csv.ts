/** CSV d'Excel ou d'un autre outil : séparateur deviné, guillemets, UTF-8 ou Windows-1252. */
export function readCsv(data: ArrayBuffer): string[][] {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { text = new TextDecoder('windows-1252').decode(data); }
  const first = text.split(/\r?\n/, 1)[0]!;
  const sep = [';', '\t', ','].reduce((a, b) => (first.split(b).length > first.split(a).length ? b : a));
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell.replace(/\r$/, '')); rows.push(row);
  return rows.filter((r) => r.some((x) => x.trim()));
}
