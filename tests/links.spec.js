// Lines snapped together at an endpoint stay together, however either one moves.
const fs = require('fs');
const { test, expect } = require('./app');

// Two connected lines: A from (-1.5,-2) to (0.5,-2), then B on to (1.5,-3.5)
async function twoLinkedLines(app) {
  await app.line([-1.5, -2], [0.5, -2]);
  await app.line([0.5, -2], [1.5, -3.5]);
  expect((await app.sketch()).strokes.map(s => s.links)).toEqual([1, 1]);
}

test('links survive a reload', async ({ app }) => {
  await twoLinkedLines(app);
  await app.open();
  expect((await app.sketch()).strokes.map(s => s.links)).toEqual([1, 1]);

  await app.tool('select');
  await app.tapAt(-0.5, -2);
  await app.drag([0.5, -2], [0.5, -1]);
  const [a, b] = (await app.sketch()).strokes;
  expect(a.points[1][1], 'A was reshaped').toBeGreaterThan(-1.3);
  expect(b.points[0], 'and B followed').toEqual(a.points[1]);
});

test('links survive export and import', async ({ app, page }) => {
  await twoLinkedLines(app);
  const download = page.waitForEvent('download');
  await page.evaluate(() => document.getElementById('export-json-btn').click());
  const buffer = fs.readFileSync(await (await download).path());

  await page.evaluate(() => localStorage.clear());
  await app.open();
  await page.setInputFiles('#import-file-input', { name: 'sketch.json', mimeType: 'application/json', buffer });
  await expect.poll(async () => (await app.sketch()).strokes.map(s => s.links)).toEqual([1, 1]);
});

test('resizing with Dim pulls the linked line, and undo puts both back', async ({ app, page }) => {
  await twoLinkedLines(app);
  await app.tool('annotate');
  await app.tapAt(-0.5, -2);
  await page.fill('#dim-length-input', '1');
  await page.keyboard.press('Enter');
  let [a, b] = (await app.sketch()).strokes;
  expect(a.points[1]).toEqual([0, -2, 0]);
  expect(b.points[0]).toEqual([0, -2, 0]);

  await page.tap('#undo-btn');
  [a, b] = (await app.sketch()).strokes;
  expect(a.points[1]).toEqual([0.5, -2, 0]);
  expect(b.points[0]).toEqual([0.5, -2, 0]);
});

test('typing coordinates pulls the linked line', async ({ app, page }) => {
  await twoLinkedLines(app);
  await app.tool('select');
  await app.tapAt(-0.5, -2);
  await page.fill('#coord-end-y', '-1');
  const [a, b] = (await app.sketch()).strokes;
  expect(a.points[1]).toEqual([0.5, -1, 0]);
  expect(b.points[0]).toEqual([0.5, -1, 0]);
});

test('dragging a group pulls a line linked from outside it, and undo restores all', async ({ app, page }) => {
  await app.line([-1.5, -1], [-1.5, -2]);
  await app.line([-1.5, -2], [-0.5, -2]);
  await app.line([-0.5, -2], [1.5, -3.5]);
  const before = (await app.sketch()).strokes.map(s => s.points);

  await app.tool('select');
  await app.tapAt(-1.5, -1.5);
  await page.keyboard.down('Control');
  await page.mouse.click(...await app.toScreen(-1, -2));
  await page.keyboard.up('Control');
  await app.drag([-1, -2], [-1, -1.5]);

  const [, b, c] = (await app.sketch()).strokes;
  expect(b.points[1][1], 'the group moved').toBeGreaterThan(-1.7);
  expect(c.points[0], 'the outside line followed').toEqual(b.points[1]);
  expect(c.points[1], 'its far end stayed put').toEqual([1.5, -3.5, 0]);

  await page.tap('#undo-btn');
  expect((await app.sketch()).strokes.map(s => s.points)).toEqual(before);
});

test('moving a plane pulls a line linked from another plane', async ({ app, page }) => {
  await app.line([-1.5, -1], [-1.5, -2]);
  await app.addPlane('top');
  await app.line([-1.5, -1], [1.5, 0, 2]);
  await page.evaluate(() => document.querySelector('.plane-row').click()); // back to the first plane
  await app.movePlane('x', 1);
  const [a, b] = (await app.sketch()).strokes;
  expect(a.planeId).not.toBe(b.planeId);
  expect(a.points[0]).toEqual([-0.5, -1, 0]);
  expect(b.points[0]).toEqual([-0.5, -1, 0]);
});

for (const [name, button] of [['duplicated', '#duplicate-btn'], ['mirrored', '#mirror-h-btn']]) {
  test(`a line can be snapped to a ${name} line, and is saved`, async ({ app, page }) => {
    await app.line([-1.5, -2], [-0.5, -2]);
    await app.tool('select');
    await app.tapAt(-1, -2);
    await page.evaluate(id => document.querySelector(id).click(), button);
    const copy = (await app.sketch()).strokes[1];

    await app.line(copy.points[1], [1.5, 2]);
    const { strokes } = await app.sketch();
    expect(strokes).toHaveLength(3);
    expect(strokes[2].links).toBe(1);
    expect((await app.saved()).strokes).toHaveLength(3);
  });
}

test('erasing a linked line leaves no dangling links', async ({ app }) => {
  await twoLinkedLines(app);
  await app.tool('erase');
  await app.tapAt(1, -2.75);
  const { strokes } = await app.saved();
  expect(strokes).toHaveLength(1);
  expect(strokes[0].endpointLinks).toEqual([]);
  expect(strokes[0].snapConnections).toEqual([]);
});
