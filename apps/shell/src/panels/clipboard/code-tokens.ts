export type CodeTokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "punct";

export interface CodeToken {
  readonly text: string;
  readonly kind: CodeTokenKind;
}

const KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "crate",
  "def",
  "default",
  "elif",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "fn",
  "for",
  "from",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "loop",
  "match",
  "mod",
  "mut",
  "new",
  "null",
  "pub",
  "readonly",
  "return",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "switch",
  "trait",
  "true",
  "try",
  "type",
  "undefined",
  "use",
  "var",
  "where",
  "while",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "UPDATE",
  "DELETE",
  "CREATE",
  "TABLE",
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Splits a single source line into compact syntax-tinted tokens suitable for sibling `<text>`
 * rendering in zgui without raw colors or heavy parser dependencies.
 */
export function tokenizeCodeLine(line: string): readonly CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const len = line.length;

  const push = (text: string, kind: CodeTokenKind) => {
    if (text.length === 0) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      tokens[tokens.length - 1] = { text: prev.text + text, kind };
    } else {
      tokens.push({ text, kind });
    }
  };

  while (i < len) {
    const ch = line[i]!;
    const next = i + 1 < len ? line[i + 1] : "";

    // Line comments (`//` or `#`)
    if (
      (ch === "/" && next === "/") ||
      (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t"))
    ) {
      push(line.slice(i), "comment");
      break;
    }

    // Quoted strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let end = i + 1;
      while (end < len) {
        if (line[end] === "\\" && end + 1 < len) {
          end += 2;
          continue;
        }
        if (line[end] === ch) {
          end += 1;
          break;
        }
        end += 1;
      }
      push(line.slice(i, end), "string");
      i = end;
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      let end = i + 1;
      while (end < len && (isIdentPart(line[end]!) || line[end] === ".")) {
        end += 1;
      }
      push(line.slice(i, end), "number");
      i = end;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(line[end]!)) {
        end += 1;
      }
      const word = line.slice(i, end);
      push(word, KEYWORDS.has(word) ? "keyword" : "plain");
      i = end;
      continue;
    }

    if ("{}[]().,;:+-*/=<>!&|?".includes(ch)) {
      push(ch, "punct");
      i += 1;
      continue;
    }

    push(ch, "plain");
    i += 1;
  }

  return tokens.length > 0 ? tokens : [{ text: " ", kind: "plain" }];
}
