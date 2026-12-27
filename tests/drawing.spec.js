const fs = require('fs');
const { test, expect } = require('./app');

test('a line is drawn exactly from one end to the other', async ({ app, page }) => {
  await app.line([-1.5, -3], [1.5, 2]);
  const drawn = await page.evaluate(async () => {
    const { getStrokes } = await import('/js/drawing.js');
    const [{ lineRef, points: [start, end] }] = getStrokes();
    const dir = { x: end.x - start.x, y: end.y - start.y };
    const { array } = lineRef.geometry.attributes.instanceStart.data;
    const along = [];
    for (let i = 0; i < array.length; i += 3) {
      along.push(((array[i] - start.x) * dir.x + (array[i + 1] - start.y) * dir.y) / (dir.x ** 2 + dir.y ** 2));
    }
    return { from: Math.min(...along), to: Math.max(...along) };
  });
  // 0 is the first point tapped and 1 is the second
  expect(drawn.from).toBeCloseTo(0, 5);
  expect(drawn.to).toBeCloseTo(1, 5);
});

test.describe('snapping to the edge of a shape', () => {
  // Draw a line from near the edge and return where it really started
  async function lineFrom(app, near) {
    await app.line(near, [1.5, -4.25]);
    const { strokes } = await app.sketch();
    expect(strokes.at(-1).links, 'an edge has no point to link to').toBe(0);
    return strokes.at(-1).points[0];
  }

  test('all the way around a circle', async ({ app }) => {
    await app.shape('circle', [0, -1.5], [1, -1.5]);
    for (const angle of [90, 135, 180, 270]) {
      const [cos, sin] = [Math.cos(angle * Math.PI / 180), Math.sin(angle * Math.PI / 180)];
      const [x, y] = await lineFrom(app, [1.07 * cos, -1.5 + 1.07 * sin]);
      expect(Math.hypot(x, y + 1.5), `at ${angle}°`).toBeCloseTo(1, 2);
      await app.page.tap('#undo-btn');
    }
  });

  test('on every side of a rectangle', async ({ app }) => {
    await app.shape('rect', [-1, -3], [1, -1]);
    for (const [near, edge] of [
      [[0, -3.07], [0, -3, 0]], [[1.07, -2], [1, -2, 0]], [[0, -0.93], [0, -1, 0]], [[-1.07, -2], [-1, -2, 0]],
    ]) {
      expect(await lineFrom(app, near)).toEqual(edge);
      await app.page.tap('#undo-btn');
    }
  });
});

test('SVG export matches what is on screen', async ({ app, page }) => {
  await app.shape('rect', [-1, -1], [1, 1]);
  await app.shape('circle', [0, -3], [1, -3]);
  await page.evaluate(async () => { (await import('/js/drawing.js')).getStrokes()[1].strokeColor = '#ffffff'; });
  const download = page.waitForEvent('download');
  await page.evaluate(() => document.getElementById('export-svg-btn').click());
  const svg = fs.readFileSync(await (await download).path(), 'utf8');

  const [rect, circle] = [...svg.matchAll(/<path d="([^"]+)" stroke="([^"]+)"/g)].map(([, d, color]) => ({
    color,
    closed: d.endsWith('Z'),
    points: d.match(/-?[\d.]+,-?[\d.]+/g).map(p => p.split(',').map(Number)),
  }));

  // The SVG covers the canvas, which starts below the toolbar
  const { x: left, y: top } = await page.locator('#viewport-canvas').boundingBox();
  const onPage = async (x, y) => { const [sx, sy] = await app.toScreen(x, y); return [sx - left, sy - top]; };
  const expectNear = (point, want) => want.forEach((v, i) => expect(Math.abs(point[i] - v)).toBeLessThan(0.1));

  expect(rect.closed).toBe(true);
  expect(rect.points).toHaveLength(4);
  expectNear(rect.points[0], await onPage(-1, -1));
  expectNear(rect.points[2], await onPage(1, 1));

  expect(circle.closed).toBe(true);
  expect(circle.color, 'its own color, not the plane\'s').toBe('#ffffff');
  expectNear(circle.points[0],  await onPage(1, -3));
  expectNear(circle.points[16], await onPage(0, -2));
  expectNear(circle.points[32], await onPage(-1, -3));
});

test('undoing a circle move puts back its size as well as its place', async ({ app, page }) => {
  await app.shape('circle', [-0.5, -2], [0.5, -2]);
  await app.tool('select');
  await app.tapAt(-0.5, -3);
  await app.drag([-0.5, -2], [-0.5, -1]);
  await page.tap('#undo-btn');
  expect((await app.sketch()).strokes[0].points).toEqual([[-0.5, -2, 0], [0.5, -2, 0]]);
});

test('a line can still be snapped to the middle of another', async ({ app }) => {
  await app.line([-1.5, -2], [1.5, -2]);
  await app.line([0.03, -2.03], [0.5, -3.5]);
  const [, second] = (await app.sketch()).strokes;
  expect(second.points[0][1], 'it starts on the first line').toBe(-2);
  expect(second.links).toBe(0);
});
