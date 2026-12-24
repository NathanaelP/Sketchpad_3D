const { test, expect, SCREENS } = require('./app');

for (const [name, viewport] of Object.entries(SCREENS)) {
  test.describe(name, () => {
    test.use({ viewport });

    test('shape dropdown opens, picks each shape, and closes', async ({ app, page }) => {
      const menu = page.locator('#shape-dropdown-menu');
      for (const [tool, label] of [['circle', 'Circle ▾'], ['line', 'Line ▾'], ['rect', 'Rect ▾']]) {
        await page.tap('#shape-dropdown-btn');
        await expect(menu).toBeVisible();
        await page.tap(`#shape-dropdown-menu [data-tool=${tool}]`);
        await expect(menu).toBeHidden();
        await expect(page.locator('#shape-dropdown-btn')).toHaveText(label);
      }
    });

    test('tapping outside the dropdown closes it without drawing', async ({ app, page }) => {
      await page.tap('#shape-dropdown-btn');
      await page.touchscreen.tap(viewport.width - 60, viewport.height - 60);
      await expect(page.locator('#shape-dropdown-menu')).toBeHidden();
      await app.tapAt(0.6, 0.6); // would finish a line if the first tap had started one
      expect((await app.sketch()).strokes).toHaveLength(0);
    });

    test('every button stays on-screen, even with Extrude showing', async ({ app, page }) => {
      await app.selectedSquare();
      const buttons = page.locator('.tool-group > .tool-btn, #shape-dropdown-btn, .toolbar-right button, #extrude-btn');
      expect(await buttons.count()).toBe(11);
      for (const button of await buttons.all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
    });

    test('Extrude panel is on-screen and clear of the view gizmo', async ({ app, page }) => {
      await app.selectedSquare();
      await page.tap('#extrude-btn');
      const bar   = await page.locator('#coord-bar').boundingBox();
      const gizmo = await page.locator('#view-gizmo').boundingBox();
      expect(bar.x).toBeGreaterThanOrEqual(0);
      expect(bar.x + bar.width).toBeLessThanOrEqual(gizmo.x);
    });
  });
}
