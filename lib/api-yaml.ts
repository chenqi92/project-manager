// ---------------------------------------------------------------------------
// 轻量零依赖 JSON / YAML 双格式解析器（面向 Swagger 2.0 / OpenAPI 3.x 文档）
// 支持：缩进映射、列表、列表内嵌映射（- name: id\n  in: path）、多行块标量（| / >）、
// 单双引号转义、行内 JSON/流式对象 {...} 与数组 [...]、锚点 (&) 与别名 (*)、注释与类型推断。
// ---------------------------------------------------------------------------

export function parseJsonOrYaml(input: string): unknown {
  const trimmed = input.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new Error('文档内容为空');

  // 优先尝试标准 JSON（绝大多数 Postman / Swagger /v3/api-docs 直接返回 JSON）
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // 流式 YAML 也可能以 { 或 [ 开头但带单引号/注释/尾逗号，继续走 YAML 解析
    }
  }

  return parseYaml(trimmed);
}

interface YamlLine {
  indent: number;
  text: string;
  raw: string;
}

export function parseYaml(source: string): unknown {
  const rawLines = source.replace(/\r\n?/g, '\n').split('\n');
  const lines: YamlLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (/^\s*(#.*)?$/.test(raw)) {
      lines.push({ indent: -1, text: '', raw });
      continue;
    }
    if (/^---\s*$/.test(raw) || /^\.\.\.\s*$/.test(raw)) {
      lines.push({ indent: -1, text: '', raw });
      continue;
    }
    const match = raw.match(/^(\s*)(.*)$/);
    const indent = (match?.[1] ?? '').replace(/\t/g, '  ').length;
    const text = stripInlineComment(match?.[2] ?? '').trimEnd();
    if (!text) {
      lines.push({ indent: -1, text: '', raw });
      continue;
    }
    lines.push({ indent, text, raw });
  }

  const anchors = new Map<string, unknown>();
  let idx = nextNonEmpty(lines, 0);
  if (idx >= lines.length) return null;

  function parseBlock(minIndent: number): unknown {
    idx = nextNonEmpty(lines, idx);
    if (idx >= lines.length) return null;
    const cur = lines[idx]!;
    if (cur.indent < minIndent) return null;

    if (cur.text === '-' || cur.text.startsWith('- ')) {
      return parseSequence(cur.indent);
    }
    if (findColonIndex(cur.text) >= 0) {
      return parseMapping(cur.indent);
    }
    idx += 1;
    return parseScalar(cur.text, anchors);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (true) {
      idx = nextNonEmpty(lines, idx);
      if (idx >= lines.length) break;
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent || !(line.text === '-' || line.text.startsWith('- '))) break;

      const rest = line.text === '-' ? '' : line.text.slice(2).trim();
      const itemBaseIndent = line.indent + 2;
      idx += 1;

      if (!rest) {
        arr.push(parseBlock(itemBaseIndent));
        continue;
      }

      // 锚点定义：- &anchor ...
      const { anchor, cleaned } = extractAnchor(rest);
      if (!cleaned) {
        const val = parseBlock(itemBaseIndent);
        if (anchor) anchors.set(anchor, val);
        arr.push(val);
        continue;
      }

      // 块标量：- | 或 - >
      if (/^[|>][+-]?\d*$/.test(cleaned)) {
        const val = readBlockScalar(cleaned[0] as '|' | '>', line.indent);
        if (anchor) anchors.set(anchor, val);
        arr.push(val);
        continue;
      }

      // 列表项直接内嵌映射：- name: id\n  in: path
      const colonIdx = findColonIndex(cleaned);
      if (colonIdx >= 0 && !cleaned.startsWith('{') && !cleaned.startsWith('[')) {
        const k = unquoteKey(cleaned.slice(0, colonIdx).trim());
        const vPart = cleaned.slice(colonIdx + 1).trim();
        const obj: Record<string, unknown> = {};
        obj[k] = resolveValuePart(vPart, itemBaseIndent);

        // 读取属于同一列表项的后续同级属性（缩进 >= itemBaseIndent）
        while (true) {
          idx = nextNonEmpty(lines, idx);
          if (idx >= lines.length) break;
          const sub = lines[idx]!;
          if (sub.indent < itemBaseIndent) break;
          if (sub.text === '-' || sub.text.startsWith('- ')) break;
          const subColon = findColonIndex(sub.text);
          if (subColon < 0) break;
          const sk = unquoteKey(sub.text.slice(0, subColon).trim());
          const sv = sub.text.slice(subColon + 1).trim();
          const propIndent = sub.indent;
          idx += 1;
          obj[sk] = resolveValuePart(sv, propIndent + 1);
        }
        applyMergeKey(obj);
        if (anchor) anchors.set(anchor, obj);
        arr.push(obj);
        continue;
      }

      const val = parseScalar(cleaned, anchors);
      if (anchor) anchors.set(anchor, val);
      arr.push(val);
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (true) {
      idx = nextNonEmpty(lines, idx);
      if (idx >= lines.length) break;
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        // 容错：跳过异常多缩进的孤行防止死循环
        idx += 1;
        continue;
      }
      if (line.text === '-' || line.text.startsWith('- ')) break;

      const colonIdx = findColonIndex(line.text);
      if (colonIdx < 0) break;

      const key = unquoteKey(line.text.slice(0, colonIdx).trim());
      const rest = line.text.slice(colonIdx + 1).trim();
      idx += 1;

      obj[key] = resolveValuePart(rest, mapIndent + 1);
    }
    applyMergeKey(obj);
    return obj;
  }

  function resolveValuePart(vPart: string, childMinIndent: number): unknown {
    if (!vPart) {
      const nextIdx = nextNonEmpty(lines, idx);
      if (nextIdx >= lines.length) return null;
      const nextLine = lines[nextIdx]!;
      // 允许缩进相等的列表：key:\n- item1
      const allowSameIndentSeq =
        nextLine.indent === childMinIndent - 1 &&
        (nextLine.text === '-' || nextLine.text.startsWith('- '));
      if (nextLine.indent < childMinIndent && !allowSameIndentSeq) return null;
      return parseBlock(allowSameIndentSeq ? nextLine.indent : childMinIndent);
    }

    const { anchor, cleaned } = extractAnchor(vPart);
    if (!cleaned) {
      const val = resolveValuePart('', childMinIndent);
      if (anchor) anchors.set(anchor, val);
      return val;
    }

    if (/^[|>][+-]?\d*$/.test(cleaned)) {
      const val = readBlockScalar(cleaned[0] as '|' | '>', childMinIndent - 1);
      if (anchor) anchors.set(anchor, val);
      return val;
    }

    const val = parseScalar(cleaned, anchors);
    if (anchor) anchors.set(anchor, val);
    return val;
  }

  function readBlockScalar(style: '|' | '>', parentIndent: number): string {
    const collected: string[] = [];
    let blockIndent = -1;
    while (idx < lines.length) {
      const raw = rawLines[idx]!;
      if (/^\s*$/.test(raw)) {
        collected.push('');
        idx += 1;
        continue;
      }
      const match = raw.match(/^(\s*)(.*)$/);
      const ind = (match?.[1] ?? '').replace(/\t/g, '  ').length;
      if (ind <= parentIndent) break;
      if (blockIndent < 0) blockIndent = ind;
      collected.push(raw.replace(/^\t+/, (t) => '  '.repeat(t.length)).slice(blockIndent));
      idx += 1;
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
    }
    if (style === '|') return collected.join('\n');
    return collected
      .reduce<string[]>((acc, line) => {
        if (line === '') acc.push('\n');
        else if (acc.length === 0 || acc[acc.length - 1] === '\n') acc.push(line);
        else acc[acc.length - 1] += ' ' + line;
        return acc;
      }, [])
      .join('');
  }

  return parseBlock(0);
}

