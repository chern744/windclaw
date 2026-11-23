const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

export function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

export function safeUrl(raw, image = false) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (image) {
    return /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(value) ? value : "";
  }
  if (/^mailto:/i.test(value)) return value;
  if (value.startsWith("#")) return value;
  return "";
}

function inline(text) {
  const tokens = [];
  const stash = (html) => {
    const index = tokens.push(html) - 1;
    return `\u0001${index}\u0001`;
  };
  let source = String(text ?? "");

  source = source.replace(/`([^`\n]+)`/g, (_match, code) => stash(`<code>${escapeHtml(code)}</code>`));

  source = source.replace(
    /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g,
    (match, alt, url) => {
      const href = safeUrl(url, true);
      if (!href) return match;
      return stash(
        `<img src="${escapeAttr(href)}" alt="${escapeAttr(alt)}" loading="lazy" data-zoom />`,
      );
    },
  );

  source = source.replace(
    /\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g,
    (match, label, url) => {
      const href = safeUrl(url, false);
      if (!href) return match;
      return stash(
        `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${inline(label)}</a>`,
      );
    },
  );

  source = source.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)/g, (match, lead, url) => {
    let clean = url;
    let tail = "";
    while (/[.,;:!?]$/.test(clean)) {
      tail = clean.slice(-1) + tail;
      clean = clean.slice(0, -1);
    }
    if (!clean) return match;
    return (
      lead +
      stash(
        `<a href="${escapeAttr(clean)}" target="_blank" rel="noopener noreferrer">${escapeHtml(clean)}</a>`,
      ) +
      tail
    );
  });

  source = escapeHtml(source);
  source = source.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  source = source.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  source = source.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, "$1<em>$2</em>");
  source = source.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, "$1<em>$2</em>");
  source = source.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  return source.replace(/\u0001(\d+)\u0001/g, (_match, index) => tokens[Number(index)] ?? "");
}

const LIST_ITEM = /^(\s*)([-+*]|\d{1,9}[.)])\s+(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.#-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^ {0,3}>/;

function indentOf(line) {
  return /^\s*/.exec(line)?.[0].length ?? 0;
}

function splitRow(line) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells = [];
  let cell = "";
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      cell += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  return cells.map((item) => item.trim());
}

function isDelimiterRow(line) {
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")));
}

function startsBlock(lines, index) {
  const line = lines[index] ?? "";
  if (FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line)) return true;
  if (LIST_ITEM.test(line)) return true;
  if (line.includes("|") && index + 1 < lines.length && isDelimiterRow(lines[index + 1])) return true;
  return false;
}

function renderCode(code, language) {
  const lang = (language || "").trim().slice(0, 32);
  const label = lang || "code";
  const className = lang ? ` class="language-${escapeAttr(lang)}"` : "";
  return (
    `<div class="code-block"><div class="code-head"><span>${escapeHtml(label)}</span>` +
    `<button type="button" class="copy-code">copy</button></div>` +
    `<pre><code${className}>${escapeHtml(code)}</code></pre></div>`
  );
}

function renderItemGroups(items) {
  let html = "";
  let index = 0;
  while (index < items.length) {
    const ordered = items[index].ordered;
    const group = [];
    while (index < items.length && items[index].ordered === ordered) {
      group.push(items[index]);
      index += 1;
    }
    const tag = ordered ? "ol" : "ul";
    html += `<${tag}>`;
    for (const item of group) {
      const text = item.lines.map((line) => inline(line)).join("<br>");
      html += `<li>${text}${item.children.length ? renderItemGroups(item.children) : ""}</li>`;
    }
    html += `</${tag}>`;
  }
  return html;
}

function parseList(lines, start) {
  const baseIndent = indentOf(lines[start]);
  const roots = [];
  const stack = [];
  let index = start;
  let lastItem = null;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next += 1;
      if (
        next < lines.length &&
        LIST_ITEM.test(lines[next]) &&
        indentOf(lines[next]) >= baseIndent
      ) {
        index = next;
        continue;
      }
      break;
    }

    const match = LIST_ITEM.exec(line);
    if (match) {
      const indent = match[1].length;
      if (indent < baseIndent) break;
      const item = {
        indent,
        ordered: /\d/.test(match[2]),
        lines: [match[3]],
        children: [],
      };
      while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
      if (stack.length && stack[stack.length - 1].indent === indent) stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(item);
      else roots.push(item);
      stack.push(item);
      lastItem = item;
      index += 1;
      continue;
    }

    if (lastItem && indentOf(line) > baseIndent) {
      lastItem.lines.push(line.trim());
      index += 1;
      continue;
    }
    break;
  }

  return { html: renderItemGroups(roots), next: index };
}

function renderTable(lines, start) {
  const header = splitRow(lines[start]);
  const align = splitRow(lines[start + 1]).map((cell) => {
    const value = cell.replace(/\s+/g, "");
    if (value.startsWith(":") && value.endsWith(":")) return "center";
    if (value.startsWith(":")) return "left";
    if (value.endsWith(":")) return "right";
    return "";
  });
  let index = start + 2;
  const rows = [];
  while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
    rows.push(splitRow(lines[index]));
    index += 1;
  }
  const columns = Math.max(header.length, align.length);
  const cell = (tag, value, col) => {
    const style = align[col] ? ` style="text-align:${align[col]}"` : "";
    return `<${tag}${style}>${inline(value ?? "")}</${tag}>`;
  };
  let html = "<table><thead><tr>";
  for (let col = 0; col < columns; col += 1) html += cell("th", header[col], col);
  html += "</tr></thead><tbody>";
  for (const row of rows) {
    html += "<tr>";
    for (let col = 0; col < columns; col += 1) html += cell("td", row[col], col);
    html += "</tr>";
  }
  return { html: `${html}</tbody></table>`, next: index };
}

export function renderMarkdown(raw) {
  const lines = String(raw ?? "").replace(/\r\n?/g, "\n").split("\n");
  let html = "";
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const closing = marker === "`" ? /^ {0,3}`{3,}\s*$/ : /^ {0,3}~{3,}\s*$/;
      const body = [];
      index += 1;
      while (index < lines.length && !closing.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      html += renderCode(body.join("\n"), fence[2]);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      html += `<h${level}>${inline(heading[2])}</h${level}>`;
      index += 1;
      continue;
    }

    if (HR.test(line)) {
      html += "<hr>";
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const body = [];
      while (index < lines.length) {
        if (QUOTE.test(lines[index])) {
          body.push(lines[index].replace(/^ {0,3}> ?/, ""));
          index += 1;
          continue;
        }
        if (!lines[index].trim()) {
          let next = index + 1;
          while (next < lines.length && !lines[next].trim()) next += 1;
          if (next < lines.length && QUOTE.test(lines[next])) {
            body.push("");
            index += 1;
            continue;
          }
        }
        break;
      }
      html += `<blockquote>${renderMarkdown(body.join("\n"))}</blockquote>`;
      continue;
    }

    if (
      line.includes("|") &&
      index + 1 < lines.length &&
      isDelimiterRow(lines[index + 1])
    ) {
      const table = renderTable(lines, index);
      html += table.html;
      index = table.next;
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const list = parseList(lines, index);
      html += list.html;
      index = Math.max(list.next, index + 1);
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !startsBlock(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (paragraph.length === 0) {
      paragraph.push(line);
      index += 1;
    }
    html += `<p>${inline(paragraph.join("\n")).replace(/\n/g, "<br>")}</p>`;
  }

  return html;
}
