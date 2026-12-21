// Count / sum / average / min / max / distinct of the selected cells. Pure.
//
// int8 and numeric arrive as strings because a JS number cannot hold them. They are added here as
// decimal strings on BigInt, so a sum of big integers or long decimals is exact. Only values that
// were already binary floats when they arrived (float4/float8, or an integer past 2^53) make the
// result approximate, and then it is labelled "≈".
import type { Cell, ColumnMeta } from "../../ipc/types";
import { cellKind, containsMasked, copyText, formatCount, isNumericString, isNumericType, type BytesCell, type CellRange } from "./cellFormat";

/** Above this many selected cells only the count is shown: the pass would take too long to feel instant. */
export const SUMMARY_CELL_LIMIT = 500_000;

export interface SelectionSummary {
  /** Cells in the selection. */
  cells: number;
  /** True when the selection is over `SUMMARY_CELL_LIMIT`: every field below is then empty. */
  tooLarge: boolean;
  nulls: number;
  /** Cells that are, or contain, masked personal data. In no sum, min, max or distinct count. */
  masked: number;
  /** Cells that took part in sum / average / min / max. */
  numeric: number;
  /** Different values among cells that are not NULL, masked or cut. Compared as text: 1.0 and 1.00 differ. */
  distinct: number;
  sum: string | null;
  average: string | null;
  min: string | null;
  max: string | null;
  /** The sum (and so the average) includes binary floats: correct to about 15 digits, not exact. */
  approximate: boolean;
  /** The average does not divide evenly and is rounded to `AVERAGE_EXTRA_DIGITS` more decimals than the sum. */
  averageRounded: boolean;
}

/** An exact decimal: value = v / 10^scale. */
export interface Decimal {
  v: bigint;
  scale: number;
}

const MAX_SCALE = 400; // numeric allows far more; past this a value is added as a float instead
const AVERAGE_EXTRA_DIGITS = 6;
const SAFE_HALF = 2 ** 51;
const pow10 = (n: number): bigint => 10n ** BigInt(n);

/** Parses what `NUMERIC_STRING` accepts ("12", "-0.50", ".5", "5.", "1e3"). Null for anything else or an absurd exponent. */
export function parseDecimal(s: string): Decimal | null {
  if (!isNumericString(s)) return null;
  const m = /^([-+]?)(\d*)\.?(\d*)(?:[eE]([-+]?\d+))?$/.exec(s);
  if (!m) return null;
  const exp = m[4] ? Number(m[4]) : 0;
  let scale = m[3].length - exp;
  if (!Number.isFinite(scale) || Math.abs(scale) > MAX_SCALE) return null;
  let v = BigInt(m[2] + m[3]);
  if (scale < 0) {
    v *= pow10(-scale);
    scale = 0;
  }
  return { v: m[1] === "-" ? -v : v, scale };
}

