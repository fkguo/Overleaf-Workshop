import {keyArgument} from './completionKeys';

export interface Citation {
    key: string;
    title?: string;
    author?: string;
    year?: string;
    publication?: string;
    doi?: string;
    eprint?: string;
}

export function citationArgument(before: string, after: string) {
    const context = keyArgument(before, after);
    return context?.command.includes('cite') ? context.argument : undefined;
}

function clean(value: string) {
    return value.replace(/[{}]/g, '').replace(/\\([&%#$ _])/g, '$1')
        .replace(/[~\s]+/g, ' ').trim();
}

// Split only at the outer level. In particular, commas and quotes inside
// protected titles and names are data, not field separators.
function fieldsOf(body: string, strings: Map<string, string>) {
    const fields = new Map<string, string>();
    let depth = 0, quoted = false, start = 0;
    for (let i = 0; i <= body.length; i++) {
        const ch = body[i];
        if (ch === '\\') { i++; continue; }
        if (ch === '{') { depth++; }
        if (ch === '}' && depth) { depth--; }
        if (depth) { continue; }
        if (ch === '"') { quoted = !quoted; }
        if (quoted || (ch !== ',' && i !== body.length)) { continue; }
        const field = body.slice(start, i).trim();
        start = i + 1;
        const eq = field.indexOf('=');
        if (eq <= 0) { continue; }
        const name = field.slice(0, eq).trim().toLowerCase();
        const value = field.slice(eq + 1).trim();
        fields.set(name, clean(strings.get(value.toLowerCase()) ?? value.replace(/^"|"$/g, '')));
    }
    return fields;
}

export function parseBibTeX(text: string): Citation[] {
    const entries: Citation[] = [];
    const strings = new Map<string, string>();
    const header = /%[^\n]*|@([a-z][\w-]*)\s*([({])/ig;
    let match;
    while ((match = header.exec(text))) {
        if (!match[1]) { continue; }
        const start = header.lastIndex;
        const end = match[2] === '(' ? ')' : '}';
        const type = match[1].toLowerCase();
        let depth = 0, quoted = false, i = start;
        for (; i < text.length; i++) {
            const ch = text[i];
            if (ch === '\\') { i++; continue; }
            if (ch === end && !quoted && !depth) { break; }
            if (ch === '{') { depth++; }
            if (ch === '}' && depth) { depth--; }
            if (!depth && ch === '"' && type !== 'comment') { quoted = !quoted; }
            // Keep completing subsequent entries while an earlier one is unfinished.
            if (ch === '\n' && type !== 'comment' && /^\s*@[a-z][\w-]*\s*[({]/i.test(text.slice(i + 1, i + 128))) { break; }
        }
        header.lastIndex = i + 1;
        const body = text.slice(start, i);
        if (type === 'comment' || type === 'preamble') { continue; }
        if (type === 'string') {
            fieldsOf(body, strings).forEach((value, name) => strings.set(name, value));
            continue;
        }
        const comma = body.indexOf(',');
        if (comma < 0) { continue; }
        const key = body.slice(0, comma).trim();
        if (!key || /[\s{}]/.test(key)) { continue; }
        const f = fieldsOf(body.slice(comma + 1), strings);
        entries.push({
            key, title: f.get('title'), author: f.get('author') || f.get('editor'),
            year: f.get('year') || f.get('date')?.slice(0, 4),
            publication: f.get('journal') || f.get('journaltitle') || f.get('booktitle'),
            doi: f.get('doi'), eprint: f.get('eprint'),
        });
    }
    return entries;
}

export function parseBibItems(text: string): Citation[] {
    return Array.from(text.matchAll(/\\(?:bibitem\s*(?:\[[^\]]*\]\s*)?|entry\s*)\{([^{}]+)\}/g),
        match => ({key: match[1].trim()}));
}
