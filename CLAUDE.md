# 3D Sketch Pad — Project Blueprint

## What This App Is

A lightweight, touch-first 3D concept sketching tool that runs entirely in the browser.
It is designed to fill the gap between flat 2D paper sketching and full parametric CAD.
The goal is quick, intuitive ideation — letting a designer or maker place sketch planes
in 3D space and draw on them with their finger to visualize how a shape looks and feels
from all angles, without needing Onshape, Fusion 360, or any installed software.

Target users: makers, hobbyists, designers, and anyone who struggles to visualize
3D form from flat sketches.

Target devices: Android phones and tablets, iPhone and iPad, desktop browsers.
Primary test device: Samsung S25 Ultra (Chrome on Android).

---

## Tech Stack

- Vanilla HTML5, CSS3, JavaScript (ES6 modules)
- Three.js (loaded from CDN) — 3D viewport, scene, camera, rendering
- Three.js addons: `Line2`, `LineMaterial`, `LineGeometry` — thick line rendering
- Hammer.js (loaded from CDN) — unified touch and gesture handling
- No build tools, no frameworks, no npm required for runtime
- Hosted on GitHub Pages as a PWA (installable to home screen)
- Offline capable via service worker

---

## File Structure

```
/3d-sketch-pad
│
├── index.html              ← HTML shell, loads all scripts and styles
├── manifest.json           ← PWA manifest
├── site.webmanifest        ← PWA webmanifest (Apple/Android compatibility)
├── service-worker.js       ← Offline caching
├── styles.css              ← All application styles
├── CLAUDE.md               ← This file
│
├── js/
│   ├── main.js             ← App entry point, initialization, wires modules together
│   ├── viewport.js         ← Three.js scene, camera, renderer, orbit controls
│   ├── planes.js           ← Sketch plane creation, management, color assignment
│   ├── drawing.js          ← All drawing/editing tools, endpoint links, undo, extruded solids
│   ├── curves.js           ← Bezier/Catmull-Rom spline math, control point logic
│   ├── snap.js             ← Snap detection (endpoint snap, line snap)
│   ├── ui.js               ← Side panel, plane list, toolbar, UI interactions
│   ├── storage.js          ← Save/load sketches (localStorage + JSON export)
│   ├── svg-export.js       ← Flatten visible strokes to a 2D SVG
│   └── view-gizmo.js       ← Axis widget (top-right) — tap to snap the camera to a view
│
├── tests/                  ← Browser tests (development only — see Testing)
│
└── icons/
    ├── icon-192.png
    └── icon-512.png
```

Each JS file has one clear job. Do not mix concerns between files.
When modifying behavior, identify the correct file first before editing.

---

## UI Layout

### Main Viewport
- Full screen Three.js canvas
- One finger drag = orbit camera
- Two finger pinch = zoom
- Three.js OrbitControls handles camera navigation

### Toolbar (top bar, always visible)
- App name / logo left side (hidden on mobile screens ≤599px CSS width)
- Active tool indicator — hidden on mobile to save space
- Tool buttons: **Orbit**, **Select**, **Line ▾**, **Free**, **Erase**, **Dim**
- **Line ▾** is a dropdown holding Line, Rect, and Circle; its label shows the last shape used
- Snap toggle button (🧲) — toggles snapping on/off, glows blue when active
- **Dup** button — duplicates the selected stroke
- Undo button (↩)
- Menu/hamburger button to open side panel

**Mobile responsive**: On screens ≤599px, non-essential elements are hidden and buttons
are compacted, and again at ≤405px, so everything fits down to 360px wide. There is **no
spare width**: don't add toolbar buttons. Put actions that depend on a selection in a
floating button over the canvas instead, like Extrude.

### Floating Extrude Button
`#extrude-btn` sits in the bottom-right corner and appears only while a closed shape is
selected. It stays in the corner because bottom-center covers the drawing in landscape.

