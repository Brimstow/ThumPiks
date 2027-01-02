import { defineConfig, devices } from '@playwright/test';

const WEBGL_LAUNCH_ARGS = [
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];

/**
 * Playwright Configuration for E2E Tests
 * 
 * See https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  // Test directory
  testDir: './tests/e2e',
  
  // Maximum time one test can run
  timeout: 60 * 1000,
  
  // Run tests in files in parallel
  fullyParallel: false,
  
  // Fail the build on CI if you accidentally left test.only
  forbidOnly: !!process.env.CI,
  
  // Retry on CI only
  retries: process.env.CI ? 2 : 0,
  
  // Opt out of parallel tests on CI
  workers: process.env.CI ? 1 : 1,
  
  // Reporter to use
  reporter: [
    ['html', { outputFolder: 'playwright-report' }],
    ['list'],
    ['json', { outputFile: 'test-results/test-results.json' }],
  ],
  
  // Shared settings for all projects
  use: {
    // Base URL for tests
    baseURL: process.env.BASE_URL || 'http://localhost:8556',
    
    // Collect trace when retrying the failed test
    trace: 'on-first-retry',
    
    // Screenshot on failure
    screenshot: 'only-on-failure',
    
    // Video on first retry
    video: 'retain-on-failure',
    
    // Maximum time each action can take
    actionTimeout: 10 * 1000,
    
    // Navigation timeout
    navigationTimeout: 30 * 1000,
  },
  
  // Configure projects for major browsers
  projects: [
    {
      name: 'chromium',
      use: { 
        ...devices['Desktop Chrome'],
        // Run in headed mode to watch the test
        headless: false,
        // Slow down by 500ms per action to make it easier to watch
        launchOptions: {
          slowMo: 500,
        },
      },
      grepInvert: /@staging-smoke|@ci-mocked|@local-live|@live-ai/,
    },
    
    {
      name: 'firefox',
      grepInvert: /@staging-smoke|@ci-mocked|@local-live|@live-ai/,
      use: { 
        ...devices['Desktop Firefox'],
        headless: false,
        launchOptions: {
          slowMo: 500,
        },
      },
    },
    
    {
      name: 'webkit',
      grepInvert: /@staging-smoke|@ci-mocked|@local-live|@live-ai/,
      use: { 
        ...devices['Desktop Safari'],
        headless: false,
        launchOptions: {
          slowMo: 500,
        },
      },
    },
    
    // Headless mode for CI
    {
      name: 'chromium-headless',
      grepInvert: /@staging-smoke|@ci-mocked|@local-live|@live-ai/,
      use: { 
        ...devices['Desktop Chrome'],
        headless: true,
        launchOptions: {
          args: WEBGL_LAUNCH_ARGS,
        },
      },
    },

    // Track A: Deterministic route-mocked CI-safe suite (0 AI credits)
    {
      name: 'ci-mocked',
      grep: /@ci-mocked/,
      grepInvert: /@staging-smoke|@local-live|@live-ai/,
      retries: process.env.CI ? 1 : 0,
      timeout: 90 * 1000,
      use: {
        ...devices['Desktop Chrome'],
        headless: true,
        baseURL: process.env.BASE_URL || 'http://localhost:8556',
        trace: 'on-first-retry',
        launchOptions: {
          args: WEBGL_LAUNCH_ARGS,
        },
      },
    },

    // Track B: Local full-stack integration suite (real Express + Prisma, 0 AI credits).
    // Opt-in via RUN_LOCAL_LIVE=1 so unscoped `npm run test:e2e` / `npx playwright test` never mutates real avatars.
    ...(process.env.RUN_LOCAL_LIVE === '1'
      ? [
          {
            name: 'local-live',
            grep: /@local-live/,
            grepInvert: /@live-ai/,
            retries: 0,
            timeout: 90 * 1000,
            use: {
              ...devices['Desktop Chrome'],
              headless: true,
              baseURL: process.env.BASE_URL || 'http://localhost:8556',
              trace: 'retain-on-failure',
              launchOptions: {
                args: WEBGL_LAUNCH_ARGS,
              },
            },
          },
        ]
      : []),

    // Track C: Live Staging E2E smoke suite (Netlify + Railway Staging)
    {
      name: 'staging-smoke',
      grep: /@staging-smoke/,
      grepInvert: /@local-live|@live-ai/,
      retries: 0,
      timeout: 90 * 1000,
      use: {
        ...devices['Desktop Chrome'],
        headless: true,
        baseURL:
          process.env.STAGING_BASE_URL ||
          'https://staging--thumbnail-maker-studio.netlify.app',
        trace: 'retain-on-failure',
      },
    },
  ],
  
  // Run local dev server before starting tests
  // Uncomment if you want Playwright to start the servers automatically
  // webServer: [
  //   {
  //     command: 'npm run dev',
  //     port: 8550,
  //     timeout: 120 * 1000,
  //     reuseExistingServer: !process.env.CI,
  //   },
  //   {
  //     command: 'npm run dev:frontend',
  //     port: 8556,
  //     timeout: 120 * 1000,
  //     reuseExistingServer: !process.env.CI,
  //   },
  // ],
});
