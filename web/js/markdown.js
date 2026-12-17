export function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const LATEX_SYMBOLS = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  infty: '∞', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', mapsto: '↦',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', forall: '∀', exists: '∃',
  circ: '°', deg: '°', dots: '…', ldots: '…', cdots: '⋯',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ',
  pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω'
};

function readLatexGroup(src, pos) {
  while (pos < src.length && /\s/.test(src[pos])) pos++;
  if (pos >= src.length) return { content: '', next: pos };
  if (src[pos] !== '{') {
    const cmd = /^\\[A-Za-z]+/.exec(src.slice(pos));
    if (cmd) return { content: cmd[0], next: pos + cmd[0].length };
    return { content: src[pos], next: pos + 1 };
  }
  let depth = 0;
  let i = pos;
  while (i < src.length) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return { content: src.slice(pos + 1, i), next: i + 1 };
    }
    i++;
  }
  return { content: src.slice(pos + 1), next: src.length };
}

function renderLatexExpr(tex) {
  let out = '';
  let i = 0;
  const s = String(tex || '').trim();
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      if (s[i + 1] === '\\') { out += '<br>'; i += 2; continue; }
      if (/[,;:! ]/.test(s[i + 1] || '')) { out += '&thinsp;'; i += 2; continue; }
      if (/[{}_^%$&#]/.test(s[i + 1] || '')) { out += escapeHtml(s[i + 1]); i += 2; continue; }
      const cmdMatch = /^\\([A-Za-z]+)/.exec(s.slice(i));
      if (!cmdMatch) { out += '\\'; i++; continue; }
      const cmd = cmdMatch[1];
      i += cmdMatch[0].length;
      if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'displaystyle') continue;
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readLatexGroup(s, i);
        const den = readLatexGroup(s, num.next);
        i = den.next;
        out += `<span class="m-frac"><span class="m-num">${renderLatexExpr(num.content)}</span><span class="m-den">${renderLatexExpr(den.content)}</span></span>`;
        continue;
      }
      if (cmd === 'sqrt') {
        const arg = readLatexGroup(s, i);
        i = arg.next;
        out += `<span class="m-sqrt-wrap">√<span class="m-sqrt">${renderLatexExpr(arg.content)}</span></span>`;
        continue;
      }
      if (cmd === 'text' || cmd === 'mathrm' || cmd === 'operatorname') {
        const arg = readLatexGroup(s, i);
        i = arg.next;
        out += `<span class="m-rm">${escapeHtml(arg.content)}</span>`;
        continue;
      }
      if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'bm') {
        const arg = readLatexGroup(s, i);
        i = arg.next;
        out += `<strong>${renderLatexExpr(arg.content)}</strong>`;
        continue;
      }
      if (cmd === 'hat' || cmd === 'bar' || cmd === 'vec' || cmd === 'tilde') {
        const arg = readLatexGroup(s, i);
        i = arg.next;
        out += `${renderLatexExpr(arg.content)}${cmd === 'hat' ? '\u0302' : cmd === 'bar' ? '\u0304' : cmd === 'vec' ? '\u20D7' : '\u0303'}`;
        continue;
      }
      if (LATEX_SYMBOLS[cmd]) { out += LATEX_SYMBOLS[cmd]; continue; }
      if (/^(?:sin|cos|tan|cot|sec|csc|log|ln|exp|min|max|arg|det|lim|sup|inf|mod|gcd)$/.test(cmd)) {
        out += `<span class="m-rm">${cmd}</span>`;
        continue;
      }
      out += escapeHtml(cmd);
      continue;
    }
    if (ch === '_' || ch === '^') {
      const grp = readLatexGroup(s, i + 1);
      i = grp.next;
      if (ch === '^' && (grp.content === '\\circ' || grp.content === '\\deg')) {
        out += '°';
      } else {
        out += ch === '_' ? `<sub>${renderLatexExpr(grp.content)}</sub>` : `<sup>${renderLatexExpr(grp.content)}</sup>`;
      }
      continue;
    }
    if (ch === '{' || ch === '}') { i++; continue; }
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

function renderInlineMarkdown(escaped) {
  const codeSpans = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });

  const unesc = str => str.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  s = s.replace(/\\\((.+?)\\\)/g, (_, expr) => {
    const idx = codeSpans.push(`<span class="md-math-inline">${renderLatexExpr(unesc(expr))}</span>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  s = s.replace(/(?<!\\)\$([^\s$][^$\n]*?[^\s$]|[^\s$\\])\$/g, (_, expr) => {
    const idx = codeSpans.push(`<span class="md-math-inline">${renderLatexExpr(unesc(expr))}</span>`) - 1;
    return `\u0000C${idx}\u0000`;
  });

  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    if (/^https?:\/\//i.test(href)) {
      return `<a class="md-link" href="${href}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`;
    }
    return `<span class="md-file" title="${href}">📄 ${label}</span>`;
  });

  s = s.replace(/\*\*([^\n*]+?(?:\*[^\n*]+?)*)\*\*/g, (_, inner) => `<strong>${inner.trim()}</strong>`);
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || '');
  return s;
}

export function renderMarkdown(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  const codeBlocks = [];
  let withPlaceholders = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, _lang, body) => {
    const idx = codeBlocks.push(`<pre class="md-pre"><code>${escapeHtml(body.replace(/\n$/, ''))}</code></pre>`) - 1;
    return `\n\u0000B${idx}\u0000\n`;
  });
  withPlaceholders = withPlaceholders.replace(/\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g, (_, a, b) => {
    const expr = (a ?? b ?? '').trim();
    if (!expr) return '';
    const idx = codeBlocks.push(`<div class="md-math-block">${renderLatexExpr(expr)}</div>`) - 1;
    return `\n\u0000B${idx}\u0000\n`;
  });

  const lines = withPlaceholders.split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }

    const blockMatch = /^\u0000B(\d+)\u0000$/.exec(trimmed);
    if (blockMatch) { html.push(codeBlocks[Number(blockMatch[1])]); i++; continue; }
    if (/^[-*_]{3,}$/.test(trimmed)) { html.push('<hr class="md-hr">'); i++; continue; }

    const headMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headMatch) {
      const level = Math.min(4, headMatch[1].length + 2);
      html.push(`<h${level} class="md-h">${renderInlineMarkdown(escapeHtml(headMatch[2]))}</h${level}>`);
      i++;
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = parseRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInlineMarkdown(escapeHtml(h))}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows.map(r => `<tr>${r.map(c => `<td>${renderInlineMarkdown(escapeHtml(c))}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      html.push(`<blockquote class="md-quote">${quoteLines.map(l => renderInlineMarkdown(escapeHtml(l))).join('<br>')}</blockquote>`);
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(escapeHtml(lines[i].replace(/^\s*[-*•]\s+/, '')))}</li>`);
        i++;
      }
      html.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(escapeHtml(lines[i].replace(/^\s*\d+[.)]\s+/, '')))}</li>`);
        i++;
      }
      html.push(`<ol class="md-list">${items.join('')}</ol>`);
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000B\d+\u0000$/.test(lines[i].trim()) &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+[.)]\s+|>|[-*_]{3,}$)/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
    ) {
      para.push(renderInlineMarkdown(escapeHtml(lines[i])));
      i++;
    }
    html.push(`<p class="md-p">${para.join('<br>')}</p>`);
  }

  return html.join('');
}
