import {strict as assert} from 'assert';
import {citationArgument, parseBibItems, parseBibTeX} from '../intellisense/citations';
import {keyRank} from '../intellisense/completionKeys';
import {genTexElements, TeXElementType} from '../intellisense/texDocumentParseUtility';

describe('Overleaf citation completion', () => {
    it('preserves punctuation, nested titles and multiline metadata from BibTeX exports', () => {
        const bib = String.raw`
@string{prd = "Phys. Rev. D"}
@Comment{ @article{not-this, title={Example}} }
@PREAMBLE{"not a citation"}
@ARTICLE{ Guo:2025-test.1 ,
    author = "Guo, F.-K. and
              Doe, Jane",
    title = {A {QCD} study of {X(3872)}, part {II}},
    journal = prd, year=2025,
    doi = {10.1/example}, eprint = "2501.01234"
}
@book(中文:1, editor="Someone", title="An {A, B} book", date={2024-03})
`;
        const entries = parseBibTeX(bib);
        assert.deepEqual(entries.map(e => e.key), ['Guo:2025-test.1', '中文:1']);
        assert.deepEqual(entries[0], {
            key: 'Guo:2025-test.1', title: 'A QCD study of X(3872), part II',
            author:'Guo, F.-K. and Doe, Jane', publication: 'Phys. Rev. D', year: '2025',
            doi: '10.1/example', eprint: '2501.01234',
        });
        assert.equal(entries[1].year, '2024');
        assert.equal(entries[1].title, 'An A, B book');
        assert.equal(entries[1].author, 'Someone');
    });

    it('recovers after an unfinished entry and ignores commented entries', () => {
        const entries = parseBibTeX('% @book{ignore,}\n@article{a, title={unfinished\n@misc{b, title={New}}');
        assert.deepEqual(entries.map(e => e.key), ['a', 'b']);
        assert.equal(entries[1].title, 'New');
    });

    it('handles BibTeX and biblatex output when source files are unavailable', () => {
        assert.deepEqual(parseBibItems('\\bibitem[Doe(2004)]{a} \\bibitem{b} \\entry{c}{article}{}'),
            [{key:'a'}, {key:'b'}, {key:'c'}]);
    });

    it('targets only the key at the caret, leaving spaces, braces and other keys untouched', () => {
        const ctx = citationArgument('See \\citep*[cf.][p. 4]{A, Guo:20', '24-b, B} next');
        assert.deepEqual(ctx, {prefix: 'Guo:20', suffix:'24-b', used: new Set(['A', 'B'])});
        assert.equal(citationArgument('\\cite{ ', ' }')?.prefix, '');
        assert.equal(citationArgument('\\cite{a,', '}')?.prefix, '');
        assert.equal(citationArgument('\\cite{A} and \\Textcite{B,\n  cd', '}')?.prefix, 'cd');
        assert.equal(citationArgument('\\nocite{', '')?.prefix, '');
    });

    it('avoids false positives after a closing brace, in comments and in other commands', () => {
        for (const before of ['\\cite{A} then ', '% \\cite{', '\\\\cite{', '\\ref{', '\\bibliography{']) {
            assert.equal(citationArgument(before, ''), undefined);
        }
        assert.equal(citationArgument('10\\% \\autocite{foo', '}')?.prefix, 'foo');
    });

    it('prefers keys but supports case-insensitive, multi-field and fuzzy queries', () => {
        const fields = ['Guo:2024', 'Quantum mechanics', 'Jane Doe', '2024', '10.123/ABC'];
        assert.equal(keyRank(fields, 'GUO:'), 0);
        assert.equal(keyRank(fields, '24'), 1);
        assert.equal(keyRank(fields, 'Doe QUANTUM 2024'), 2);
        assert.equal(keyRank(fields, '123/abc'), 2);
        assert.equal(keyRank(fields, 'g24'), 3);
        assert.equal(keyRank(fields, 'unrelated'), undefined);
    });

    it('reads biblatex resource options and traditional bibliography lists', async () => {
        const items = await genTexElements('\\addbibresource[location=local]{refs/a.bib}\n\\bibliography{b,c}');
        assert.deepEqual(items.filter(i => i.type === TeXElementType.BibFile).map(i => i.label), ['refs/a.bib', 'b,c']);
    });
});
