const { test, expect, SCREENS } = require('./app');

for (const [name, viewport] of Object.entries(SCREENS)) {
  test.describe(name, () => {
    test.use({ viewport });

    test('extrude a shape, select the solid, then erase it', async ({ app, page }) => {
      await app.cube();
      let sketch = await app.sketch();
      expect(sketch.solids).toHaveLength(1);
      expect(sketch.solids[0].selected, 'a new solid is ready to adjust').toBe(true);

      await app.tool('select');
      await page.touchscreen.tap(viewport.width * 0.12, viewport.height * 0.85); // empty space
      expect((await app.sketch()).solids[0].selected).toBe(false);
      await app.tapAt(0.5, -0.5, 1);
      sketch = await app.sketch();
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

test.describe('dragging a solid', () => {
  test('its sketch and any linked line come along, and undo puts all three back', async ({ app, page }) => {
    await app.cube();
    await app.line([-1.5, -3], [-1, -1]); // ends on the square's first corner
    await app.tool('select');
    expect((await app.sketch()).strokes.map(s => s.links)).toEqual([1, 1]);

    await app.drag([0.5, -0.5, 1], [1, 0.5, 1]);
    const { solids: [solid], strokes: [square, line] } = await app.sketch();
    expect(solid.min).toEqual([-0.58, -0.08, -0.08]);
    expect(solid.max).toEqual([1.58, 2.08, 1.08]);
    expect(square.points).toEqual([[-0.5, 0, 0], [1.5, 0, 0], [1.5, 2, 0], [-0.5, 2, 0]]);
    expect(line.points).toEqual([[-1.5, -3, 0], [-0.5, 0, 0]]);

    await app.open();
    expect((await app.sketch()).solids[0].min, 'saved').toEqual(solid.min);

    await app.tool('select');
    await app.drag([1, 0.5, 1], [0.5, -0.5, 1]);
    await page.tap('#undo-btn');
    expect((await app.sketch()).solids[0].min, 'undone').toEqual(solid.min);
  });

  test('one undo reverses a whole drag', async ({ app, page }) => {
    await app.cube();
    const before = await app.sketch();
    await app.drag([0.5, -0.5, 1], [1, 0.5, 1]);
    await page.tap('#undo-btn');
    expect(await app.sketch()).toEqual(before);
  });

  test('works on a Top plane and when seen edge-on', async ({ app, page }) => {
    await app.addPlane('top');
    await app.tool('rect');
    await app.tapAt(-1, 0, 1);
    await app.tapAt(1, 0, -1);
    await app.tool('select');
    await app.tapAt(0.6, 0, 1);
    await page.tap('#extrude-btn');
    await page.tap('#extrude-commit-btn');
    await app.drag([-0.5, 1.08, 0], [0.5, 1.08, 0.5]);
    expect((await app.sketch()).solids[0].min).toEqual([-0.08, -0.08, -0.58]);

    await page.evaluate(async () => {
      const { getCamera, getControls } = await import('/js/viewport.js');
      getCamera().position.set(0, 0.5, 9); // almost level with the plane
      getControls().target.set(0, 0.5, 0);
      getControls().update();
    });
    await app.drag([1, 0.5, 1.58], [0, 0.5, 1.58]);
    const { min } = (await app.sketch()).solids[0];
    expect(min[0], 'moved left').toBeCloseTo(-1.08, 1);
    expect(min[2], 'and not toward or away from you').toBeCloseTo(-0.58, 1);
  });

  test('a box sharing its corner comes along without being distorted', async ({ app, page }) => {
    await app.cube();
    await app.shape('rect', [1, -1], [1.75, -2.5]);
    const before = await app.sketch();
    expect(before.strokes.map(s => s.links)).toEqual([1, 1]);

    await app.tool('select');
    await app.drag([0.5, -0.5, 1], [0, 0, 1]);
    const { strokes: [, neighbor] } = await app.sketch();
    expect(neighbor.points).toEqual([[0.5, -0.5, 0], [1.25, -0.5, 0], [1.25, -2, 0], [0.5, -2, 0]]);

    await page.tap('#undo-btn');
    expect((await app.sketch()).strokes.map(s => s.points)).toEqual(before.strokes.map(s => s.points));
  });

  test('a shaky tap only selects it', async ({ app, page }) => {
    await app.cube();
    const before = await app.sketch();
    const [x, y] = await app.toScreen(0.5, -0.5, 1);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 8, y + 6);
    await page.mouse.up();
    expect(await app.sketch()).toEqual(before);
  });

  test('it moves by itself once its sketch is erased', async ({ app, page }) => {
    await app.cube();
    await page.keyboard.press('Control+a'); // selects strokes, not solids
    await page.keyboard.press('Delete');
    expect((await app.sketch()).strokes).toHaveLength(0);

    await app.drag([0.5, -0.5, 1], [1, -0.5, 1]);
    expect((await app.sketch()).solids[0].min).toEqual([-0.58, -1.08, -0.08]);
    await page.tap('#undo-btn');
    expect((await app.sketch()).solids[0].min).toEqual([-1.08, -1.08, -0.08]);
  });
});

test.describe('changing a solid later', () => {
  test('depth updates as you type, is saved, and undoes in one step', async ({ app, page }) => {
    await app.cube();
    await page.fill('#extrude-depth-input', '1.5');
    expect((await app.sketch()).solids[0].max[2]).toBe(1.58);
    await page.keyboard.press('Enter');
    expect((await app.saved()).solids[0].depth).toBe(1.5);

    await page.tap('#undo-btn');
    expect((await app.sketch()).solids[0].max[2]).toBe(1.08);
    await expect(page.locator('#extrude-depth-input')).toHaveValue('1');
    expect((await app.saved()).solids[0].depth).toBe(1);
  });

  test('the bevel can be resized or turned off', async ({ app, page }) => {
    await app.cube();
    await page.fill('#extrude-bevel-size', '0.2');
    expect((await app.sketch()).solids[0].max).toEqual([1.2, 1.2, 1.2]);
    await page.uncheck('#extrude-bevel-enabled');
    expect((await app.sketch()).solids[0].max).toEqual([1, 1, 1]);
    expect((await app.saved()).solids[0].bevelEnabled).toBe(false);
  });

  test('a blank or impossible value is ignored', async ({ app, page }) => {
    await app.cube();
    for (const value of ['', '0', '-2']) {
      await page.fill('#extrude-depth-input', value);
      expect((await app.sketch()).solids[0].depth).toBe(1);
    }
  });

  test('Extrude on a shape that already has a solid edits it instead of adding another', async ({ app, page }) => {
    await app.cube();
    await page.evaluate(async () => {
      const { getSolids } = await import('/js/drawing.js');
      getSolids()[0].meshRef.visible = false; // so the tap reaches the outline
    });
    await app.tapAt(0.6, 1);
    await page.tap('#extrude-btn');
    const { solids } = await app.sketch();
    expect(solids).toHaveLength(1);
    expect(solids[0].selected).toBe(true);
  });
});

test.describe('a solid follows its sketch', () => {
  // Resize the square under the solid with the Dim tool
  async function dimWidth(app, page, width, top = 1) {
    await app.tool('annotate');
    await app.tapAt(0.6, top);
    await page.fill('#dim-width-input', width);
    await page.keyboard.press('Enter');
  }

  test('when the sketch is resized, and back again on undo', async ({ app, page }) => {
    await app.cube();
    await dimWidth(app, page, '3');
    expect((await app.sketch()).solids[0].max).toEqual([1.58, 1.08, 1.08]);
    expect((await app.saved()).solids[0].shapePoints[0].x).toBe(-1.5);
    await page.tap('#undo-btn');
    expect((await app.sketch()).solids[0].max).toEqual([1.08, 1.08, 1.08]);
  });

  test('when a line linked to the sketch is moved', async ({ app, page }) => {
    await app.cube();
    await app.line([-1.5, -3], [-1, -1]);
    await app.tool('select');
    await app.tapAt(-1.25, -2);
    await page.fill('#coord-end-x', '-1.5');
    const { solids: [solid], strokes: [square] } = await app.sketch();
    expect(square.points).toEqual([[-1.5, -1, 0], [0.5, -1, 0], [0.5, 1, 0], [-1.5, 1, 0]]);
    expect(solid.min).toEqual([-1.58, -1.08, -0.08]);
    expect(solid.max).toEqual([0.58, 1.08, 1.08]);
  });

  test('a circle and a freehand loop too', async ({ app, page }) => {
    await app.tool('circle');
    await app.tapAt(0, 0);
    await app.tapAt(1, 0);
    await app.tool('select');
    await app.tapAt(0, -1);
    await page.tap('#extrude-btn');
    await page.tap('#extrude-commit-btn');
    await app.drag([-0.5, 0.5, 1.08], [-0.5, -0.5, 1.08]);
    const [{ min, max }] = (await app.sketch()).solids;
    expect([min[1], max[1]]).toEqual([-2.08, 0.08]);

    await page.evaluate(async () => {
      const { restoreStroke } = await import('/js/drawing.js');
      const points = [[-1.5, 2], [-0.5, 2], [-0.5, 3], [-1.5, 3], [-1.5, 2]].map(([x, y]) => ({ x, y, z: 0 }));
      const { getActivePlane } = await import('/js/planes.js');
      restoreStroke({ id: 'loop', planeId: getActivePlane().id, type: 'freehand', color: '#4FC3F7', points });
    });
    await app.tapAt(-1, 1.93);
    await page.tap('#extrude-btn');
    await page.tap('#extrude-commit-btn');
    const start = (await app.sketch()).solids[1];
    await app.drag([-1, 2.5, 1.08], [-0.5, 2.5, 1.08]);
    const end = (await app.sketch()).solids[1];
    expect(end.min[0]).toBeCloseTo(start.min[0] + 0.5, 2);
    expect(end.min[1]).toBeCloseTo(start.min[1], 2);
  });

  test('a sketch squashed flat leaves the last good solid', async ({ app, page }) => {
    await app.cube();
    await page.evaluate(async () => {
      const { getStrokes, movePlaneContents } = await import('/js/drawing.js');
      const [square] = getStrokes();
      square.points.forEach(p => { p.x = 0; });
      movePlaneContents(square.planeId, 0, 0, 0); // redraws everything on the plane
    });
    expect((await app.sketch()).solids[0].max).toEqual([1.08, 1.08, 1.08]);
  });

  test('unless an older sketch was saved with the two apart', async ({ app, page }) => {
    await app.cube();
    await page.evaluate(() => {
      const data = JSON.parse(localStorage.getItem('sketchpad_autosave'));
      data.strokes[0].points.forEach(p => { p.y -= 2.5; }); // moved before solids followed
      localStorage.setItem('sketchpad_autosave', JSON.stringify(data));
    });
    await app.open();
    await dimWidth(app, page, '3', -1.5);
    const { solids: [solid], strokes: [square] } = await app.sketch();
    expect(square.points[0][0], 'the sketch was resized').toBe(-1.5);
    expect(solid.max, 'the solid stayed put').toEqual([1.08, 1.08, 1.08]);
  });
});

test('hiding what is drawn on a plane hides its solids, and they stay hidden after a reload', async ({ app }) => {
  await app.cube();
  await app.toggleDrawings();
  let { solids: [solid] } = await app.sketch();
  expect(solid.visible).toBe(false);
  expect(solid.selected).toBe(false);

  await app.open();
  expect((await app.sketch()).solids[0].visible).toBe(false);
  for (const tool of ['select', 'erase']) {
    await app.tool(tool);
    await app.tapAt(0.5, -0.5, 1);
    [solid] = (await app.sketch()).solids;
    expect(solid.selected, `${tool} ignores a hidden solid`).toBe(false);
  }

  await app.toggleDrawings();
  expect((await app.sketch()).solids[0].visible).toBe(true);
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
