import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    // 1. Bring in ESLint and TypeScript recommended base rules
    eslint.configs.recommended,
    ...tseslint.configs.recommended,

    // 2. Your custom project configuration object
    {
        files: [ "**/*.ts" ],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
        },
        rules: {
            "@typescript-eslint/naming-convention": [ "warn", {
                selector: "import",
                format: [ "camelCase", "PascalCase" ],
            } ],
            "curly": "off",
            "eqeqeq": "warn",
            "no-throw-literal": "warn",
            "semi": "warn",
        }
    }
);