function nextNonEmpty(lines: YamlLine[], from: number): number {
  let i = from;
  while (i < lines.length && lines[i]!.indent < 0) i += 1;
  return i;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && line[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1]!)) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

/** 查找顶层键值分隔冒号（忽略引号与花括号/方括号内部的冒号，并要求冒号后为空或空白） */
function findColonIndex(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" && !inDouble) {
      if (inSingle && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && text[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) {
        const next = text[i + 1];
        if (next === undefined || /\s/.test(next)) return i;
      }
    }
  }
  return -1;
}

function unquoteKey(key: string): string {
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    return unquoteString(key);
  }
  return key;
}

function unquoteString(s: string): string {
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function extractAnchor(text: string): { anchor?: string; cleaned: string } {
  const m = text.match(/^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/);
  if (!m) return { cleaned: text };
  return { anchor: m[1], cleaned: (m[2] ?? '').trim() };
}

function applyMergeKey(obj: Record<string, unknown>): void {
  if (!('<<' in obj)) return;
  const mergeVal = obj['<<'];
  delete obj['<<'];
  const sources = Array.isArray(mergeVal) ? mergeVal : [mergeVal];
  for (const src of sources) {
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
        if (!(k in obj)) obj[k] = structuredClone(v);
      }
    }
  }
}

function parseScalar(raw: string, anchors: Map<string, unknown>): unknown {
  const s = raw.trim();
  if (!s || s === 'null' || s === '~' || s === 'Null' || s === 'NULL') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;

  if (s.startsWith('*')) {
    const alias = s.slice(1).trim();
    return anchors.has(alias) ? structuredClone(anchors.get(alias)) : null;
  }

  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return unquoteString(s);
  }

  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      return JSON.parse(s);
    } catch {
      return parseFlowValue(s, anchors);
    }
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n) || !/^\d{16,}$/.test(s.replace(/^-/, ''))) return n;
  }

  return s;
}

function parseFlowValue(s: string, anchors: Map<string, unknown>): unknown {
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowTopLevel(inner).map((item) => parseScalar(item, anchors));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (!inner) return out;
    for (const part of splitFlowTopLevel(inner)) {
      const c = findColonIndex(part);
      if (c >= 0) {
        const k = unquoteKey(part.slice(0, c).trim());
        const v = part.slice(c + 1).trim();
        out[k] = parseScalar(v, anchors);
      }
    }
    return out;
  }
  return s;
}

function splitFlowTopLevel(inner: string): string[] {
  const parts: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}
