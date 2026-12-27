// Erase can't be undone, so it must only ever take what the user can see and tapped.
const { test, expect } = require('./app');

test('Erase takes the object in front, never one hidden behind it', async ({ app }) => {
  await app.line([-0.5, -0.5], [0.5, -0.5]);       // behind the solid
  await app.cube();
  await app.addPlane('front');
  await app.movePlane('z', 2.5);
  await app.line([-0.6, -0.6, 2.5], [0.6, -0.6, 2.5]); // in front of the solid
  await app.tool('erase');

  await app.tapAt(0.3, -0.6, 2.5);
  let sketch = await app.sketch();
  expect(sketch.strokes, 'the front line goes first').toHaveLength(2);
  expect(sketch.solids).toHaveLength(1);

  await app.tapAt(0.3, -0.45, 1);
  sketch = await app.sketch();
  expect(sketch.solids, 'then the solid').toHaveLength(0);
  expect(sketch.strokes, 'and the line behind it survives').toHaveLength(2);
});

test('from behind, a solid without a bevel is erased before its own outline', async ({ app, page }) => {
  await app.selectedSquare();
  await page.tap('#extrude-btn');
  await page.uncheck('#extrude-bevel-enabled');
  await page.tap('#extrude-commit-btn');
  await page.evaluate(async () => {
    const { getCamera, getControls } = await import('/js/viewport.js');
    getCamera().position.set(0, 0, -9);
    getControls().target.set(0, 0, 0);
    getControls().update();
  });
  await app.tool('erase');
  await app.tapAt(0.97, 0.4);
  const { solids, strokes } = await app.sketch();
  expect(solids).toHaveLength(0);
  expect(strokes).toHaveLength(1);
});

test('Erase ignores shapes on a plane whose lines are hidden', async ({ app }) => {
  await app.selectedSquare();
  await app.toggleDrawings();
  await app.tool('erase');
  await app.tapAt(0.6, 1);
  expect((await app.sketch()).strokes).toHaveLength(1);
});

test('Undo reverts a typed change that was never confirmed with Enter', async ({ app, page }) => {
  await app.line([-1.5, -2], [0.5, -2]);
  await app.tool('annotate');
  await app.tapAt(-0.5, -2);
  await page.fill('#dim-length-input', '1');
  await page.tap('#undo-btn');
  const { strokes } = await app.sketch();
  expect(strokes, 'the line itself is kept').toHaveLength(1);
  expect(strokes[0].points).toEqual([[-1.5, -2, 0], [0.5, -2, 0]]);
});

test('one Ctrl+Z undoes one step', async ({ app, page }) => {
  await app.line([-1.5, -2], [1.5, -2]);
  await app.line([-1.5, -3], [1.5, -3]);
  await page.keyboard.press('Control+z');
  expect((await app.sketch()).strokes).toHaveLength(1);
});