### Coordinate Bar
One bar under the toolbar is shared by Line, Select, Dim, and Extrude. Always open it with
`openCoordBar([ids])`, which shows exactly those rows and hides every other mode's.
`hideCoordBar()` closes it and cancels a pending extrude.

**Dropdown stacking:** `#dropdown-overlay` catches taps outside the open menu. It must keep
a z-index *below* `#toolbar` (20). The toolbar is its own stacking context, so nothing
inside it can rise above an overlay that outranks the toolbar.

### Side Panel (collapsible, slides in from left)
- Collapsed by default on mobile — a visible tab or arrow stays on screen
- Open by default on desktop (≥900px)
- Line width slider (1–12px) at top of panel
- Plane management list below:
  - Color swatch dot
  - Plane name (tap to rename inline)
  - Lines and solids visibility toggle (✎ pencil icon)
  - Grid visibility toggle (👁 eye icon)
  - Delete button (🗑 trash icon) — shown only when >1 plane exists
  - Active plane highlighted
  - Tap row to make that plane active drawing surface
- Bottom of panel:
  - "+ Add Plane" button → reveals orientation picker
  - Orientation picker: Front, Top, Right
- Panel overlays the canvas on mobile, pushes canvas on desktop

### Color Theme
- Dark UI (deep gray/charcoal background) — reduces eye strain, makes colored
  sketch lines pop visually
- Toolbar and panel use semi-transparent dark surfaces
- Sketch lines are bright and saturated so they read clearly against the 3D grid

---

## Sketch Planes

Each plane is a flat 3D surface in the scene with a visible grid.
Planes are color coded — all lines drawn on a plane share its color.