function compareDecimal(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale);
  const x = a.v * pow10(scale - a.scale);
  const y = b.v * pow10(scale - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** "-1,234,567.50": the integer part grouped like `formatCount`, the decimals as they are. */
export function formatDecimal(d: Decimal): string {
  const neg = d.v < 0n;
  const digits = (neg ? -d.v : d.v).toString().padStart(d.scale + 1, "0");
  const int = digits.slice(0, digits.length - d.scale).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = d.scale > 0 ? `.${digits.slice(digits.length - d.scale)}` : "";
  return `${neg ? "-" : ""}${int}${frac}`;
}

/** A float to 15 significant digits, so 0.1 + 0.2 reads 0.3 and not 0.30000000000000004. */
function formatFloat(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const d = parseDecimal(String(Number(n.toPrecision(15))));
  return d ? formatDecimal(d) : String(n);
}

interface Extreme {
  text: string;
  num: number;
}

/** Order of two numeric cell texts. The float comparison decides unless it ties, which big integers and long decimals can do while differing. */
function compareNumeric(a: Extreme, b: Extreme): number {
  if (a.num !== b.num) return a.num < b.num ? -1 : 1;
  const x = parseDecimal(a.text);
  const y = parseDecimal(b.text);
  return x && y ? compareDecimal(x, y) : 0;
}

function formatExtreme(e: Extreme): string {
  const d = parseDecimal(e.text);
  return d && d.scale <= 40 ? formatDecimal(d) : e.text;
}

const EMPTY = { nulls: 0, masked: 0, numeric: 0, distinct: 0, sum: null, average: null, min: null, max: null, approximate: false, averageRounded: false };

/**
 * Summarises the cells of `rows` inside `range`. A number is: a JS number, or a numeric-looking
 * string in a numeric-typed column (int8, numeric). Numeric-looking text in a text column (a zip
 * code, a phone number) is not added up. NULLs and masked cells are counted on their own and are in
 * no figure.
 */
export function summariseSelection(columns: readonly ColumnMeta[], rows: readonly (readonly Cell[])[], range: CellRange): SelectionSummary {
  const r1 = Math.min(range.r1, rows.length - 1);
  const c1 = Math.min(range.c1, columns.length - 1);
  const cells = Math.max(0, r1 - range.r0 + 1) * Math.max(0, c1 - range.c0 + 1);
  if (cells > SUMMARY_CELL_LIMIT) return { cells, tooLarge: true, ...EMPTY };

  const numericCol = columns.map((c) => isNumericType(c.typeName));
  let nulls = 0;
  let masked = 0;
  let numeric = 0;
  // Text cells are kept as they are (no copy per cell); everything else by a key with its kind in front.
  const seenText = new Set<string>();
  const seenOther = new Set<string>();
  // Exact part of the sum. Small integers (the common case) are added as numbers and moved into the
  // BigInt total before they can leave the exactly-representable range; the rest go in per scale.
  let smallInts = 0;
  const byScale = new Map<number, bigint>();
  // Inexact part: binary floats.
  let floats = 0;
  let approximate = false;
  let min: Extreme | null = null;
  let max: Extreme | null = null;

  const addExact = (d: Decimal) => byScale.set(d.scale, (byScale.get(d.scale) ?? 0n) + d.v);
  const flushSmall = () => {
    if (smallInts !== 0) addExact({ v: BigInt(smallInts), scale: 0 });
    smallInts = 0;
  };
  const addSmall = (n: number) => {
    smallInts += n;
    if (Math.abs(smallInts) > SAFE_HALF) flushSmall();
  };
  const track = (text: string, num: number) => {
    numeric++;
    const e = { text, num };
    if (!min || compareNumeric(e, min) < 0) min = e;
    if (!max || compareNumeric(e, max) > 0) max = e;
  };

  for (let r = range.r0; r <= r1; r++) {
    const row = rows[r];
    if (!row) continue;
    for (let c = range.c0; c <= c1; c++) {
      const cell = row[c] ?? null;
      const kind = cellKind(cell);
      if (kind === "null") {
        nulls++;
        continue;
      }
      if (kind === "masked" || (kind === "json" && containsMasked(cell))) {
        masked++;
        continue;
      }
      if (kind === "truncated") continue; // the value was not loaded: nothing to compare or add
      if (kind === "number") {
        const n = cell as number;
        if (Number.isFinite(n)) {
          if (Number.isSafeInteger(n)) {
            if (Math.abs(n) <= SAFE_HALF) addSmall(n);
            else addExact({ v: BigInt(n), scale: 0 });
          } else {
            floats += n;
            approximate = true;
          }
          track(String(n), n);
        }
      } else if (kind === "text" && numericCol[c] && isNumericString(cell as string)) {
        const s = cell as string;
        const n = Number(s);
        if (s.length <= 15 && /^-?\d+$/.test(s)) {
          addSmall(n);
        } else {
          const d = parseDecimal(s);
          if (d) addExact(d);
          else {
            floats += n;
            approximate = true;
          }
        }
        track(s, n);
      }
      if (kind === "text") seenText.add(cell as string);
      // Binary values by their content: two of the same length are not the same value.
      else seenOther.add(`${kind[0]}:${kind === "bytes" ? (cell as BytesCell).$bytes : copyText(cell)}`);
    }
  }

  let sum: string | null = null;
  let average: string | null = null;
  let averageRounded = false;
  if (numeric > 0) {
    flushSmall();
    let scale = 0;
    for (const s of byScale.keys()) scale = Math.max(scale, s);
    let total = 0n;
    for (const [s, v] of byScale) total += v * pow10(scale - s);
    if (approximate) {
      const all = Number(formatDecimal({ v: total, scale }).replace(/,/g, "")) + floats;
      sum = formatFloat(all);
      average = formatFloat(all / numeric);
    } else {
      sum = formatDecimal({ v: total, scale });
      // Rounded half away from zero at a few more decimals than the values carry.
      const n = BigInt(numeric);
      const scaled = total * pow10(AVERAGE_EXTRA_DIGITS);
      const neg = scaled < 0n;
      const abs = neg ? -scaled : scaled;
      averageRounded = abs % n !== 0n;
      let q = (abs * 2n + n) / (n * 2n);
      let qScale = scale + AVERAGE_EXTRA_DIGITS;
      while (qScale > 0 && q % 10n === 0n) {
        q /= 10n;
        qScale--;
      }
      average = formatDecimal({ v: neg ? -q : q, scale: qScale });
    }
  }

  return {
    cells,
    tooLarge: false,
    nulls,
    masked,
    numeric,
    distinct: seenText.size + seenOther.size,
    sum,
    average,
    min: min ? formatExtreme(min) : null,
    max: max ? formatExtreme(max) : null,
    approximate,
    averageRounded,
  };
}

export interface SummaryPart {
  label: string;
  value: string;
  /** Hover text, where the figure needs a caveat. */
  title?: string;
}

const APPROX_TITLE = "Approximate: the selection holds floating-point values, which are only correct to about 15 digits.";

/** The figures to show, in order. Parts that do not apply (no numbers, no NULLs, nothing masked) are left out. */
export function summaryParts(s: SelectionSummary): SummaryPart[] {
  const parts: SummaryPart[] = [{ label: "cells", value: formatCount(s.cells) }];
  if (s.tooLarge) {
    parts.push({ label: "summary", value: "not shown", title: `Sum, average, min and max are worked out for selections of up to ${formatCount(SUMMARY_CELL_LIMIT)} cells.` });
    return parts;
  }
  if (s.numeric > 0 && s.sum !== null && s.average !== null && s.min !== null && s.max !== null) {
    if (s.numeric !== s.cells) parts.push({ label: "numbers", value: formatCount(s.numeric), title: "Cells that are numbers. Sum, average, min and max cover only these." });
    parts.push({ label: "sum", value: s.approximate ? `≈ ${s.sum}` : s.sum, title: s.approximate ? APPROX_TITLE : undefined });
    parts.push({
      label: "avg",
      value: s.approximate || s.averageRounded ? `≈ ${s.average}` : s.average,
      title: s.approximate ? APPROX_TITLE : s.averageRounded ? "Rounded: the exact average has more decimals." : undefined,
    });
    parts.push({ label: "min", value: s.min });
    parts.push({ label: "max", value: s.max });
  }
  parts.push({ label: "distinct", value: formatCount(s.distinct), title: "Different values among the selected cells, not counting NULL, masked or cut values." });
  if (s.nulls > 0) parts.push({ label: "NULL", value: formatCount(s.nulls), title: "NULL cells are counted here and are in no other figure." });
  if (s.masked > 0) parts.push({ label: "masked", value: formatCount(s.masked), title: "Masked personal data is counted here and is in no sum, min, max or distinct count." });
  return parts;
}
