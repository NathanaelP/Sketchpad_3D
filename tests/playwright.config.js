const { defineConfig } = require('playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  fullyParallel: true,
  timeout: 30_000,
  reporter: 'list',
  use: {
    // Default screen: Galaxy S25 Ultra in Chrome, the primary test device
    viewport: { width: 412, height: 780 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block', // always test the files on disk, never a cached copy
    launchOptions: { args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] }, // WebGL without a GPU
  },
});
