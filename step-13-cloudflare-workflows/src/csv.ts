// Reading the CSV text a user pasted. Only the shape is checked here (header, size, row count); the
// values are checked later, row by row, by the queue consumer.

export const CSV_HEADER = ["customer", "product", "quantity", "order_date", "unit_price"] as const;
export const MAX_CSV_CHARS = 60_000;
export const MAX_ROWS = 1000;
const MAX_FIELD_CHARS = 100;

export type CsvRow = { row: number; customer: string; product: string; quantity: string; orderDate: string; unitPrice: string };

// Splits CSV text into records. A quoted field may contain commas, line breaks and "" for a quote.
function records(text: string): string[][] {
  const out: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') field += text[i++];
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n") {
      record.push(field);
      out.push(record);
      record = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (quoted) throw new Error("A quoted value is never closed.");
  if (field !== "" || record.length) out.push([...record, field]);
  return out.filter((r) => r.some((f) => f.trim() !== "")); // blank lines are not rows
}

export function parseCsv(text: string): { rows: CsvRow[] } | { problem: string } {
  let all: string[][];
  try {
    all = records(text.replace(/^\uFEFF/, "")); // Excel starts its CSV files with this invisible mark
  } catch (error) {
    return { problem: (error as Error).message };
  }
  const [header, ...data] = all;
  if (header?.map((h) => h.trim().toLowerCase()).join(",") !== CSV_HEADER.join(",")) {
    return { problem: `The first line must be exactly: ${CSV_HEADER.join(",")}` };
  }
  if (!data.length) return { problem: "The file has a header but no rows." };
  if (data.length > MAX_ROWS) return { problem: `The file has ${data.length} rows; the limit is ${MAX_ROWS}. Split it into several imports.` };
  const rows = data.map((fields, i) => {
    // A row with the wrong number of fields is kept and marked, so it is reported like any bad row.
    const ok = fields.length === CSV_HEADER.length;
    const [customer = "", product = "", quantity = "", orderDate = "", unitPrice = ""] = ok
      ? fields.map((f) => f.trim().slice(0, MAX_FIELD_CHARS))
      : [];
    return { row: i + 1, customer, product, quantity, orderDate, unitPrice };
  });
  return { rows };
}
