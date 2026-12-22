import {keyArgument, keyRank} from './completionKeys';

export type LabelKind = 'Equation' | 'Figure' | 'Table' | 'Section' | 'Theorem' | 'Label';
export interface TexLabel {
    key: string;
    kind: LabelKind;
    line: number;
    preview: string;
}

export function referenceArgument(before: string, after: string) {
    const ctx = keyArgument(before, after);
    if (!ctx || !ctx.command.endsWith('ref') || ['href', 'hyperref'].includes(ctx.command)) { return; }
    const lead = ctx.lead.replace(/[~\s(（]+$/, '');
    let prefer: LabelKind | undefined;
    if (ctx.command === 'eqref' || /(?:\beq(?:uation)?s?\.?|公式|方程|式)$/i.test(lead)) { prefer = 'Equation'; }
    else if (/(?:\bfig(?:ure)?s?\.?|图)$/i.test(lead)) { prefer = 'Figure'; }
    else if (/(?:\btab(?:le)?s?\.?|表)$/i.test(lead)) { prefer = 'Table'; }
    else if (/(?:\bsec(?:tion)?s?\.?|节|§)$/i.test(lead)) { prefer = 'Section'; }
    return {...ctx.argument, prefer};
}

export function labelKind(name: string): LabelKind {
    const prefix = name.split(/[:._*-]/, 1)[0].toLowerCase();
    if (/^(eq|eqs|eqn|equation|align|alignat|flalign|gather|multline|eqnarray|subequations|dmath)$/.test(prefix)) { return 'Equation'; }
    if (/^(fig|figure|subfigure|wrapfigure)$/.test(prefix)) { return 'Figure'; }
    if (/^(tab|table|subtable|longtable)$/.test(prefix)) { return 'Table'; }
    if (/^(sec|sect|section|subsection|chapter|chap|app|appendix)$/.test(prefix)) { return 'Section'; }
    if (/^(thm|theorem|lemma|proposition|corollary|definition)$/.test(prefix)) { return 'Theorem'; }
    return 'Label';
}

function compact(text: string) {
    return text.replace(/\\label\s*(?:\[[^\]]*\]\s*)?\{[^{}]*\}/g, '')
        .replace(/\s+/g, ' ').trim().slice(0, 360);
}

// A caption can contain nested TeX groups, including a label of its own.
function titleAt(source: string, start: number) {
    let depth = 1;
    for (let i = start; i < source.length && i < start + 2048; i++) {
        if (source[i] === '\\') { i++; continue; }
        if (source[i] === '{') { depth++; }
        if (source[i] === '}' && --depth === 0) { return compact(source.slice(start, i)); }
    }
    return '';
}

interface Frame {
    env: string;
    kind: LabelKind;
    start: number;
    title?: string;
    labels: TexLabel[];
}

function finish(frame: Frame, text: string, end: number) {
    if (!frame.labels.length) { return; }
    const preview = frame.title || compact(text.slice(frame.start, end));
    for (const label of frame.labels) { label.preview = preview; }
    frame.labels = [];
}

// Scan the draft even if the user hasn't closed a brace or environment yet.
// Mask examples and comments without changing source offsets or line numbers.
export function indexTex(source: string) {
    const text = source.replace(/\\begin\{(verbatim\*?|Verbatim|lstlisting|minted|comment)\}[\s\S]*?\\end\{\1\}|\\verb\*?([^a-zA-Z\s]).*?\2|\\[%\\]|%[^\n]*/g,
        match => match === '\\\\' || match === '\\%' ? match : match.replace(/[^\n]/g, ' '));
    const tokens = /\\(\\|(?:begin|end|label|input|include|subfile|part|chapter|(?:sub)*section|paragraph|caption)(?![a-zA-Z]))/g;
    const argument = /\*?\s*(?:\[[^\]]*\]\s*)*\{/y;
    const labels: TexLabel[] = [];
    const includes: string[] = [];
    const stack: Frame[] = [];
    let heading = '', line = 1, offset = 0;
    for (const token of text.matchAll(tokens)) {
        const index = token.index!;
        const cmd = token[1];
        const top = stack.at(-1);
        if (cmd === '\\') {
            if (top && /^(align|alignat|flalign|gather|eqnarray)\*?$/.test(top.env)) {
                finish(top, text, index);
                top.start = index + 2;
            }
            continue;
        }
        argument.lastIndex = index + token[0].length;
        if (!argument.test(text)) { continue; }
        const start = argument.lastIndex;
        if (cmd === 'caption') {
            const float = stack.slice().reverse().find(f => f.kind === 'Figure' || f.kind === 'Table');
            if (float) { float.title = titleAt(text, start); }
            continue;
        }
        if (/^(part|chapter|(?:sub)*section|paragraph)$/.test(cmd)) {
            heading = titleAt(text, start);
            continue;
        }
        const end = text.indexOf('}', start);
        if (end < 0) { continue; }
        const value = text.slice(start, end).trim();
        if (!value || /[{}\\#\n]/.test(value)) { continue; }
        if (cmd === 'begin') {
            stack.push({env: value, kind: labelKind(value), start: end + 1, labels: []});
        } else if (cmd === 'end') {
            if (top?.env === value) { finish(stack.pop()!, text, index); }
        } else if (cmd === 'label') {
            for (; offset < index; offset++) { if (text[offset] === '\n') { line++; } }
            const frame = stack.slice().reverse().find(f => f.kind !== 'Label');
            let kind = frame?.kind ?? labelKind(value);
            if (!frame && kind === 'Label' && heading) { kind = 'Section'; }
            const label = {key: value, kind, line, preview: !frame && kind === 'Section' ? heading : ''};
            labels.push(label);
            frame?.labels.push(label);
        } else {
            includes.push(value);
        }
    }
    for (const frame of stack) { finish(frame, text, text.length); }
    return {labels, includes};
}

export function referenceSort(label: TexLabel, path: string, current: string,
    query: string, prefer?: LabelKind) {
    const rank = keyRank([label.key, label.preview, path, label.kind], query);
    if (rank === undefined) { return; }
    const kind = !prefer || label.kind === prefer ? 0 : label.kind === 'Label' ? 1 : 2;
    return [rank, kind, path === current ? 0 : 1, label.key.toLowerCase()].join('');
}
