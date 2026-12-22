import fuzzysearch = require('fuzzysearch');

// Parse only the argument at the caret. A punctuation-bearing key is one edit,
// even when the editor's language configuration splits it into several words.
export function keyArgument(before: string, after: string) {
    const lines = before.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const comment = lines[i].search(/(?<!\\)(?:\\\\)*%/);
        if (comment < 0) { continue; }
        if (i === lines.length - 1) { return; }
        lines[i] = lines[i].slice(0, comment);
    }
    const text = lines.join('\n');
    const match = /(?<!\\)\\([a-z]+)\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}\\]*)$/i.exec(text);
    if (!match) { return; }
    const keys = match[2].split(',');
    const prefix = keys.pop()!.trimStart();
    if (prefix.includes('\n')) { return; }
    const rest = after.split(/[{}%\\]/, 1)[0].split(',');
    const suffix = /^\S*/.exec(rest.shift()!)![0];
    return {
        command: match[1].toLowerCase(), lead: text.slice(0, match.index),
        argument: {prefix, suffix, used: new Set([...keys, ...rest].map(k => k.trim()))},
    };
}

// Prefer key prefixes to key fragments, metadata matches and fuzzy matches.
export function keyRank(fields: string[], query: string) {
    if (!query) { return 0; }
    const needle = query.trim().toLowerCase();
    const key = fields[0].toLowerCase();
    if (key.startsWith(needle)) { return 0; }
    if (key.includes(needle)) { return 1; }
    const words = needle.split(/\s+/);
    const haystack = fields.join(' ').toLowerCase();
    if (words.every(word => haystack.includes(word))) { return 2; }
    if (fields.some(field => fuzzysearch(needle, field.toLowerCase()))) { return 3; }
}
