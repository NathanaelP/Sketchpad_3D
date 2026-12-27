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

test('a line can still be snapped to the middle of another', async ({ app }) => {
  await app.line([-1.5, -2], [1.5, -2]);
  await app.line([0.03, -2.03], [0.5, -3.5]);
  const [, second] = (await app.sketch()).strokes;
  expect(second.points[0][1], 'it starts on the first line').toBe(-2);
  expect(second.links).toBe(0);
});
