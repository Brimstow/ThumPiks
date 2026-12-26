module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'prettier',
  ],
  parserOptions: {
    ecmaVersion: 2020,
    sourceType: 'module',
    project: './tsconfig.json',
    tsconfigRootDir: __dirname,
  },
  ignorePatterns: ['dist/', 'node_modules/', 'src/generated/**/*'],
  rules: {
    // Naming conventions
    '@typescript-eslint/naming-convention': [
      'error',
      {
        selector: 'interface',
        format: ['PascalCase'],
      },
      {
        selector: 'typeAlias',
        format: ['PascalCase'],
      },
      {
        selector: 'class',
        format: ['PascalCase'],
      },
      {
        selector: 'function',
        format: ['camelCase', 'PascalCase'],
        leadingUnderscore: 'allow',
      },
      {
        selector: 'variable',
        format: ['camelCase', 'UPPER_CASE', 'PascalCase'],
      },
    ],
    // Consistency rules
    '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
    '@typescript-eslint/prefer-nullish-coalescing': 'warn', // Re-enabled with warning for v6 compatibility
    '@typescript-eslint/prefer-optional-chain': 'warn', // Consistent warning level
    '@typescript-eslint/no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      },
    ],
    '@typescript-eslint/explicit-function-return-type': 'off',
    // PROFESSIONAL CODE QUALITY RULES
    '@typescript-eslint/no-explicit-any': 'error',
    // Console logging: use structured logger (src/utils/logger.ts) in production code
    'no-console': ['error', { allow: ['warn'] }],
    // Architecture guardrail: keep Resend SDK strictly encapsulated in src/services/email.service.ts
    'no-restricted-imports': [
      'error',
      {
        paths: [
          {
            name: 'resend',
            message:
              'Use src/modules/email (index.ts) or getService("email") instead of importing resend directly.',
          },
        ],
      },
    ],
    // Architecture guardrail: enforce Prisma singleton factory across production code
    'no-restricted-syntax': [
      'error',
      {
        selector: 'NewExpression[callee.name="PrismaClient"]',
        message:
          'Use getPrisma() from src/utils/prisma-factory instead of instantiating new PrismaClient() directly.',
      },
    ],
    // v8 new strict rules - disabled for now, enable incrementally
    '@typescript-eslint/no-require-imports': 'off',
    '@typescript-eslint/no-unsafe-function-type': 'off',
    // ADDITIONAL PROFESSIONAL STANDARDS
    complexity: ['warn', 10], // Cyclomatic complexity
    'max-depth': ['warn', 3], // Max nesting depth
    'max-lines-per-function': ['warn', 50], // Function size limit
    'no-magic-numbers': ['warn', { ignore: [0, 1, -1, 100, 404, 401, 500] }],
    'prefer-const': 'error',
    'no-var': 'error',
  },
  env: {
    node: true,
    es6: true,
  },
  overrides: [
    {
      files: ['*.js', '*.cjs', '*.mjs'],
      parserOptions: {
        project: null,
      },
      rules: {
        // Disable type-aware rules for plain JS files
        '@typescript-eslint/no-unsafe-assignment': 'off',
        '@typescript-eslint/no-unsafe-call': 'off',
        '@typescript-eslint/no-unsafe-member-access': 'off',
        '@typescript-eslint/no-unsafe-return': 'off',
        '@typescript-eslint/no-unsafe-argument': 'off',
        '@typescript-eslint/restrict-template-expressions': 'off',
        '@typescript-eslint/no-floating-promises': 'off',
        '@typescript-eslint/require-await': 'off',
        '@typescript-eslint/no-misused-promises': 'off',
        '@typescript-eslint/await-thenable': 'off',
        '@typescript-eslint/unbound-method': 'off',
        '@typescript-eslint/prefer-nullish-coalescing': 'off',
        '@typescript-eslint/prefer-optional-chain': 'off',
        '@typescript-eslint/naming-convention': 'off',
        '@typescript-eslint/consistent-type-definitions': 'off',
      },
    },
    {
      files: ['**/*.test.ts', '**/*.spec.ts', '**/__tests__/**/*'],
      env: {
        jest: true,
      },
      rules: {
        // Relax rules that are noisy in test files
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/consistent-type-definitions': 'off',
        '@typescript-eslint/naming-convention': 'off',
        'no-magic-numbers': 'off',
        'max-lines-per-function': 'off',
        'no-console': 'off',
        complexity: 'off',
        'max-depth': 'off',
        // Keep these enforced in tests
        // '@typescript-eslint/no-unused-vars': 'error',
        // 'prefer-const': 'error',
        // 'no-var': 'error',
      },
    },
    {
      files: ['src/scripts/**/*'],
      rules: {
        // Scripts are CLI utilities — console output is expected
        'no-console': 'off',
        'max-lines-per-function': 'off',
      },
    },
    {
      files: ['src/utils/logger.ts'],
      rules: {
        // Logger uses console internally by design (outputs to stdout for transports)
        'no-console': 'off',
      },
    },
    {
      files: ['src/services/email.service.ts', '**/*.test.ts', '**/*.spec.ts'],
      rules: {
        // Only the cross-cutting email transport adapter (and tests) may import resend directly
        'no-restricted-imports': 'off',
      },
    },
    {
      files: [
        'src/utils/prisma-factory.ts',
        'src/scripts/**/*',
        '**/*.test.ts',
        '**/*.spec.ts',
        '**/__tests__/**/*',
      ],
      rules: {
        'no-restricted-syntax': 'off',
      },
    },
  ],
};
