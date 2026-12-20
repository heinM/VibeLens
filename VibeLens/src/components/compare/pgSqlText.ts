// Reading SQL text that a PostgreSQL server printed (pg_get_viewdef, pg_get_constraintdef, …),
// just far enough to tell identifiers from string constants: to check that a definition is one
// statement, and to rewrite a schema qualifier without touching text inside quotes. Pure.
import { quoteIdent } from "../access/accessModel";

export interface Token {
  /** id: identifier; str: '…' constant; dollar: $tag$…$tag$; sym: anything else; bad: unterminated. */
  t: "id" | "str" | "dollar" | "sym" | "comment" | "bad";
  s: number;
  e: number;
  /** An identifier's name (quotes removed), a constant's contents, or the text itself. */
  v: string;
}

const ID_START = /[A-Za-z_\u0080-\uffff]/;
const ID_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

export function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const s = i;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"') {
      let v = "";
      let closed = false;
      for (i++; i < n; i++) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            v += '"';
            i++;
          } else {
            closed = true;
            i++;
            break;
          }
        } else v += sql[i];
      }
      out.push({ t: closed ? "id" : "bad", s, e: i, v });
    } else if (c === "'") {
      // E'…' reads backslash escapes; a plain constant does when standard_conforming_strings is
      // off, so a backslash is always taken as an escape: that can only end the constant later.
      let v = "";
      let closed = false;
      for (i++; i < n; i++) {
        if (sql[i] === "\\" && i + 1 < n) {
          v += sql[i] + sql[i + 1];
          i++;
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            v += "'";
            i++;
          } else {
            closed = true;
            i++;
            break;
          }
        } else v += sql[i];
      }
      out.push({ t: closed ? "str" : "bad", s, e: i, v });
    } else if (c === "$" && DOLLAR_TAG.test(sql.slice(i, i + 80))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i, i + 80))![0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) {
        out.push({ t: "bad", s, e: n, v: "" });
        i = n;
      } else {
        i = end + tag.length;
        out.push({ t: "dollar", s, e: i, v: sql.slice(s + tag.length, end) });
      }
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end;
      out.push({ t: "comment", s, e: i, v: "" });
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      out.push({ t: end < 0 ? "bad" : "comment", s, e: i, v: "" });
    } else if (ID_START.test(c)) {
      while (i < n && ID_PART.test(sql[i])) i++;
      out.push({ t: "id", s, e: i, v: sql.slice(s, i) });
    } else {
      i++;
      out.push({ t: "sym", s, e: i, v: c });
    }
  }
  return out;
}

/**
 * Why a server-printed definition cannot go into a script as one statement, or null when it can:
 * it must hold no statement separator, comment or unterminated quote outside its constants, and
 * its parentheses must balance. (A `BEGIN ATOMIC` routine body has separators, and is refused.)
 */
export function fragmentProblem(sql: string): string | null {
  if (!sql.trim()) return "The server returned an empty definition.";
  if (sql.includes("\u0000")) return "The definition contains a NUL character.";
  let depth = 0;
  for (const t of tokenize(sql)) {
    if (t.t === "bad") return "The definition has an unterminated quote or comment.";
    if (t.t === "comment") return "The definition contains a comment.";
    if (t.t !== "sym") continue;
    if (t.v === ";") return "The definition holds more than one statement (a BEGIN ATOMIC body, for example).";
    if (t.v === "(") depth++;
    else if (t.v === ")" && --depth < 0) break;
  }
  return depth === 0 ? null : "The parentheses of the definition do not balance.";
}

/** `sales.` or `"Sales".` at the start of a qualified name held in a string, as in `'sales.seq'::regclass`. */
function qualifierLength(name: string, schema: string): number {
  for (const lead of [`${schema}.`, `${quoteIdent(schema)}.`]) if (name.startsWith(lead) && (lead[0] === '"' || /^[a-z_][a-z0-9_$]*$/.test(schema))) return lead.length;
  return 0;
}

export interface Rewritten {
  sql: string;
  /** Places where the qualifier was replaced. */
  count: number;
  /** Whether a dollar-quoted body (which is never rewritten) mentions the schema. */
  opaque: boolean;
}

/**
 * Replaces the schema qualifier `from.` with `to` (give `"other".`, or "" to drop it) wherever it
 * stands as an identifier followed by a dot, and inside a `'schema.name'::regclass` constant.
 * Other string constants and dollar-quoted bodies are left alone.
 */
export function replaceQualifier(sql: string, from: string, to: string): Rewritten {
  const tokens = tokenize(sql);
  let out = "";
  let at = 0;
  let count = 0;
  let opaque = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const prev = tokens[i - 1];
    if (t.t === "id" && t.v === from && next?.t === "sym" && next.v === "." && next.s === t.e && !(prev?.t === "sym" && prev.v === "." && prev.e === t.s)) {
      out += sql.slice(at, t.s) + to;
      at = next.e;
      count++;
    } else if (t.t === "str" && sql.startsWith("::regclass", t.e) && sql[t.s] === "'" && !t.v.includes("\\")) {
      const len = qualifierLength(t.v, from);
      if (len > 0) {
        out += `${sql.slice(at, t.s)}'${(to + t.v.slice(len)).replace(/'/g, "''")}'`;
        at = t.e;
        count++;
      }
    } else if (t.t === "dollar" && (t.v.includes(`${from}.`) || t.v.includes(`${quoteIdent(from)}.`))) opaque = true;
  }
  return { sql: out + sql.slice(at), count, opaque };
}

/** The identifiers a definition mentions (for ordering views by what they read). */
export const identifiersIn = (sql: string): Set<string> => new Set(tokenize(sql).flatMap((t) => (t.t === "id" ? [t.v] : [])));
