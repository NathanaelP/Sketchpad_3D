// One bar is shared by four modes. Each must show only its own rows.
const { test, expect } = require('./app');

const LINE    = ['coord-row-end', 'coord-row-polar', 'coord-go'];
const SELECT  = ['coord-row-start', 'coord-row-end', 'coord-row-angle'];
const EXTRUDE = ['coord-row-extrude', 'coord-row-extrude-bevel', 'extrude-commit-btn'];

test('each mode shows only its own rows, in any order', async ({ app, page }) => {
  await app.tool('line');
  await app.tapAt(-1.5, -2);
  expect(await app.barRows()).toEqual(LINE);
  await app.tapAt(1.5, -2);

  await app.tool('annotate');
  await app.tapAt(0, -2);
  expect(await app.barRows()).toEqual(['coord-row-dim']);

  await app.tool('line');
  await app.tapAt(-1.5, -3);
  expect(await app.barRows()).toEqual(LINE);
  await app.tapAt(1.5, -3);

  await app.tool('select');
  await app.tapAt(0, -2);
  expect(await app.barRows()).toEqual(SELECT);

  await app.selectedSquare();
  await page.tap('#extrude-btn');
  expect(await app.barRows()).toEqual(EXTRUDE);

  await app.tool('annotate');
  await app.tapAt(0.6, 1);
  expect(await app.barRows()).toEqual(['coord-row-dim-rect']);
});

test('a solid shows its depth and bevel while selected', async ({ app }) => {
  await app.cube();
  expect(await app.barRows()).toEqual(EXTRUDE.slice(0, 2));
  await app.tapAt(-1.8, -2.6);
  expect(await app.barRows()).toEqual([]);
  await app.tapAt(0.5, -0.5, 1);
  expect(await app.barRows()).toEqual(EXTRUDE.slice(0, 2));
});

test('tapping empty space cancels Extrude', async ({ app, page }) => {
  await app.selectedSquare();
  await page.tap('#extrude-btn');
  await app.tapAt(-1.8, -2.6);
  expect(await app.barRows()).toEqual([]);
  await expect(page.locator('#extrude-btn')).toBeHidden();
});

test('switching tools cancels Extrude', async ({ app, page }) => {
  await app.selectedSquare();
  await page.tap('#extrude-btn');
  await app.tool('line');
  expect(await app.barRows()).toEqual([]);
});
