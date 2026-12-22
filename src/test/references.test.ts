import {strict as assert} from 'assert';
import {indexTex, labelKind, referenceArgument, referenceSort} from '../intellisense/references';

describe('Overleaf cross-reference completion', () => {
    it('replaces just the current key, including a punctuated suffix after the caret', () => {
        const ctx = referenceArgument('See \\eqref{ eq:mass-', 'pole.2_a } and more');
        assert.deepEqual(ctx, {prefix:'eq:mass-', suffix:'pole.2_a', used:new Set(), prefer:'Equation'});
        assert.equal(referenceArgument('\\ref{', '')?.prefix, '');
        assert.equal(referenceArgument('\\ref{', 'sec:old}')?.suffix, 'sec:old');
        assert.equal(referenceArgument('\\ref*{ sec:x', '}')?.prefix, 'sec:x');
    });

    it('handles cleveref lists, multiline keys, escaped percents and contextual prefixes', () => {
        const ctx = referenceArgument('10\\% in Figs.~\\Cref{a,\n  b', ', c}');
        assert.deepEqual(ctx, {prefix:'b', suffix:'', used:new Set(['a','c']), prefer:'Figure'});
        for (const [lead, kind] of [['Sec.~', 'Section'], ['Table ', 'Table'], ['图~', 'Figure'],
            ['式（', 'Equation'], ['Eqs. (', 'Equation'], ['§ ', 'Section']]) {
            assert.equal(referenceArgument(lead + '\\ref{', '}')?.prefer, kind);
        }
        for (const cmd of ['autoref','nameref','pageref','vref']) {
            assert.ok(referenceArgument('\\' + cmd + '{', '}'));
        }
    });

    it('does not start completion outside label arguments', () => {
        for (const before of ['% \\ref{','\\ref{first} text','\\\\ref{','\\label{','\\cite{','\\href{','\\hyperref[other]{']) {
            assert.equal(referenceArgument(before, ''), undefined);
        }
    });

    it('distinguishes individual align rows, preserving nested split equations and source lines', () => {
        const {labels} = indexTex(String.raw`\begin{align}
  T &= V + V G T \label{kernel}\\
  D &= s - m^2 \label{mass}
\end{align}
\begin{equation}
  \label{fig:misleading}\begin{split}
    f &= a \\ &+ b
  \end{split}
\end{equation}`);
        assert.deepEqual(labels.map(l => [l.line, l.kind, l.key]), [
            [2,'Equation','kernel'], [3,'Equation','mass'], [6,'Equation','fig:misleading'],
        ]);
        assert.equal(labels[0].preview, 'T &= V + V G T');
        assert.equal(labels[1].preview, 'D &= s - m^2');
        assert.match(labels[2].preview, /f &= a .* &\+ b/);
    });

    it('indexes nested titles and captions, including labels before and inside a caption', () => {
        const {labels} = indexTex(String.raw`\section[Short]{Mass of {X}}\label{mass}
\begin{figure*}\label{plot}\caption{Spectrum of {X}}\end{figure*}
\begin{table}
\caption[Short]{Parameters\label{params}}
\end{table}`);
        assert.deepEqual(labels.map(l => [l.kind,l.preview]), [
            ['Section','Mass of {X}'], ['Figure','Spectrum of {X}'], ['Table','Parameters'],
        ]);
    });

    it('skips examples, comments and macro placeholders without losing line numbers', () => {
        const {labels, includes} = indexTex(String.raw`% \label{hidden}
\begin{verbatim}
\label{example}
\input{ignore}
\end{verbatim}
\verb|\label{ignored}| \newcommand{\lab}[1]{\label{#1}}
\\label{not-a-command}
10\% \label[eq]{visible} % \label{other}
\input{intro}\include{sections/results}\subfile{extra.tex}`);
        assert.deepEqual(labels.map(l => [l.key,l.line]), [['visible',8]]);
        assert.deepEqual(includes, ['intro','sections/results','extra.tex']);
    });

    it('retains useful labels and previews while the rest of the draft is incomplete', () => {
        const {labels} = indexTex('\\label{not finished\n\\begin{equation}\n E=mc^2 \\label{energy}\n');
        assert.deepEqual(labels, [{key:'energy', kind:'Equation', line:3, preview:'E=mc^2'}]);
    });

    it('puts equations first for eqref, allows exact nonstandard keys, and searches previews and filenames', () => {
        const eq = indexTex('\\begin{equation}s=m^2\\label{pole}\\end{equation}').labels[0];
        const fig = {...eq, kind:labelKind('fig:plot'), key:'fig:plot', preview:'Cross section'};
        const sort = (label: typeof eq, path: string, query='') => referenceSort(label, path, 'main.tex', query, 'Equation');
        assert.ok(sort(eq,'ch2.tex')! < sort(fig,'main.tex')!);
        assert.ok(sort(eq,'main.tex')! < sort(eq,'ch2.tex')!);
        assert.ok(sort(fig,'main.tex','fig:plot'));
        assert.ok(sort(eq,'ch2.tex','m^2'));
        assert.ok(sort(fig,'results.tex','RESULTS section'));
        assert.equal(sort(eq,'main.tex','unrelated'), undefined);
    });
});
