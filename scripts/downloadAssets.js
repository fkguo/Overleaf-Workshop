// Both archives are pinned. Verify them before extracting or changing vendor files.
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const assets = {
    pdfjs: {
        url: 'https://github.com/mozilla/pdf.js/releases/download/v3.10.111/pdfjs-3.10.111-dist.zip',
        sha256: '95cf3d37f7614b420c19890cd460fdadb2d6cb2b788e5156a17a732d393c6417',
        target: 'views/pdf-viewer/vendor',
        patch: 'pdfjs-3.10.111-dist.patch',
    },
    latex: {
        url: 'https://github.com/jlelong/vscode-latex-basics/archive/refs/tags/v1.5.4.zip',
        sha256: '3c21ef4be37008e32d1aab78722e63621a6b1c25972df22cbb02c1e505d300ce',
        target: 'data/vendor',
        directory: 'vscode-latex-basics-1.5.4',
    },
};

const name = process.argv[2];
if (!Object.hasOwn(assets, name)) {
    throw new Error('Expected pdfjs or latex');
}
const asset = assets[name];
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-assets-'));
try {
    const archive = path.join(temp, 'asset.zip');
    const extracted = path.join(temp, 'extracted');
    execFileSync('curl', [
        '-fsSL', '--proto', '=https', '--retry', '3', '--connect-timeout', '20',
        '--max-time', '180', '-o', archive, asset.url,
    ], {stdio: 'inherit'});
    const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (digest !== asset.sha256) {
        throw new Error(`SHA-256 mismatch for ${asset.url} (received ${digest})`);
    }
    execFileSync('unzip', ['-q', archive, '-d', extracted], {stdio: 'inherit'});
    const target = path.resolve(__dirname, '..', asset.target);
    if (asset.patch) {
        execFileSync('patch', ['-p1', '-i', path.join(target, asset.patch)], {
            cwd: extracted, stdio: ['ignore', 'inherit', 'inherit'],
        });
    }
    fs.cpSync(path.join(extracted, asset.directory || ''), target, {recursive: true});
} finally {
    fs.rmSync(temp, {recursive: true, force: true});
}
