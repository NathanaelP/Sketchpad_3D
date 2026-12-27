// Test fixture: opens the real app and drives it the way a finger would.
//
// The app and its libraries are served straight from disk, so no web server or internet
// connection is needed. Positions are given in sketch coordinates (the numbers on the grid),
// and converted to screen pixels, so tests work at any screen size.
const fs   = require('fs');
const path = require('path');
const base = require('playwright/test');

const APP_DIR = path.join(__dirname, '..');
const LIB_DIR = path.join(__dirname, 'node_modules');
const ORIGIN  = 'http://sketch.test';

const SCREENS = {
  'S25 Ultra':       { width: 412, height: 780 },
  'medium phone':    { width: 384, height: 750 },
  'small phone':     { width: 360, height: 640 },
  'phone landscape': { width: 880, height: 360 },
};

class App {
  constructor(page) { this.page = page; }

  async open() {
    await this.page.goto(ORIGIN);
    await this.page.locator('.plane-row').first().waitFor({ state: 'attached' });
    // Let the first frame render so the camera and canvas size are settled
    await this.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  }

  // ── Pointing ──────────────────────────────────────────────────────────────
  toScreen(x, y, z = 0) {
    return this.page.evaluate(async ([x, y, z]) => {
      const THREE = await import('three');
      const { getCamera } = await import('/js/viewport.js');
      const rect = document.getElementById('viewport-canvas').getBoundingClientRect();
      const cam  = getCamera();
      cam.updateMatrixWorld();
      const p = new THREE.Vector3(x, y, z).project(cam);
      return [(p.x + 1) / 2 * rect.width + rect.left, (1 - p.y) / 2 * rect.height + rect.top];
    }, [x, y, z]);
  }

  // Tap a point in the sketch. Fails if a button or panel is covering it.
  async tapAt(x, y, z = 0) {
    const [sx, sy] = await this.toScreen(x, y, z);
    const hit = await this.page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id ?? 'off-screen', [sx, sy]);
    if (hit !== 'viewport-canvas') throw new Error(`(${x}, ${y}, ${z}) can't be tapped: "${hit}" is in the way`);
    await this.page.touchscreen.tap(sx, sy);
  }

  async drag(from, to) {
    const a = await this.toScreen(...from), b = await this.toScreen(...to);
    const { mouse } = this.page;
    await mouse.move(...a);
    await mouse.down();
    await mouse.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    await mouse.move(...b);
    await mouse.up();
  }

  // ── Tools ─────────────────────────────────────────────────────────────────
  async tool(name) {
    if (['line', 'rect', 'circle'].includes(name)) {
      await this.page.tap('#shape-dropdown-btn');
      await this.page.tap(`#shape-dropdown-menu [data-tool=${name}]`);
    } else {
      await this.page.tap(`.tool-group > [data-tool=${name}]`);
    }
  }

  async line(from, to) {
    await this.tool('line');
    await this.tapAt(...from);
    await this.tapAt(...to);
  }

  // Two opposite corners of a rectangle, or a circle's center and a point on its edge
  async shape(type, from, to) {
    await this.tool(type);
    await this.tapAt(...from);
    await this.tapAt(...to);
  }

  // A 2×2 square around the origin, selected
  async selectedSquare() {
    await this.shape('rect', [-1, -1], [1, 1]);
    await this.tool('select');
    await this.tapAt(0.6, 1); // off-center: the plane's move arrow covers the middle
  }

  // The square, extruded to z = 1 and left selected. Its bevel adds 0.08 on every side.
  async cube() {
    await this.selectedSquare();
    await this.page.tap('#extrude-btn');
    await this.page.tap('#extrude-commit-btn');
  }

  async addPlane(orientation) {
    await this.page.evaluate(o => {
      document.getElementById('add-plane-btn').click();
      document.querySelector(`.orient-btn[data-orient=${o}]`).click();
    }, orientation);
  }

  // The ✎ button in the side panel: hide or show what's drawn on the first plane
  async toggleDrawings() {
    await this.page.evaluate(() => document.querySelector('.vis-btn[title="Toggle lines and solids"]').click());
  }

  // Type a position into the active plane's X/Y/Z fields
  async movePlane(axis, value) {
    await this.page.evaluate(([axis, value]) => {
      const input = document.getElementById(`plane-pos-${axis}`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }, [axis, value]);
  }

  // ── Reading the result ────────────────────────────────────────────────────
  // Everything in the live sketch, rounded to 2 decimals
  sketch() {
    return this.page.evaluate(async () => {
      const { getStrokes, getSolids } = await import('/js/drawing.js');
      const round = n => +n.toFixed(2) + 0;
      return {
        strokes: getStrokes().map(s => ({
          type: s.type,
          planeId: s.planeId,
          points: s.points.map(p => [p.x, p.y, p.z].map(round)),
          links: s.endpointLinks.length,
          selected: s.selected,
        })),
        solids: getSolids().map(s => {
          s.meshRef.geometry.computeBoundingBox();
          s.meshRef.updateMatrixWorld();
          const { min, max } = s.meshRef.geometry.boundingBox.clone().applyMatrix4(s.meshRef.matrixWorld);
          return {
            position: s.meshRef.position.toArray().map(round),
            min: min.toArray().map(round), // opposite corners of the space it fills, bevel included
            max: max.toArray().map(round),
            depth: s.depth,
            selected: s.meshRef.material.emissive.getHex() !== 0,
            visible: s.meshRef.visible,
          };
        }),
      };
    });
  }

  saved() {
    return this.page.evaluate(() => JSON.parse(localStorage.getItem('sketchpad_autosave')));
  }

  // IDs of the rows showing in the bar under the toolbar
  barRows() {
    return this.page.evaluate(() => {
      const bar = document.getElementById('coord-bar');
      if (getComputedStyle(bar).display === 'none') return [];
      return [...bar.children].filter(el => getComputedStyle(el).display !== 'none').map(el => el.id);
    });
  }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };

async function serveFromDisk(page) {
  await page.route(`${ORIGIN}/**`, route => {
    const { pathname } = new URL(route.request().url());
    const file = path.join(APP_DIR, pathname === '/' ? 'index.html' : pathname);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file, contentType: TYPES[path.extname(file)] });
  });

  await page.route('https://unpkg.com/**', route => {
    const [, name, version, file] = route.request().url().match(/unpkg\.com\/([^@]+)@([^/]+)\/(.*)/);
    const installed = require(path.join(LIB_DIR, name, 'package.json')).version;
    if (installed !== version) {
      throw new Error(`The app loads ${name}@${version} but the tests have ${installed}. Update tests/package.json.`);
    }
    return route.fulfill({ path: path.join(LIB_DIR, name, file), contentType: 'text/javascript' });
  });
}

const test = base.test.extend({
  app: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await serveFromDisk(page);
    const app = new App(page);
    await app.open();
    await use(app);
    base.expect(errors, 'the app should not throw errors').toEqual([]);
  },
});

module.exports = { test, expect: base.expect, SCREENS };
