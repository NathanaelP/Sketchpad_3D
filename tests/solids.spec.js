const { test, expect, SCREENS } = require('./app');

for (const [name, viewport] of Object.entries(SCREENS)) {
  test.describe(name, () => {
    test.use({ viewport });

    test('extrude a shape, select the solid, then erase it', async ({ app }) => {
      await app.cube();
      expect((await app.sketch()).solids).toHaveLength(1);
      expect(await app.barRows()).toEqual([]);

      await app.tapAt(0.5, -0.5, 1);
      let sketch = await app.sketch();
      expect(sketch.solids[0].selected, 'the solid is selected').toBe(true);
      expect(sketch.strokes[0].selected, 'not the outline under it').toBe(false);

      await app.tool('erase');
      await app.tapAt(0.5, -0.5, 1);
      sketch = await app.sketch();
      expect(sketch.solids).toHaveLength(0);
      expect(sketch.strokes, 'the sketch it came from is kept').toHaveLength(1);
      expect((await app.saved()).solids).toHaveLength(0);
    });
  });
}

test('Undo removes a new solid', async ({ app, page }) => {
  await app.cube();
  await page.tap('#undo-btn');
  const { solids, strokes } = await app.sketch();
  expect(solids).toHaveLength(0);
  expect(strokes).toHaveLength(1);
});

test.describe('solids and their plane', () => {
  test('typing a plane position moves its solid', async ({ app }) => {
    await app.cube();
    await app.movePlane('z', 1.5);
    const { solids, strokes } = await app.sketch();
    expect(solids[0].position).toEqual([0, 0, 1.5]);
    expect(strokes[0].points[0]).toEqual([-1, -1, 1.5]);
  });

  test('dragging a plane moves its solid, and it stays put after a reload', async ({ app }) => {
    await app.cube();
    await app.drag([1.05, 0, 0], [2.05, 0, 0]); // the red X arrow
    const { solids, strokes } = await app.sketch();
    expect(solids[0].position[0]).toBeGreaterThan(0.5);
    expect(strokes[0].points[0][0]).toBeCloseTo(-1 + solids[0].position[0], 1);

    await app.open();
    expect((await app.sketch()).solids[0].position).toEqual(solids[0].position);
  });

  test('deleting a plane deletes its solids', async ({ app, page }) => {
    await app.cube();
    await app.addPlane('top');
    await page.evaluate(() => document.querySelector('.del-btn').click());

    expect(await app.sketch()).toEqual({ strokes: [], solids: [] });
    const saved = await app.saved();
    expect(saved.planes).toHaveLength(1);
    expect(saved.solids).toHaveLength(0);
    const leftovers = await page.evaluate(async () => {
      const { getScene } = await import('/js/viewport.js');
      let count = 0;
      getScene().traverse(o => { if (o.geometry?.type === 'ExtrudeGeometry') count++; });
      return count;
    });
    expect(leftovers, 'nothing left in the 3D scene').toBe(0);
  });
});

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false });

  test('Enter commits, Delete removes, Escape cancels', async ({ app, page }) => {
    await app.selectedSquare();
    await page.click('#extrude-btn');
    await page.fill('#extrude-depth-input', '2');
    await page.keyboard.press('Enter');
    expect((await app.saved()).solids[0].depth).toBe(2);

    await app.tapAt(0.5, -0.5, 2);
    await page.keyboard.press('Delete');
    const { solids, strokes } = await app.sketch();
    expect(solids).toHaveLength(0);
    expect(strokes).toHaveLength(1);

    await app.tapAt(0.6, 1);
    await page.click('#extrude-btn');
    await page.keyboard.press('Escape');
    expect(await app.barRows()).toEqual([]);
  });
});
