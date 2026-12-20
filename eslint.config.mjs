import parser from '@typescript-eslint/parser';
import typescript from '@typescript-eslint/eslint-plugin';
import stylistic from '@stylistic/eslint-plugin';

export default [
    {ignores: ['out/**', 'dist/**', '**/*.d.ts']},
    {
        files: ['**/*.ts'],
        languageOptions: {parser, ecmaVersion: 6, sourceType: 'module'},
        plugins: {'@typescript-eslint': typescript, '@stylistic': stylistic},
        rules: {
            '@typescript-eslint/naming-convention': 'warn',
            '@stylistic/semi': 'warn',
            curly: 'warn',
            eqeqeq: 'warn',
            'no-throw-literal': 'warn',
        },
    },
];