Default plane colors (assign in order as planes are added):
1. Blue (#4FC3F7)
2. Red (#EF5350)
3. Green (#66BB6A)
4. Orange (#FFA726)
5. Purple (#AB47BC)
6. Teal (#26C6DA)

Orientation presets (implemented):
- **Front** — faces the camera on Z axis (XY plane, group rotation: none)
- **Top** — horizontal, XZ plane (group rotationX: -π/2)
- **Right** — faces right, YZ plane (group rotationY: π/2)
- Custom — supported by `setPlaneRotation()` in planes.js, but no UI exposes it (see Phase 6)

Planes are stored as objects:
```javascript
{
  id: "plane_001",
  name: "Front",
  color: "#4FC3F7",
  visible: true,       // grid + mesh visibility
  linesVisible: true,  // visibility of the strokes and solids on this plane
  active: false,
  orientation: "front",             // "front" | "top" | "right"
  normal: { x: 0, y: 0, z: 1 },    // derived from orientation preset
  position: { x: 0, y: 0, z: 0 },  // plane center in 3D space
  threeObject: null,   // THREE.Group (mesh + grid)
  meshRef: null        // THREE.Mesh inside the group (raycaster target)
}
```

### Plane Intersection — Infinite Plane Fallback
When the camera is nearly edge-on to a plane (e.g. Top or Right planes viewed from
certain angles), the finite 10×10 mesh may not be hit by raycasting.
`getPlaneIntersection()` in drawing.js first tries to hit the finite mesh; if that
misses, it falls back to `raycaster.ray.intersectPlane(THREE.Plane)` using the world
normal derived via `getWorldQuaternion`. This ensures you can always draw on any plane.

---

## Drawing System

### Tool Modes
- **Select** — tap/click strokes to select them, drag control points to reshape.
  Delete/Backspace key deletes the selected stroke.
- **Line** — tap to place start point, tap to place end point, draws straight line.
  Start point snaps at pointerdown (not pointerup) for mobile reliability.
- **Free** (Freehand) — drag finger continuously, captures path as raw points.
  Freehand loop closure: if end point is within snap radius of start, snaps closed.
- **Erase** — tap any stroke or solid to delete it immediately. Not undoable. Drags are
  ignored (only taps shorter than TAP_MOVE_THRESHOLD delete). Because it can't be undone,
  it takes whichever object is in front (`pickFrontmost()`) and ignores hidden strokes.
  Erasing a solid keeps the sketch it came from.

### Line Rendering — Line2 / LineMaterial
WebGL ignores `LineBasicMaterial.linewidth` on all platforms except macOS.
All strokes are rendered using `Line2` + `LineMaterial` + `LineGeometry` from
`three/addons/lines/` which implement thick lines via a screen-space geometry technique.
Line width is adjustable per-session via the side panel slider (1–12px, default 3px).

### Freehand to Spline Conversion
When a freehand stroke ends:
1. Raw touch points are captured during the drag
2. Ramer-Douglas-Peucker algorithm simplifies them to key points (epsilon ~2-4px)
3. Simplified points become Catmull-Rom spline control points
4. Spline is rendered as a smooth curve through those points
5. Control point handles appear for editing

Use Catmull-Rom (not Bezier) as the default curve type because the curve passes
directly through each control point, which feels natural and intuitive.

### Stroke Data Structure
```javascript
{
  id: "stroke_001",
  planeId: "plane_001",
  type: "freehand",           // "line" | "freehand" | "rect" | "circle"
  color: "#4FC3F7",           // inherited from plane
  strokeColor: null,          // per-stroke color override (null = use plane color)
  points: [                   // world-space points; semantics differ by type:
    // line/freehand: Catmull-Rom control points (2 for line, N for freehand)
    // rect: 4 world-space corners [TL, TR, BR, BL] (geometry closes the loop)
    // circle: [centerPoint, rimPoint] — geometry computed from these 2 on demand
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 2, z: 0 },
  ],
  snapConnections: [],        // IDs of connected strokes
  endpointLinks: []           // [{ targetId, myIndex, theirIndex }] — see Linked Endpoints
}
```

**Geometry notes:**
- `line` / `freehand`: `buildLineObject` applies Catmull-Rom smoothing
- Always smooth through `catmullRomCurve()`, never `CatmullRomCurve3` directly: with exactly two
  points, Three.js overshoots the start by about 2% of the line's length
- `rect`: geometry = `[...points, points[0]]` passed directly (no smoothing)
- `getDrawnPoints(stroke)` in curves.js returns the points a stroke is really drawn through. Use it
  when the visible shape matters (SVG export, snapping): `points` holds only a circle's center and rim
- `circle`: geometry = 65 world-space points computed via `computeCircleGeometry(center, rim, plane)` — stored as 2 semantic points only; recomputed on every `regenerateStrokeGeometry` call

---

## Snap System

Snap radius: **36px** (increased from 24px for fingertip comfort on high-DPI mobile)

### Snap Toggle
A 🧲 button in the toolbar enables/disables snapping globally. State is reflected
visually (blue glow = on, dimmed = off). Default: on.

### Snap on Start
- At **pointerdown** (not pointerup), check proximity to existing endpoints and lines
- Capture the snap candidate in `pendingLineStartSnap`
- When the tap is confirmed at pointerup, use `pendingLineStartSnap` as the start point
- Capturing at pointerdown is critical on mobile: the finger may drift 8–15px between
  press and release, so lift position is unreliable for snap detection

### Snap on End
- At pointerup (stroke end), check proximity to existing endpoints and lines
- If within snap radius, snap end point to target
- Update snapConnections on both strokes

### Freehand Loop Closure
- At freehand pointerup, project `rawPoints3D[0]` (first raw point) to screen space
- If end pointer is within snap radius of that screen projection, snap end to start
- This closes the shape cleanly when the user draws a closed loop

### Linked Endpoints
- Snapping an endpoint onto another stroke's endpoint links the two points in both
  directions via `endpointLinks`; moving either one moves the other
- This holds however the stroke moves: handle drag, group drag, typed coordinates, Dim
  resize, plane move, and undo of any of these
- What can be linked: both ends of a line or freehand stroke, all four corners of a rect, and the
  center and rim point of a circle. Drawing any shape onto one of these links it
- A linked line stretches: only the linked end moves. A linked **rect or circle is carried as a
  whole**, so it keeps its shape, and anything attached to it comes along. Dragging a shape's own
  handle still reshapes it
- `followLinks([{ stroke, index }])` does all of this for points that have just moved, through
  chains and loops. `pullLinkedStrokes(ids)` calls it for whole strokes — call it after any new
  code that moves strokes. `moveHandle()` moves one control point and its links
- Links may cross planes, but only where the points really meet. A rect or circle always stays on
  its own plane, so snapping one to a point off that plane lines it up without linking
- Snapping to the *middle* of a line, or to the edge of a rect or circle, does not create a link
- There is no way to unlink yet, except to erase. Drawing with 🧲 off avoids linking
- Links are saved in autosave and JSON export. Every stroke must have an `endpointLinks`
  array, even an empty one, including copies
- Call `removeLinksTo(stroke)` whenever a stroke is deleted

### Visual Feedback
- Highlight nearest snappable point with a glowing ring while drawing
- Snap radius may need tuning — 36px is the current value (set `SNAP_RADIUS_PX` in drawing.js)

### Proximity Detection
- Snap functions in snap.js operate on world-space coordinates (all planes work)
- Project 3D points to screen space for pixel-distance snap radius check
- `Line2` raycasting uses the built-in `raycast()` method (no `raycaster.params.Line` override)

---

## Control Points

After any stroke is drawn, it has editable control points.

In Select mode:
- Tap a stroke to select it — control point handles appear
- Drag a handle to reshape the curve
- Drag a non-handle part of the stroke to move the whole stroke — **not built yet** for a single
  stroke; it only works on a multi-selection
- Drag a solid to move it and its sketch (see Solids)
- Selected stroke highlights in white or bright yellow
- Press Delete or Backspace to delete the selected stroke

Control point handles render as small circles on top of the stroke line.
Handle size: 12px radius (touch-friendly).

When dragging a handle on a stroke that belongs to a non-active plane, the intersection
is computed against that stroke's own plane (via `getPlaneById(stroke.planeId)`), not
the currently active plane.

**Hit area:** `intersectStrokes()` temporarily widens strokes while hit-testing (+20px touch,
+14px pen, +6px mouse) so thin lines are easy to tap. Used by Select, Dim, and Erase. It skips hidden strokes.

---

## Solids (Extrude)

Select a closed shape → tap **Extrude** → set depth and bevel → tap **⬆ Solid**.

- Extrudable shapes: rects, circles, and closed freehand loops (`isExtrudableStroke()`)
- Extrudes along the plane's normal using `THREE.ExtrudeGeometry`
- Bevel: `r` = size, `n` = segments (more segments = rounder edge). This rounds only the
  front and back rims. Three.js has no true fillet (picking individual edges to round)
- Solids are hit-tested *before* strokes in Select mode, because the source stroke sits
  underneath and would otherwise steal the tap
- A selected solid glows blue, and its depth and bevel show in the coordinate bar. They update
  live as you type; `commitSolidEdit()` makes each edit one undo step. A new solid starts selected
- Extrude on a shape that already has a solid selects that solid instead of stacking another
- Geometry is plane-local, so `alignSolidToPlane()` is all it takes to follow a plane.
  `movePlaneContents()`, `deletePlaneContents()`, and `setPlaneContentsVisible()` handle a
  plane's strokes and solids together

**Solid and sketch stay matched.** `regenerateStrokeGeometry()` calls `updateSolidsFrom()`, so
any change to a stroke (drag, Dim, typed values, links, undo) updates its solid. Nothing else
needs to do it.
- Dragging a solid really moves its sketch, along the plane only, and the solid follows. It
  moves in grid steps when snapping is on
- `setSolidOutline()` slides the mesh when the outline only moved. Rebuilding is about 6× slower
- If the sketch was erased, the solid moves by itself
- `restoreSolid()` unlinks a solid whose saved outline doesn't match its sketch. That only
  happens in sketches saved before solids followed, where the user may have moved them apart

```javascript
{
  id: "solid_…",
  sourceStrokeId: "stroke_001",  // the sketch it follows; may be null or erased
  planeId: "plane_001",
  depth: 1, bevelEnabled: true, bevelSize: 0.08, bevelSegments: 8,
  color: "#4FC3F7",
  shapePoints: [{ x, y }],       // plane-local 2D outline (null for circles)
  arcData: { cx, cy, r },        // circles only (null otherwise)
  meshRef: null                  // THREE.Mesh — rebuilt on load, never saved
}
```

---

## Undo System

Maintain an action history stack (max 50 actions).
Actions: add stroke, move control point, edit line/dimension, move group (also used when a
solid is dragged with its sketch), add solid, edit solid.
Undo first commits any typed change that is still open, so that change is what it undoes.
Undo button in toolbar steps back one action at a time.
Keyboard shortcut: Ctrl+Z on desktop.

**Note:** Erase tool deletions are **not** undoable by design (simpler UX).
Plane deletion and solid deletion are also not in the undo stack.

---

## Save / Load

### Auto-save
Serialize all planes, strokes, solids, and camera bookmarks to localStorage on every change.
Key: `sketchpad_autosave`

Saved plane data includes `orientation`, `position`, and `rotation` fields. Old saves
without these fields are handled with sensible defaults: `normalToOrientation(normal)`
infers orientation from the stored normal vector; rotation defaults to the preset values.

### Export
"Export JSON" button saves the full sketch as a .json file download (Phase 5).
"Export SVG" button (Phase 5) flattens visible strokes to a 2D SVG.

### Import
"Import JSON" loads a previously exported sketch file (Phase 5).

---

## Build Phases

Work through phases in order. Do not skip ahead.
Each phase should result in something testable on a real device before moving on.

---

### Phase 1 — Foundation ✅ COMPLETE
**Goal:** Working 3D viewport with one plane and basic straight line drawing.

- [x] Set up file structure (all files, empty/stubbed)
- [x] index.html loads Three.js and Hammer.js from CDN
- [x] viewport.js: Three.js scene, perspective camera, WebGL renderer, orbit controls
- [x] planes.js: Create one default Front plane with visible grid
- [x] drawing.js: Point-to-point line tool (tap start, tap end, draw line on plane)
- [x] ui.js: Minimal toolbar with tool toggle (Select / Line)
- [x] Collapsible side panel with one plane listed
- [x] Lines render in plane color
- [x] Camera orbit works with one finger drag
- [x] Pinch to zoom works
- [x] Runs correctly on mobile Chrome (test on S25 Ultra)

---

### Phase 2 — Freehand Drawing and Curves ✅ COMPLETE
**Goal:** Draw freehand strokes that convert to editable splines.

- [x] drawing.js: Freehand stroke capture (record touch points during drag)
- [x] curves.js: Ramer-Douglas-Peucker simplification
- [x] curves.js: Catmull-Rom spline rendering through simplified points
- [x] Control point handles visible after stroke is drawn
- [x] Select tool: tap stroke to select, drag control point to reshape
- [x] Undo for add stroke / move control point
- [x] Auto-save to localStorage

---

### Phase 3 — Snap System ✅ COMPLETE
**Goal:** Lines snap to existing endpoints and lines naturally.

- [x] snap.js: Endpoint proximity detection (36px radius — increased from 24px)
- [x] snap.js: Line proximity detection
- [x] Visual snap indicator (glowing ring) while drawing
- [x] Snap on stroke start (captured at pointerdown for mobile reliability)
- [x] Snap on stroke end
- [x] Freehand loop closure (snaps end to start when drawing a closed shape)
- [x] snapConnections tracked on strokes
- [x] Snap toggle button (🧲) in toolbar
- [x] Tested on mobile — snap radius tuned for finger input

---

### Phase 4 — Multiple Planes ✅ COMPLETE
**Goal:** Add, manage, and draw on multiple planes simultaneously.

- [x] planes.js: Add new plane with orientation presets (Front, Top, Right)
- [x] Infinite plane fallback in getPlaneIntersection() for edge-on camera angles
- [x] Side panel: full plane list with color, name, visibility toggles, active selector
- [x] Inline name editing (tap name → input field)
- [x] Color coding: each plane assigns next color from default list
- [x] Lines visibility toggle hides/shows all strokes on that plane (pencil icon)
- [x] Grid visibility toggle hides/shows plane grid (eye icon)
- [x] Switch active plane from side panel
- [x] Lines stay on their plane in 3D space correctly
- [x] Delete plane (trash icon) — also deletes all strokes on that plane
- [x] Cross-plane handle drag uses correct plane intersection
- [x] Line width slider (1–12px) in side panel — uses Line2/LineMaterial for true thick lines
- [x] Erase tool — tap any stroke to delete it; drag still orbits camera
- [x] Delete/Backspace key deletes selected stroke in Select mode
- [x] Mobile-responsive toolbar — all buttons fit on ~390px screens without overflow
- [x] Save/restore includes orientation field; backward-compatible with old saves

---

### Phase 5 — Polish and PWA ✅ COMPLETE
**Goal:** Installable, shareable, complete feeling app.

- [x] PWA setup: manifest.json, service-worker.js, icons
- [x] Export sketch as JSON (download file)
- [x] Import sketch from JSON file
- [x] Export visible strokes as SVG (flattened 2D)
- [x] Smooth UI animations (panel slide, tool transitions)
- [x] Dark theme fully polished
- [x] Test on iPhone/iPad Safari
- [x] Test on desktop Chrome and Firefox
- [x] README.md updated with usage instructions

### Phase 6 — Precision Tools and Plane Manipulation ✅ COMPLETE
**Goal:** Give designers accurate control over line dimensions and plane positioning.

- [x] Grid snapping with adjustable resolution (per plane)
- [x] Snap-to-grid toggle per plane (in side panel)
- [x] Live dimension display while drawing (length + angle shown near cursor)
- [x] Coordinate input for line endpoints (type exact X/Y/Z values)
- [x] Line length + angle input mode (enter length and angle to place endpoint)
- [x] Plane move handle (axis-constrained drag handle on plane)
- [x] Plane position shown in side panel (editable X/Y/Z fields)
- [x] Plane rotation by preset angles or numeric input — UI later removed (2026-03-22) because it confused users; the view gizmo replaced it. `setPlaneRotation()` still exists

---

### Phase 7 — Workflow and Editing Power-Ups ✅ COMPLETE
**Goal:** Make complex sketching faster and more expressive — copy, mirror, annotate, and organize.

- [x] View orientation gizmo — axis widget (top-right corner) shows live camera direction; tap axis dot to snap camera to Front/Back/Left/Right/Top/Bottom
- [x] Copy / paste strokes (duplicate within or across planes)
- [x] Mirror / reflect tool (flip selected strokes across a plane axis)
- [x] Stroke color override (per-stroke color independent of plane color)
- [x] Measurement annotations → redesigned as Dim tool (see Phase 8)
- [x] Camera bookmarks (save and restore named viewpoints)
- [x] Select-all and multi-stroke selection (tap-drag lasso or Ctrl+A)
- [x] Group strokes and move them as a unit

---

### Phase 8 — Shape Tools and Precision Editing ✅ COMPLETE
**Goal:** Add closed shape primitives and make the Dim tool work with them.

- [x] Rectangle tool — two-tap (corner → opposite corner); axis-aligned on the active plane; 4 corner handles draggable in Select mode; snaps to endpoints/grid
- [x] Circle tool — two-tap (center → rim); 64-segment geometry; center handle translates, rim handle resizes; snaps to endpoints/grid
- [x] Dim tool extended to circles — tap a circle in Dim mode → "Diameter" input appears; editing resizes circle from center while preserving direction
- [x] Dim tool extended to rectangles — tap a rect in Dim mode → "W" and "H" inputs appear; each resizes that axis center-pivot independently; Enter commits (undoable)
- [x] Larger tap targets for selecting strokes in Select, Dim, and Erase
- [x] Linked endpoints — connected lines move together
- [x] Line / Rect / Circle grouped into one toolbar dropdown

---

### Phase 9 — Solids ✅ COMPLETE
**Goal:** Turn closed sketches into 3D forms that behave like every other object in the app,
fully usable on a phone.

- [x] Extrude rects, circles, and closed freehand loops along the plane normal
- [x] Bevel with adjustable size and segments
- [x] Select a solid (blue glow); undo a new solid; saved in autosave and JSON export/import
- [x] Delete a solid with Erase (phone) or Delete/Backspace (desktop)
- [x] Solid follows its plane when the plane moves; deleting the plane deletes its solids
- [x] Extrude is a floating button, so Undo and Menu stay on-screen; its panel shows only Depth and Bevel
- [x] Linked lines survive a reload, and follow group drags, plane moves, and typed or Dim edits
- [x] Move a solid by dragging it (undoable); its sketch and linked lines move with it
- [x] Edit depth and bevel after creation, live
- [x] Solid updates when its source shape is reshaped or moved
- [x] Hide/show solids with the plane's ✎ toggle

---

### Phase 10 — Build on Solids
**Goal:** Build a form up piece by piece, instead of stopping at one extrusion.

- [ ] **Draw on a solid's face** — tap a flat face to start a new sketch there
  - Create a plane from the tapped face (raycast hit gives the point and face normal), with
    an offset or draw order that keeps lines from flickering against the surface
  - Groundwork: `restorePlane()` resets the normal of a custom-angle plane to Front's, so
    fix that first or face sketches will break on reload
  - Decide what happens to the new plane when its solid moves or is deleted
- [ ] **Holes** — a closed shape drawn inside another cuts through when extruded
  - `THREE.Shape.holes` handles this in `ExtrudeGeometry`; no boolean library needed
  - Save the hole outlines with the solid, next to `shapePoints` / `arcData`

---

### Phase 11 — Keep and Share Ideas
**Goal:** Try variations without losing the last one, and get an idea out of the app.

- [ ] **Multiple sketches** — new, open, rename, duplicate, delete
  - Today there is one autosave (`sketchpad_autosave`); migrate it to the first sketch
  - Use IndexedDB. localStorage is small, and `save()` currently ignores a full-storage
    error, so work could be lost silently. Show the user when a save fails
- [ ] **STL export** — send solids to a 3D printer
  - Units setting first: sketches have no real-world size, and slicers read STL as millimeters
  - `three/addons/exporters/STLExporter.js`; convert from Y-up to Z-up for slicers
  - Overlapping solids export as separate shells, not one merged body

---

### Phase 12 — More Ways to Make Shapes
**Goal:** Cover the common forms that an extrusion can't make.

- [ ] **Revolve** — spin a profile into a knob, vase, or wheel (`THREE.LatheGeometry`)
  - Needs a simple way to pick the axis on a phone; Lathe always spins around local Y
- [ ] **Reference photo on a plane** — trace over a picture of a real object
  - Needs opacity, scale, and position controls; shrink large photos on import
  - Depends on the IndexedDB storage from Phase 11
- [ ] **Pipe along a line** — turn a stroke into a tube for handles and frames
  (`THREE.TubeGeometry`), with an adjustable radius
- [ ] **Angled planes** — sketch on a plane at any angle
  - The numeric controls were removed for confusing users (Phase 6), so this needs something
    simpler: a rotate handle on the plane that snaps to common angles
  - `setPlaneRotation()` doesn't carry strokes or solids with it yet

---

## Out of Scope

Phases 10–12 round out the app. Test any new idea against the purpose at the top: does it
help someone see, change, or share an idea faster on a phone? These belong to CAD:

- True fillets on chosen edges — they need a CAD kernel; the rounded bevel is the stand-in
- Parametric history, constraints, and assemblies
- Engineering drawings and STEP export

---

## Testing

`tests/` drives the real app in Chromium at phone sizes, tapping and dragging like a finger.
The app itself still needs no npm; only the tests do.

```bash
cd tests
npm install
npx playwright install chromium   # first time only
npm test                          # under a minute
npm test -- links                 # just one file
```

- Run the tests before every push, and add one for each bug fixed: it should fail before the
  fix and pass after
- `app.js` holds the helpers. Tests use grid coordinates (`app.tapAt(1, 1)`), so they work at
  any screen size, and `tapAt` fails if a button is covering that spot
- When changing a library version in index.html, change it in `tests/package.json` too
- The tests don't replace a real phone: they can't judge how touch feels, and they don't cover
  Safari

---

## Development Notes

- Always test on a real touch device after any drawing or gesture change
- Snap radius is `SNAP_RADIUS_PX = 36` in drawing.js — tune if needed
- Keep Three.js loaded from CDN (unpkg or cdnjs) — no local copy needed
- Use `Line2` + `LineMaterial` + `LineGeometry` for all stroke rendering (not
  `THREE.Line` + `LineBasicMaterial`) — WebGL ignores linewidth on non-macOS
- service-worker.js should cache CDN scripts for offline use. **It does not yet** — known gaps:
  - Local files are cache-first, so `CACHE_NAME` must be bumped on every release or installed
    copies keep running old code
  - CDN scripts are fetched from the network and never stored, and `js/view-gizmo.js` is
    missing from the precache list
  - Paths are absolute (`/service-worker.js`, `start_url: "/"`), which will not resolve if the
    app is served from a GitHub Pages project path such as `/Sketchpad_3D/`
- Avoid jQuery or any UI framework — vanilla JS only
- main.js initializes all modules and wires event flow between them
- When adding a feature, identify which file owns it before writing any code
- Infinite plane fallback must remain in `getPlaneIntersection()` — without it,
  Top and Right planes are unusable when viewed at shallow camera angles

---

## Current Status

**As of 2026-12-27: Phases 1–9 complete. Phase 10 (Build on Solids) is next.**

The app is fully functional for multi-plane 3D sketching on mobile and desktop:
- Draw straight lines, freehand curves, rectangles, and circles on Front, Top, or Right planes
- Snap to endpoints and lines with visual indicator; toggle snapping on/off
- Grid snap with adjustable resolution (0.25 / 0.5 / 1.0 / 2.0) per plane, toggleable
- Select strokes, drag control points to reshape, delete with key or Erase tool (Erase also removes solids)
- Coordinate input bar: type exact X/Y end point while drawing a line (Cartesian or polar L/°)
- Live dimension label shows length/distance while drawing
- Dim tool: tap any line → edit length; tap any circle → edit diameter; tap any rect → edit W and H independently; all center-pivot, undoable
- Adjust line width per-session (1–12px) via side panel slider
- Add, rename, and delete planes; toggle grid and stroke visibility per plane
- Move planes in 3D via axis-constrained gizmo (X/Y/Z arrows in Select mode)
- Set exact plane position via X/Y/Z fields in side panel; position updates live during gizmo drag
- Snap the camera to standard views with the axis gizmo; save and restore named views
- Copy, mirror, recolor, multi-select, and group-move strokes
- Link lines and shapes at their endpoints and corners so they move together
- Extrude closed shapes into beveled solids; drag them, change their depth and bevel, and they
  follow their sketch and plane
- Planes, strokes, solids, and views auto-saved to localStorage; survives page reload
- PWA manifest and service worker in place, but offline use and updates need work (see Development Notes)
- Export sketch as JSON; import from JSON file; export visible strokes as SVG
- Smooth UI animations (orientation picker slide); dark theme polished
- README with full usage guide
