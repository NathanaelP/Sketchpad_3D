import * as THREE from 'three';
import { Line2 }        from 'three/addons/lines/Line2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { simplifyPoints, catmullRomCurve } from './curves.js';
import { getControls } from './viewport.js';
import { findEndpointSnap, findLineSnap, snapToGrid } from './snap.js';
import { getPlaneById, getAllPlanes } from './planes.js';

// ─── State constants ──────────────────────────────────────────────────────────
const STATE_IDLE              = 'IDLE';
const STATE_AWAITING_SECOND   = 'AWAITING_SECOND_POINT';
const STATE_FREEHAND_DRAWING  = 'FREEHAND_DRAWING';
const SELECT_IDLE             = 'SELECT_IDLE';
const SELECT_HANDLE_DRAGGING  = 'SELECT_HANDLE_DRAGGING';
const PLANE_DRAG              = 'PLANE_DRAG';
const GROUP_DRAG              = 'GROUP_DRAG';

const TAP_MOVE_THRESHOLD     = 12;   // px — travel beyond this = orbit, not tap
const LINE_RAYCAST_THRESHOLD = 0.15; // world units
const SNAP_RADIUS_PX         = 36;   // touch-friendly snap radius (was 24)

// ─── Module state ─────────────────────────────────────────────────────────────
let scene, camera, renderer, getActivePlaneFn;
let saveCb = null;
let activeTool = 'line';
let drawState  = STATE_IDLE;

// Line tool
let startPoint           = null; // THREE.Vector3
let startMarker          = null; // THREE.Mesh sphere shown at first tap
let startSnapTarget      = null; // {point, strokeId} | null — snap recorded at first tap
let pointerDownPos       = null;
let pendingLineStartSnap  = null; // snap candidate captured at pointerdown (more reliable than pointerup on mobile)
let pendingStartScreenPos = null; // {x,y} screen coords at pointerdown — used as fallback for start placement

// Line preview + dimension label
let linePreviewLine = null; // THREE.Line — ghost line while awaiting second point
let dimensionLabel  = null; // HTMLElement — lazy-created inside #dimension-overlay

// Freehand tool
let rawPoints3D       = [];
let freehandPreviewLine = null;
let activePointerId   = null;
let freehandStartSnap = null; // {point, strokeId} | null — snap at freehand start

// Select tool
let selectedStroke    = null;
const selectedStrokeIds = new Set(); // all selected IDs (primary + multi-select)
let dragState         = null; // { stroke, pointIndex, oldPoint }
let selectEditOldPoints = null; // snapshot of stroke.points before coord bar edits (for undo)
let planeDragState    = null; // { plane, axis, helperPlane, startHitPt, startPos }
let groupDragState    = null; // { plane, startHitPt, startPositions: Map<id, points[]> }
let lassoState        = null; // { startX, startY, additive, started }
let lassoRectEl       = null; // <div> overlay — lazy created

// Snap indicator
let snapIndicatorMesh = null; // THREE.Mesh — lazy-created, reused

const raycaster = new THREE.Raycaster();
const strokes   = [];
const history   = [];
const MAX_HISTORY = 50;

let snapEnabled = true;
let lineWidth   = 3; // px — applied to all new and existing strokes
let clipboard   = null; // { type, points, sourcePlaneId }
let strokeSelectCb = null;
let colorTargetId  = null; // persists after deselect so color picker can still apply

// Dim tool
let dimSelectedStroke = null; // line stroke currently measured by Dim tool
let dimOldPoints      = null; // snapshot before dim edit (for undo)

// Solids — extruded 3D geometry derived from closed strokes
const solids          = [];
let selectedSolidId   = null;
let extrudeSourceStroke = null; // stroke queued for extrusion
let solidDrag         = null; // see startSolidDrag
let solidEditOld      = null; // settings before the current depth/bevel edit (for undo)

// Snap helpers — return null when snapping is disabled
function snapEndpoint(sx, sy) {
  return snapEnabled ? findEndpointSnap(sx, sy, strokes, SNAP_RADIUS_PX, camera, renderer) : null;
}
function snapLine(sx, sy) {
  return snapEnabled ? findLineSnap(sx, sy, strokes, SNAP_RADIUS_PX, camera, renderer) : null;
}
// Grid snap — applied only when endpoint/line snap didn't fire; respects per-plane toggle
function applyGridSnap(pt, plane) {
  if (!snapEnabled || plane.gridSnap === false) return pt;
  return snapToGrid(pt, plane);
}

// ─── Init ─────────────────────────────────────────────────────────────────────
export function initDrawing(sceneRef, cameraRef, rendererRef, getActivePlane, saveCallback) {
  scene            = sceneRef;
  camera           = cameraRef;
  renderer         = rendererRef;
  getActivePlaneFn = getActivePlane;
  saveCb           = saveCallback ?? null;

  const canvas = renderer.domElement;
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointerup',   onPointerUp);
  canvas.addEventListener('pointermove', onPointerMove);
  // The system can take over a touch mid-drag (e.g. a notification): finish the drag there
  canvas.addEventListener('pointercancel', (e) => {
    if (activeTool === 'select') handleSelectPointerUp(e);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      cancelCurrentStroke();
      cancelFreehand();
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && (selectedStrokeIds.size > 0 || selectedSolidId)) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      if (selectedSolidId) deleteSolid(selectedSolidId);
      else deleteSelectedStrokes();
    }
  });

  initCoordBar();
}

// ─── Line preview helpers ─────────────────────────────────────────────────────
function updateLinePreview(p1, p2, color) {
  const pts = [new THREE.Vector3(p1.x, p1.y, p1.z), new THREE.Vector3(p2.x, p2.y, p2.z)];
  if (!linePreviewLine) {
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({ color: new THREE.Color(color), opacity: 0.45, transparent: true });
    linePreviewLine = new THREE.Line(geo, mat);
    scene.add(linePreviewLine);
  } else {
    linePreviewLine.geometry.setFromPoints(pts);
    linePreviewLine.geometry.attributes.position.needsUpdate = true;
  }
}

function removeLinePreview() {
  if (!linePreviewLine) return;
  scene.remove(linePreviewLine);
  linePreviewLine.geometry.dispose();
  linePreviewLine.material.dispose();
  linePreviewLine = null;
}

// Generic multi-point shape preview (rect, circle) — reuses linePreviewLine object
function updateShapePreview(pts, color) {
  const vecs = pts.map(p => new THREE.Vector3(p.x, p.y, p.z));
  if (!linePreviewLine) {
    const geo = new THREE.BufferGeometry().setFromPoints(vecs);
    const mat = new THREE.LineBasicMaterial({ color: new THREE.Color(color), opacity: 0.45, transparent: true });
    linePreviewLine = new THREE.Line(geo, mat);
    scene.add(linePreviewLine);
  } else {
    linePreviewLine.geometry.setFromPoints(vecs);
    linePreviewLine.geometry.attributes.position.needsUpdate = true;
  }
}

function showDimensionLabel(clientX, clientY, p1, p2, plane) {
  if (!dimensionLabel) {
    const overlay = document.getElementById('dimension-overlay');
    if (!overlay) return;
    dimensionLabel = document.createElement('div');
    dimensionLabel.className = 'dimension-label';
    overlay.appendChild(dimensionLabel);
  }
  const offset = new THREE.Vector3(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z);
  const length = offset.length();

  const quat  = new THREE.Quaternion();
  plane.threeObject.getWorldQuaternion(quat);
  const xAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
  const yAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  let angleDeg = Math.atan2(offset.dot(yAxis), offset.dot(xAxis)) * 180 / Math.PI;
  if (angleDeg < 0) angleDeg += 360;

  dimensionLabel.textContent   = `${length.toFixed(2)}  ${angleDeg.toFixed(1)}\u00b0`;
  dimensionLabel.style.left    = `${clientX + 16}px`;
  dimensionLabel.style.top     = `${clientY - 38}px`;
  dimensionLabel.style.display = 'block';
}

function hideDimensionLabel() {
  if (dimensionLabel) dimensionLabel.style.display = 'none';
}

// ─── Coordinate bar helpers ───────────────────────────────────────────────────
function worldToPlaneLocal(worldPt, plane) {
  const quat = new THREE.Quaternion();
  plane.threeObject.getWorldQuaternion(quat);
  const xAxis  = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
  const yAxis  = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  const origin = new THREE.Vector3();
  plane.threeObject.getWorldPosition(origin);
  const offset = new THREE.Vector3(worldPt.x - origin.x, worldPt.y - origin.y, worldPt.z - origin.z);
  return { x: offset.dot(xAxis), y: offset.dot(yAxis) };
}

function planeLocalToWorld(lx, ly, plane) {
  const quat = new THREE.Quaternion();
  plane.threeObject.getWorldQuaternion(quat);
  const xAxis  = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
  const yAxis  = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  const origin = new THREE.Vector3();
  plane.threeObject.getWorldPosition(origin);
  return new THREE.Vector3(
    origin.x + xAxis.x * lx + yAxis.x * ly,
    origin.y + xAxis.y * lx + yAxis.y * ly,
    origin.z + xAxis.z * lx + yAxis.z * ly
  );
}

// Fill helpers — skip overwrite while the field is focused
function fillCoordStart(worldPt, plane) {
  const sx = document.getElementById('coord-start-x');
  const sy = document.getElementById('coord-start-y');
  if (!sx || !sy) return;
  const local = worldToPlaneLocal(worldPt, plane);
  if (document.activeElement !== sx) sx.value = local.x.toFixed(2);
  if (document.activeElement !== sy) sy.value = local.y.toFixed(2);
}

function fillCoordEnd(worldPt, plane) {
  const ex = document.getElementById('coord-end-x');
  const ey = document.getElementById('coord-end-y');
  if (!ex || !ey) return;
  const local = worldToPlaneLocal(worldPt, plane);
  if (document.activeElement !== ex) ex.value = local.x.toFixed(2);
  if (document.activeElement !== ey) ey.value = local.y.toFixed(2);
}

function fillCoordPolar(worldPt, plane) {
  const lEl = document.getElementById('coord-length');
  const aEl = document.getElementById('coord-polar-angle');
  if (!lEl || !aEl || !startPoint) return;
  const s  = worldToPlaneLocal(startPoint, plane);
  const e  = worldToPlaneLocal(worldPt, plane);
  const dx = e.x - s.x, dy = e.y - s.y;
  const L  = Math.sqrt(dx * dx + dy * dy);
  let ang  = Math.atan2(dy, dx) * 180 / Math.PI;
  if (ang < 0) ang += 360;
  if (document.activeElement !== lEl) lEl.value = L.toFixed(2);
  if (document.activeElement !== aEl) aEl.value = ang.toFixed(1);
}

// The bar is shared by the Line, Select, Dim, and Extrude modes. Always open it through
// this function: it shows exactly the listed children and hides every other mode's.
function openCoordBar(visibleIds) {
  const bar = document.getElementById('coord-bar');
  if (!bar) return;
  [...bar.children].forEach(el => {
    const shown = el.classList.contains('coord-row') ? 'flex' : 'block';
    el.style.display = visibleIds.includes(el.id) ? shown : 'none';
  });
  bar.style.display = 'flex';
}

function hideCoordBar() {
  extrudeSourceStroke = null; // closing the bar cancels a pending extrude
  const bar = document.getElementById('coord-bar');
  if (bar) bar.style.display = 'none';
}

// End + polar rows while awaiting the second point — Start row is for Select mode only
function showCoordBarForSecond(_startWorldPt, _plane) {
  const lEl = document.getElementById('coord-length');
  const aEl = document.getElementById('coord-polar-angle');
  if (lEl) lEl.value = '';
  if (aEl) aEl.value = '';
  openCoordBar(['coord-row-end', 'coord-row-polar', 'coord-go']);
}

// ── Select-mode coord bar helpers ──────────────────────────────────────────────

// Compute angle of a 2-point line in plane-local degrees (0–360)
function getAngleDeg(stroke, plane) {
  const p0 = worldToPlaneLocal(stroke.points[0], plane);
  const p1 = worldToPlaneLocal(stroke.points[1], plane);
  let deg = Math.atan2(p1.y - p0.y, p1.x - p0.x) * 180 / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

// Populate the angle input (skip if it is currently focused)
function fillCoordAngle(stroke, plane) {
  const el = document.getElementById('coord-angle');
  if (!el || document.activeElement === el) return;
  el.value = getAngleDeg(stroke, plane).toFixed(1);
}

// Rotate line endpoints to achieve newAngleDeg around the chosen pivot
function applyAngleToStroke(newAngleDeg, stroke, plane) {
  const p0 = worldToPlaneLocal(stroke.points[0], plane);
  const p1 = worldToPlaneLocal(stroke.points[1], plane);
  const dx = p1.x - p0.x, dy = p1.y - p0.y;
  const L  = Math.sqrt(dx * dx + dy * dy);
  if (L < 1e-6) return;
  const θ  = newAngleDeg * Math.PI / 180;
  const np1 = { x: p0.x + L * Math.cos(θ), y: p0.y + L * Math.sin(θ) };

  const wp1 = planeLocalToWorld(np1.x, np1.y, plane);
  stroke.points[1] = { x: wp1.x, y: wp1.y, z: wp1.z };
  stroke.handleGroupRef.children[1]?.position.set(wp1.x, wp1.y, wp1.z);
  regenerateStrokeGeometry(stroke);
  pullLinkedStrokes([stroke.id]);
}

// Show coord bar populated from an already-selected 2-point line stroke
function showCoordBarForSelect(stroke, plane) {
  fillCoordStart(stroke.points[0], plane);
  fillCoordEnd(stroke.points[1], plane);
  fillCoordAngle(stroke, plane);
  openCoordBar(['coord-row-start', 'coord-row-end', 'coord-row-angle']);
  selectEditOldPoints = null;
}

// Push undo entry for coord-bar edits on a selected stroke (call on Enter / deselect)
function commitSelectEdit() {
  if (!selectedStroke || !selectEditOldPoints) return;
  const newPoints = selectedStroke.points.map(p => ({ ...p }));
  if (JSON.stringify(selectEditOldPoints) !== JSON.stringify(newPoints)) {
    pushHistory({
      action: 'edit_line_endpoints',
      strokeId: selectedStroke.id,
      oldPoints: selectEditOldPoints,
      newPoints,
    });
    saveCb?.();
  }
  selectEditOldPoints = null;
}

// Commit line using the typed End coords; Start is always the already-placed startPoint
function commitFromCoordBar() {
  const plane = getActivePlaneFn();
  if (!plane || drawState !== STATE_AWAITING_SECOND) return;
  const ex = document.getElementById('coord-end-x');
  const ey = document.getElementById('coord-end-y');
  if (!ex || !ey) return;
  const elx = parseFloat(ex.value);
  const ely = parseFloat(ey.value);
  if (isNaN(elx) || isNaN(ely)) return;
  const p2 = planeLocalToWorld(elx, ely, plane);
  commitLine(startPoint, p2, plane, startSnapTarget, null);
  startSnapTarget = null;
  hideSnapIndicator();
  removeLinePreview();
  hideDimensionLabel();
  hideCoordBar();
  cancelCurrentStroke();
}

// Place the start point programmatically from the Start row fields (STATE_IDLE)
function commitStartFromCoordBar() {
  const plane = getActivePlaneFn();
  if (!plane || drawState !== STATE_IDLE) return;
  const sx = document.getElementById('coord-start-x');
  const sy = document.getElementById('coord-start-y');
  if (!sx || !sy) return;
  const lx = parseFloat(sx.value);
  const ly = parseFloat(sy.value);
  if (isNaN(lx) || isNaN(ly)) return;

  const worldPt = planeLocalToWorld(lx, ly, plane);
  startPoint      = new THREE.Vector3(worldPt.x, worldPt.y, worldPt.z);
  startSnapTarget = null;
  drawState       = STATE_AWAITING_SECOND;
  placeStartMarker(startPoint, plane.color);
  hideSnapIndicator();
  showCoordBarForSecond(startPoint, plane);
  document.getElementById('coord-end-x')?.focus();
}

function initCoordBar() {
  const sx    = document.getElementById('coord-start-x');
  const sy    = document.getElementById('coord-start-y');
  const ex    = document.getElementById('coord-end-x');
  const ey    = document.getElementById('coord-end-y');
  const goBtn = document.getElementById('coord-go');
  if (!sx || !sy || !ex || !ey || !goBtn) return;

  // ── Select-mode handler: edit selected stroke's endpoints live ──────────────
  function onSelectCoordInput() {
    if (!selectedStroke || selectedStroke.type !== 'line') return;
    const plane = getPlaneById(selectedStroke.planeId) || getActivePlaneFn();
    if (!plane) return;
    if (!selectEditOldPoints)
      selectEditOldPoints = selectedStroke.points.map(p => ({ ...p }));
    const slx = parseFloat(sx.value), sly = parseFloat(sy.value);
    const elx = parseFloat(ex.value), ely = parseFloat(ey.value);
    if (!isNaN(slx) && !isNaN(sly)) {
      const sp = planeLocalToWorld(slx, sly, plane);
      selectedStroke.points[0] = { x: sp.x, y: sp.y, z: sp.z };
      selectedStroke.handleGroupRef.children[0]?.position.set(sp.x, sp.y, sp.z);
    }
    if (!isNaN(elx) && !isNaN(ely)) {
      const ep = planeLocalToWorld(elx, ely, plane);
      selectedStroke.points[1] = { x: ep.x, y: ep.y, z: ep.z };
      selectedStroke.handleGroupRef.children[1]?.position.set(ep.x, ep.y, ep.z);
    }
    regenerateStrokeGeometry(selectedStroke);
    pullLinkedStrokes([selectedStroke.id]);
    fillCoordAngle(selectedStroke, plane);
  }

  // ── Line-drawing handler: update ghost preview ──────────────────────────────
  function onLineCoordInput() {
    if (drawState !== STATE_AWAITING_SECOND || !startPoint) return;
    const plane = getActivePlaneFn();
    if (!plane) return;
    const elx = parseFloat(ex.value), ely = parseFloat(ey.value);
    if (!isNaN(elx) && !isNaN(ely)) {
      const ep = planeLocalToWorld(elx, ely, plane);
      updateLinePreview(startPoint, ep, plane.color);
      fillCoordPolar(ep, plane);
    }
  }

  function onCoordInput() {
    if (activeTool === 'select') onSelectCoordInput();
    else onLineCoordInput();
  }
  [sx, sy, ex, ey].forEach(el => el.addEventListener('input', onCoordInput));

  // ── Enter key routing ───────────────────────────────────────────────────────
  sx.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (activeTool === 'select') commitSelectEdit();
  });
  sy.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (activeTool === 'select') {
      commitSelectEdit();
    }
  });
  const onEndEnter = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (activeTool === 'select') commitSelectEdit();
    else commitFromCoordBar();
  };
  ex.addEventListener('keydown', onEndEnter);
  ey.addEventListener('keydown', onEndEnter);

  goBtn.addEventListener('click', commitFromCoordBar);

  // ── Angle input ─────────────────────────────────────────────────────────────
  const angleInput = document.getElementById('coord-angle');
  if (angleInput) {
    angleInput.addEventListener('input', () => {
      if (activeTool !== 'select' || !selectedStroke) return;
      const plane = getPlaneById(selectedStroke.planeId) || getActivePlaneFn();
      if (!plane) return;
      const deg = parseFloat(angleInput.value);
      if (isNaN(deg)) return;
      if (!selectEditOldPoints)
        selectEditOldPoints = selectedStroke.points.map(p => ({ ...p }));
      applyAngleToStroke(deg, selectedStroke, plane);
      fillCoordStart(selectedStroke.points[0], plane);
      fillCoordEnd(selectedStroke.points[1], plane);
    });
    angleInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commitSelectEdit(); }
    });
  }

  // ── Polar input handlers ────────────────────────────────────────────────────
  function onPolarCoordInput() {
    if (drawState !== STATE_AWAITING_SECOND || !startPoint) return;
    const plane = getActivePlaneFn();
    if (!plane) return;
    const lEl = document.getElementById('coord-length');
    const aEl = document.getElementById('coord-polar-angle');
    const L   = parseFloat(lEl?.value);
    const ang = parseFloat(aEl?.value);
    if (isNaN(L) || isNaN(ang)) return;
    const s   = worldToPlaneLocal(startPoint, plane);
    const rad = ang * Math.PI / 180;
    const ep  = planeLocalToWorld(s.x + L * Math.cos(rad), s.y + L * Math.sin(rad), plane);
    updateLinePreview(startPoint, ep, plane.color);
    // Sync X/Y fields
    const local = worldToPlaneLocal(ep, plane);
    if (document.activeElement !== ex) ex.value = local.x.toFixed(2);
    if (document.activeElement !== ey) ey.value = local.y.toFixed(2);
  }

  function commitFromPolarBar() {
    const plane = getActivePlaneFn();
    if (!plane || drawState !== STATE_AWAITING_SECOND || !startPoint) return;
    const lEl  = document.getElementById('coord-length');
    const paEl = document.getElementById('coord-polar-angle');
    const L    = parseFloat(lEl?.value);
    const ang  = parseFloat(paEl?.value);
    if (isNaN(L) || isNaN(ang)) return;
    const s   = worldToPlaneLocal(startPoint, plane);
    const rad = ang * Math.PI / 180;
    const ep  = planeLocalToWorld(s.x + L * Math.cos(rad), s.y + L * Math.sin(rad), plane);
    commitLine(startPoint, ep, plane, startSnapTarget, null);
    startSnapTarget = null;
    hideSnapIndicator();
    removeLinePreview();
    hideDimensionLabel();
    hideCoordBar();
    cancelCurrentStroke();
  }

  const lEl  = document.getElementById('coord-length');
  const paEl = document.getElementById('coord-polar-angle');
  if (lEl)  lEl.addEventListener('input',  onPolarCoordInput);
  if (paEl) paEl.addEventListener('input', onPolarCoordInput);
  const onPolarEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); commitFromPolarBar(); } };
  if (lEl)  lEl.addEventListener('keydown',  onPolarEnter);
  if (paEl) paEl.addEventListener('keydown', onPolarEnter);

  // ── Dim tool: line length / circle diameter input ──────────────────────────
  const dimInp = document.getElementById('dim-length-input');
  if (dimInp) {
    dimInp.addEventListener('input', () => {
      if (activeTool !== 'annotate' || !dimSelectedStroke) return;
      const plane = getPlaneById(dimSelectedStroke.planeId) || getActivePlaneFn();
      if (!plane) return;
      const L = parseFloat(dimInp.value);
      if (isNaN(L) || L <= 0) return;
      if (!dimOldPoints) dimOldPoints = dimSelectedStroke.points.map(p => ({ ...p }));
      if (dimSelectedStroke.type === 'circle') applyDiameterToStroke(L, dimSelectedStroke, plane);
      else applyLengthToStroke(L, dimSelectedStroke, plane);
    });
    dimInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitDimEdit(); }
      if (e.key === 'Escape') { e.preventDefault(); clearDimSelection(); }
    });
  }

  // ── Dim tool: rect width / height inputs ───────────────────────────────────
  const dimWInp = document.getElementById('dim-width-input');
  const dimHInp = document.getElementById('dim-height-input');
  function onRectDimInput(newW, newH) {
    if (activeTool !== 'annotate' || !dimSelectedStroke || dimSelectedStroke.type !== 'rect') return;
    const plane = getPlaneById(dimSelectedStroke.planeId) || getActivePlaneFn();
    if (!plane) return;
    if (!dimOldPoints) dimOldPoints = dimSelectedStroke.points.map(p => ({ ...p }));
    applyRectDimensions(newW, newH, dimSelectedStroke, plane);
  }
  if (dimWInp) {
    dimWInp.addEventListener('input', () => {
      const W = parseFloat(dimWInp.value);
      if (!isNaN(W) && W > 0) onRectDimInput(W, null);
    });
    dimWInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); commitDimEdit(); }
      if (e.key === 'Escape') { e.preventDefault(); clearDimSelection(); }
    });
  }
  if (dimHInp) {
    dimHInp.addEventListener('input', () => {
      const H = parseFloat(dimHInp.value);
      if (!isNaN(H) && H > 0) onRectDimInput(null, H);
    });
    dimHInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); commitDimEdit(); }
      if (e.key === 'Escape') { e.preventDefault(); clearDimSelection(); }
    });
  }

  // Prevent canvas pointer events while interacting with the bar
  const bar = document.getElementById('coord-bar');
  if (bar) bar.addEventListener('pointerdown', (e) => e.stopPropagation());

  // Extrude panel
  document.getElementById('extrude-btn')?.addEventListener('click', () => {
    if (!selectedStroke || !isExtrudableStroke(selectedStroke)) return;
    const existing = solids.find(s => s.sourceStrokeId === selectedStroke.id);
    if (existing) selectSolid(existing); // already extruded — edit that solid instead of stacking another
    else showExtrudePanel(selectedStroke);
  });
  document.getElementById('extrude-commit-btn')?.addEventListener('click', () => commitExtrude());
  // The same fields set up a new solid and edit a selected one, which updates as you type
  EXTRUDE_INPUTS.forEach(id => {
    const input = document.getElementById(id);
    input?.addEventListener('input', onSolidEditInput);
    input?.addEventListener('change', commitSolidEdit);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); if (extrudeSourceStroke) commitExtrude(); else input.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); if (extrudeSourceStroke) hideCoordBar();  else deselectAll(); }
    });
  });
}

// ─── Multi-select helpers ─────────────────────────────────────────────────────
function getLassoRectEl() {
  if (!lassoRectEl) {
    lassoRectEl = document.createElement('div');
    lassoRectEl.id = 'lasso-rect';
    document.body.appendChild(lassoRectEl);
  }
  return lassoRectEl;
}

function updateLassoDisplay(x1, y1, x2, y2) {
  const el  = getLassoRectEl();
  const l   = Math.min(x1, x2), t = Math.min(y1, y2);
  const w   = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
  el.style.cssText = `display:block;position:fixed;left:${l}px;top:${t}px;width:${w}px;height:${h}px;` +
    `border:1px dashed rgba(255,255,255,0.55);background:rgba(255,255,255,0.07);pointer-events:none;z-index:5;`;
}

function hideLassoRectEl() {
  if (lassoRectEl) lassoRectEl.style.display = 'none';
}

function finalizeLasso(x1, y1, x2, y2, additive) {
  if (!additive) deselectAll();
  const canvas = renderer.domElement;
  const rect   = canvas.getBoundingClientRect();
  const w      = canvas.clientWidth;
  const h      = canvas.clientHeight;
  const minX   = Math.min(x1, x2), maxX = Math.max(x1, x2);
  const minY   = Math.min(y1, y2), maxY = Math.max(y1, y2);

  strokes.forEach(stroke => {
    if (!stroke.threeObject.visible) return;
    if (selectedStrokeIds.has(stroke.id)) return;
    const inside = stroke.points.some(pt => {
      const v  = new THREE.Vector3(pt.x, pt.y, pt.z).project(camera);
      if (v.z > 1) return false;
      const sx = (v.x + 1) / 2 * w + rect.left;
      const sy = (-v.y + 1) / 2 * h + rect.top;
      return sx >= minX && sx <= maxX && sy >= minY && sy <= maxY;
    });
    if (!inside) return;
    if (selectedStrokeIds.size === 0 && !selectedStroke) {
      selectStroke(stroke);
    } else {
      addToSelection(stroke);
    }
  });
}

function deleteSelectedStrokes() {
  if (selectedStrokeIds.size === 0) return;
  const ids = [...selectedStrokeIds];
  deselectAll();
  const idSet = new Set(ids);
  const toDelete = strokes.filter(s => idSet.has(s.id));
  toDelete.forEach(stroke => {
    scene.remove(stroke.threeObject);
    stroke.lineRef.geometry.dispose();
    stroke.lineRef.material.dispose();
    stroke.handleGroupRef.children.forEach(m => { m.geometry.dispose(); m.material.dispose(); });
    removeLinksTo(stroke);
  });
  strokes.splice(0, strokes.length, ...strokes.filter(s => !idSet.has(s.id)));
  history.splice(0, history.length, ...history.filter(e => !idSet.has(e.strokeId)));
  saveCb?.();
}

function startGroupDrag(e) {
  const plane = getActivePlaneFn();
  if (!plane || !plane.meshRef) return;
  const hitPt = getPlaneIntersection(e, plane.meshRef);
  if (!hitPt) return;

  const startPositions = new Map();
  selectedStrokeIds.forEach(id => {
    const s = strokes.find(st => st.id === id);
    if (s) startPositions.set(id, s.points.map(p => ({ ...p })));
  });

  groupDragState = {
    plane,
    startHitPt:    { x: hitPt.x, y: hitPt.y, z: hitPt.z },
    startPositions,
  };
  drawState = GROUP_DRAG;
  getControls().enabled = false;
  renderer.domElement.setPointerCapture(e.pointerId);
}

function handleGroupDrag(e) {
  if (!groupDragState) return;
  const { plane, startHitPt, startPositions } = groupDragState;
  const pt = getPlaneIntersection(e, plane.meshRef);
  if (!pt) return;

  const dx = pt.x - startHitPt.x;
  const dy = pt.y - startHitPt.y;
  const dz = pt.z - startHitPt.z;

  selectedStrokeIds.forEach(id => {
    const s      = strokes.find(st => st.id === id);
    const origPts = startPositions.get(id);
    if (!s || !origPts) return;
    origPts.forEach((op, i) => {
      s.points[i] = { x: op.x + dx, y: op.y + dy, z: op.z + dz };
      s.handleGroupRef?.children[i]?.position.set(s.points[i].x, s.points[i].y, s.points[i].z);
    });
    regenerateStrokeGeometry(s);
  });

  pullLinkedStrokes([...selectedStrokeIds]);
}

// ─── Dim tool helpers ─────────────────────────────────────────────────────────
function getStrokeLength(stroke, plane) {
  const p0 = worldToPlaneLocal(stroke.points[0], plane);
  const p1 = worldToPlaneLocal(stroke.points[1], plane);
  return Math.sqrt((p1.x - p0.x) ** 2 + (p1.y - p0.y) ** 2);
}

function applyLengthToStroke(newLength, stroke, plane) {
  const p0 = worldToPlaneLocal(stroke.points[0], plane);
  const p1 = worldToPlaneLocal(stroke.points[1], plane);
  const dx = p1.x - p0.x, dy = p1.y - p0.y;
  const L  = Math.sqrt(dx * dx + dy * dy);
  if (L < 1e-6) return;
  const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
  const nx = dx / L, ny = dy / L;
  const half = newLength / 2;
  const np0 = planeLocalToWorld(mx - nx * half, my - ny * half, plane);
  const np1 = planeLocalToWorld(mx + nx * half, my + ny * half, plane);
  stroke.points[0] = { x: np0.x, y: np0.y, z: np0.z };
  stroke.points[1] = { x: np1.x, y: np1.y, z: np1.z };
  stroke.handleGroupRef?.children[0]?.position.set(np0.x, np0.y, np0.z);
  stroke.handleGroupRef?.children[1]?.position.set(np1.x, np1.y, np1.z);
  regenerateStrokeGeometry(stroke);
  pullLinkedStrokes([stroke.id]);
}

function getCircleDiameter(stroke, plane) {
  const c = worldToPlaneLocal(stroke.points[0], plane);
  const r = worldToPlaneLocal(stroke.points[1], plane);
  return 2 * Math.sqrt((r.x - c.x) ** 2 + (r.y - c.y) ** 2);
}

function applyDiameterToStroke(newDiameter, stroke, plane) {
  // Keep center fixed; move rim along existing direction to new radius
  const c  = worldToPlaneLocal(stroke.points[0], plane);
  const r  = worldToPlaneLocal(stroke.points[1], plane);
  const dx = r.x - c.x, dy = r.y - c.y;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist < 1e-6) return;
  const newR = newDiameter / 2;
  const wp = planeLocalToWorld(c.x + (dx / dist) * newR, c.y + (dy / dist) * newR, plane);
  stroke.points[1] = { x: wp.x, y: wp.y, z: wp.z };
  stroke.handleGroupRef?.children[1]?.position.set(wp.x, wp.y, wp.z);
  regenerateStrokeGeometry(stroke);
  pullLinkedStrokes([stroke.id]);
}

function getRectDimensions(stroke, plane) {
  const lp = stroke.points.map(pt => worldToPlaneLocal(pt, plane));
  return { w: Math.abs(lp[2].x - lp[0].x), h: Math.abs(lp[2].y - lp[0].y) };
}

// Resize rect center-pivot. Pass null for newW or newH to keep that dimension unchanged.
function applyRectDimensions(newW, newH, stroke, plane) {
  const lp = stroke.points.map(pt => worldToPlaneLocal(pt, plane));
  const cx = (lp[0].x + lp[2].x) / 2, cy = (lp[0].y + lp[2].y) / 2;
  const sx = Math.sign(lp[2].x - lp[0].x) || 1;
  const sy = Math.sign(lp[2].y - lp[0].y) || 1;
  const hw = (newW !== null ? newW : Math.abs(lp[2].x - lp[0].x)) / 2;
  const hh = (newH !== null ? newH : Math.abs(lp[2].y - lp[0].y)) / 2;
  const corners = [
    planeLocalToWorld(cx - sx * hw, cy - sy * hh, plane),
    planeLocalToWorld(cx + sx * hw, cy - sy * hh, plane),
    planeLocalToWorld(cx + sx * hw, cy + sy * hh, plane),
    planeLocalToWorld(cx - sx * hw, cy + sy * hh, plane),
  ];
  corners.forEach((wp, i) => {
    stroke.points[i] = { x: wp.x, y: wp.y, z: wp.z };
    stroke.handleGroupRef?.children[i]?.position.set(wp.x, wp.y, wp.z);
  });
  regenerateStrokeGeometry(stroke);
  pullLinkedStrokes([stroke.id]);
}

function showDimBar(stroke, plane) {
  let input;
  if (stroke.type === 'rect') {
    const { w, h } = getRectDimensions(stroke, plane);
    const hInp = document.getElementById('dim-height-input');
    input = document.getElementById('dim-width-input');
    if (input) input.value = w.toFixed(2);
    if (hInp)  hInp.value  = h.toFixed(2);
    openCoordBar(['coord-row-dim-rect']);
  } else {
    const isCircle = stroke.type === 'circle';
    const label    = document.querySelector('#coord-row-dim .coord-row-label');
    if (label) label.textContent = isCircle ? 'Diameter' : 'Length';
    input = document.getElementById('dim-length-input');
    if (input) input.value = (isCircle ? getCircleDiameter(stroke, plane) : getStrokeLength(stroke, plane)).toFixed(2);
    openCoordBar(['coord-row-dim']);
  }
  input?.focus();
  input?.select();
}

function commitDimEdit() {
  if (!dimSelectedStroke || !dimOldPoints) { dimOldPoints = null; return; }
  const newPoints = dimSelectedStroke.points.map(p => ({ ...p }));
  if (JSON.stringify(dimOldPoints) !== JSON.stringify(newPoints)) {
    pushHistory({ action: 'edit_line_endpoints', strokeId: dimSelectedStroke.id, oldPoints: dimOldPoints, newPoints });
    saveCb?.();
  }
  dimOldPoints = null;
}

function clearDimSelection() {
  commitDimEdit();
  if (dimSelectedStroke) {
    dimSelectedStroke.lineRef.material.color.set(
      new THREE.Color(dimSelectedStroke.strokeColor || dimSelectedStroke.color)
    );
    dimSelectedStroke.handleGroupRef.visible = false;
    dimSelectedStroke = null;
  }
  hideCoordBar();
}

function handleAnnotatePointerUp(e) {
  pointerDownPos = null;
  setNDC(e);
  const hits = intersectStrokes(e);
  const stroke = hits.length > 0 ? strokes.find(s => s.lineRef === hits[0].object) : null;

  if (!stroke || !['line', 'circle', 'rect'].includes(stroke.type)) {
    clearDimSelection();
    return;
  }

  if (dimSelectedStroke?.id === stroke.id) return; // already selected — no-op

  clearDimSelection();
  const plane = getPlaneById(stroke.planeId) || getActivePlaneFn();
  if (!plane) return;

  dimSelectedStroke = stroke;
  stroke.lineRef.material.color.set(0xFFD54F); // gold highlight
  stroke.handleGroupRef.visible = true;
  showDimBar(stroke, plane);
}

// ─── Pointer handlers ─────────────────────────────────────────────────────────
function onPointerDown(e) {
  if (activeTool === 'line' || activeTool === 'rect' || activeTool === 'circle' || activeTool === 'erase' || activeTool === 'annotate') {
    pointerDownPos = { x: e.clientX, y: e.clientY };
    if (activeTool === 'line' || activeTool === 'rect' || activeTool === 'circle') {
      // Capture snap at touch-down — lift position can be 8-15 px off on mobile
      pendingLineStartSnap  = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
      pendingStartScreenPos = { x: e.clientX, y: e.clientY };
    }
    renderer.domElement.setPointerCapture(e.pointerId);

  } else if (activeTool === 'freehand') {
    if (drawState === STATE_FREEHAND_DRAWING) cancelFreehand();

    const plane = getActivePlaneFn();
    if (!plane || !plane.meshRef) return;

    // Snap start point — endpoint priority, line snap fallback, grid snap last
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    const pt   = snap ? snap.point : (() => {
      const p = getPlaneIntersection(e, plane.meshRef);
      return p ? applyGridSnap({ x: p.x, y: p.y, z: p.z }, plane) : null;
    })();
    if (!pt) return;

    freehandStartSnap = snap;
    activePointerId   = e.pointerId;
    renderer.domElement.setPointerCapture(e.pointerId);
    rawPoints3D = [{ ...pt }];
    drawState   = STATE_FREEHAND_DRAWING;

    freehandPreviewLine = createPreviewLine([pt], plane.color);
    scene.add(freehandPreviewLine);
    hideSnapIndicator();

  } else if (activeTool === 'select') {
    if (solidDrag) return; // ignore a second finger or resting palm
    if (!handleGizmoPointerDown(e)) handleSelectPointerDown(e);
  }
}

function onPointerMove(e) {
  if (activeTool === 'freehand'
      && drawState === STATE_FREEHAND_DRAWING
      && e.pointerId === activePointerId) {

    const plane = getActivePlaneFn();
    if (!plane || !plane.meshRef) return;
    const pt = getPlaneIntersection(e, plane.meshRef);
    if (!pt) return;

    rawPoints3D.push({ x: pt.x, y: pt.y, z: pt.z });
    updatePreviewLine(freehandPreviewLine, rawPoints3D);

    // Show snap ring when approaching an endpoint or line
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    if (snap) showSnapIndicator(snap.point, plane.normal);
    else      hideSnapIndicator();

  } else if (activeTool === 'line' && drawState === STATE_AWAITING_SECOND) {
    const plane = getActivePlaneFn();
    if (!plane || !plane.meshRef || !startPoint) return;
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    let endPt;
    if (snap) {
      showSnapIndicator(snap.point, plane.normal);
      endPt = snap.point;
    } else {
      hideSnapIndicator();
      const raw = getPlaneIntersection(e, plane.meshRef);
      if (!raw) { hideDimensionLabel(); return; }
      endPt = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
    }
    updateLinePreview(startPoint, endPt, plane.color);
    showDimensionLabel(e.clientX, e.clientY, startPoint, endPt, plane);
    fillCoordEnd(endPt, plane);
    fillCoordPolar(endPt, plane);

  } else if ((activeTool === 'rect' || activeTool === 'circle') && drawState === STATE_AWAITING_SECOND) {
    const plane = getActivePlaneFn();
    if (!plane || !plane.meshRef || !startPoint) return;
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    let endPt;
    if (snap) {
      showSnapIndicator(snap.point, plane.normal);
      endPt = snap.point;
    } else {
      hideSnapIndicator();
      const raw = getPlaneIntersection(e, plane.meshRef);
      if (!raw) { hideDimensionLabel(); return; }
      endPt = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
    }
    if (activeTool === 'rect') {
      const l1 = worldToPlaneLocal(startPoint, plane);
      const l2 = worldToPlaneLocal(endPt, plane);
      const pts = [
        planeLocalToWorld(l1.x, l1.y, plane),
        planeLocalToWorld(l2.x, l1.y, plane),
        planeLocalToWorld(l2.x, l2.y, plane),
        planeLocalToWorld(l1.x, l2.y, plane),
        planeLocalToWorld(l1.x, l1.y, plane),
      ];
      updateShapePreview(pts, plane.color);
    } else {
      updateShapePreview(computeCircleGeometry(startPoint, endPt, plane), plane.color);
    }
    showDimensionLabel(e.clientX, e.clientY, startPoint, endPt, plane);

  } else if (drawState === PLANE_DRAG) {
    handleGizmoDrag(e);

  } else if (drawState === GROUP_DRAG) {
    handleGroupDrag(e);

  } else if (solidDrag) {
    handleSolidDrag(e);

  } else if (activeTool === 'select' && drawState === SELECT_HANDLE_DRAGGING) {
    handleSelectDrag(e);

  } else if (activeTool === 'select' && lassoState) {
    const dist = Math.hypot(e.clientX - lassoState.startX, e.clientY - lassoState.startY);
    if (dist >= 8) {
      lassoState.started = true;
      updateLassoDisplay(lassoState.startX, lassoState.startY, e.clientX, e.clientY);
    }

  } else if ((activeTool === 'line' || activeTool === 'freehand' || activeTool === 'rect' || activeTool === 'circle') && drawState === STATE_IDLE) {
    // Show snap ring while hovering before the first point is placed
    const plane = getActivePlaneFn();
    if (!plane) return;
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    if (snap) showSnapIndicator(snap.point, plane.normal);
    else      hideSnapIndicator();
  }
}

function onPointerUp(e) {
  if (activeTool === 'line') {
    if (!pointerDownPos) return;
    const dx = e.clientX - pointerDownPos.x;
    const dy = e.clientY - pointerDownPos.y;
    const didMove = Math.sqrt(dx * dx + dy * dy) >= TAP_MOVE_THRESHOLD;
    pointerDownPos = null;
    if (didMove) return;
    handleLineTap(e);

  } else if (activeTool === 'freehand') {
    if (drawState !== STATE_FREEHAND_DRAWING) return;
    if (e.pointerId !== activePointerId) return;

    if (rawPoints3D.length < 3) {
      freehandStartSnap = null;
      cancelFreehand();
      return;
    }

    // Snap end point (endpoint priority, line snap fallback)
    let endSnap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    if (endSnap) {
      rawPoints3D[rawPoints3D.length - 1] = { ...endSnap.point };
    } else if (rawPoints3D.length > 3) {
      // Allow snapping end to the start of this same stroke to close a loop.
      // The current stroke isn't in strokes[] yet, so we project its start point manually.
      const sp     = rawPoints3D[0];
      const canvas = renderer.domElement;
      const rect   = canvas.getBoundingClientRect();
      const v      = new THREE.Vector3(sp.x, sp.y, sp.z).project(camera);
      if (v.z <= 1) {
        const px = (v.x *  0.5 + 0.5) * canvas.clientWidth  + rect.left;
        const py = (v.y * -0.5 + 0.5) * canvas.clientHeight + rect.top;
        if (Math.hypot(e.clientX - px, e.clientY - py) < SNAP_RADIUS_PX) {
          rawPoints3D[rawPoints3D.length - 1] = { ...sp };
        }
      }
    }

    const plane = getActivePlaneFn();
    if (plane) commitFreehand(rawPoints3D, plane, freehandStartSnap, endSnap);
    freehandStartSnap = null;
    hideSnapIndicator();
    cancelFreehand();

  } else if (activeTool === 'erase') {
    if (!pointerDownPos) return;
    const dx = e.clientX - pointerDownPos.x;
    const dy = e.clientY - pointerDownPos.y;
    pointerDownPos = null;
    if (Math.hypot(dx, dy) >= TAP_MOVE_THRESHOLD) return; // orbit gesture, not tap
    setNDC(e);
    const { stroke, solid } = pickFrontmost(e);
    if (solid)       deleteSolid(solid.id);
    else if (stroke) deleteStroke(stroke.id);

  } else if (activeTool === 'rect' || activeTool === 'circle') {
    if (!pointerDownPos) return;
    const dx = e.clientX - pointerDownPos.x;
    const dy = e.clientY - pointerDownPos.y;
    pointerDownPos = null;
    if (Math.hypot(dx, dy) >= TAP_MOVE_THRESHOLD) return; // orbit gesture, not tap
    handleShapeTap(e);

  } else if (activeTool === 'annotate') {
    if (!pointerDownPos) return;
    const dx = e.clientX - pointerDownPos.x;
    const dy = e.clientY - pointerDownPos.y;
    pointerDownPos = null;
    if (Math.hypot(dx, dy) >= TAP_MOVE_THRESHOLD) return; // orbit gesture, not tap
    handleAnnotatePointerUp(e);

  } else if (activeTool === 'select') {
    handleSelectPointerUp(e);
  }
}

// ─── Line tool ────────────────────────────────────────────────────────────────
function handleLineTap(e) {
  const plane = getActivePlaneFn();
  if (!plane || !plane.meshRef) return;

  if (drawState === STATE_IDLE) {
    // Use pointerdown screen position (not drifted pointerup position) for start placement
    const pdx = pendingStartScreenPos?.x ?? e.clientX;
    const pdy = pendingStartScreenPos?.y ?? e.clientY;
    pendingStartScreenPos = null;

    const snap = pendingLineStartSnap ?? snapEndpoint(pdx, pdy) ?? snapLine(pdx, pdy);
    pendingLineStartSnap = null;
    const point = snap
      ? new THREE.Vector3(snap.point.x, snap.point.y, snap.point.z)
      : (() => {
          const raw = getPlaneIntersection({ clientX: pdx, clientY: pdy }, plane.meshRef);
          if (!raw) return null;
          const g = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
          return new THREE.Vector3(g.x, g.y, g.z);
        })();
    if (!point) return;

    startPoint      = point instanceof THREE.Vector3 ? point : point.clone();
    startSnapTarget = snap;
    placeStartMarker(startPoint, plane.color);
    hideSnapIndicator();
    drawState = STATE_AWAITING_SECOND;
    showCoordBarForSecond(startPoint, plane);

  } else if (drawState === STATE_AWAITING_SECOND) {
    // Endpoint snap first, line snap fallback, grid snap last
    const snap = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    const point = snap
      ? new THREE.Vector3(snap.point.x, snap.point.y, snap.point.z)
      : (() => {
          const raw = getPlaneIntersection(e, plane.meshRef);
          if (!raw) return null;
          const g = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
          return new THREE.Vector3(g.x, g.y, g.z);
        })();
    if (!point) return;

    commitLine(startPoint, point, plane, startSnapTarget, snap);
    startSnapTarget = null;
    hideSnapIndicator();
    removeLinePreview();
    hideDimensionLabel();
    cancelCurrentStroke();
  }
}

function commitLine(p1, p2, plane, startSnap, endSnap) {
  const controlPoints = [
    { x: p1.x, y: p1.y, z: p1.z },
    { x: p2.x, y: p2.y, z: p2.z },
  ];

  const lineObj     = buildLineObject(controlPoints, plane.color);
  const handleGroup = buildHandleGroup(controlPoints, plane.color);
  handleGroup.visible = false;

  const strokeGroup = new THREE.Group();
  strokeGroup.add(lineObj);
  strokeGroup.add(handleGroup);
  scene.add(strokeGroup);

  const stroke = {
    id:               `stroke_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    planeId:          plane.id,
    type:             'line',
    color:            plane.color,
    strokeColor:      null,
    selected:         false,
    points:           controlPoints,
    snapConnections:  [],
    endpointLinks:    [],
    threeObject:      strokeGroup,
    lineRef:          lineObj,
    handleGroupRef:   handleGroup,
  };

  handleGroup.children.forEach(mesh => { mesh.userData.strokeId = stroke.id; });
  _applySnapConnections(stroke, startSnap, endSnap);

  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId: stroke.id });
  saveCb?.();
}

function cancelCurrentStroke() {
  removeStartMarker();
  removeLinePreview();
  hideDimensionLabel();
  hideCoordBar();
  startPoint            = null;
  pendingLineStartSnap  = null;
  pendingStartScreenPos = null;
  drawState             = STATE_IDLE;
}

// ─── Rect / Circle tool ───────────────────────────────────────────────────────
function handleShapeTap(e) {
  const plane = getActivePlaneFn();
  if (!plane || !plane.meshRef) return;

  if (drawState === STATE_IDLE) {
    const pdx = pendingStartScreenPos?.x ?? e.clientX;
    const pdy = pendingStartScreenPos?.y ?? e.clientY;
    pendingStartScreenPos = null;
    const snap  = pendingLineStartSnap ?? snapEndpoint(pdx, pdy) ?? snapLine(pdx, pdy);
    pendingLineStartSnap  = null;
    const point = snap
      ? new THREE.Vector3(snap.point.x, snap.point.y, snap.point.z)
      : (() => {
          const raw = getPlaneIntersection({ clientX: pdx, clientY: pdy }, plane.meshRef);
          if (!raw) return null;
          const g = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
          return new THREE.Vector3(g.x, g.y, g.z);
        })();
    if (!point) return;

    startPoint      = point;
    startSnapTarget = snap;
    placeStartMarker(startPoint, plane.color);
    hideSnapIndicator();
    drawState = STATE_AWAITING_SECOND;

  } else if (drawState === STATE_AWAITING_SECOND) {
    const snap  = snapEndpoint(e.clientX, e.clientY) ?? snapLine(e.clientX, e.clientY);
    const point = snap
      ? new THREE.Vector3(snap.point.x, snap.point.y, snap.point.z)
      : (() => {
          const raw = getPlaneIntersection(e, plane.meshRef);
          if (!raw) return null;
          const g = applyGridSnap({ x: raw.x, y: raw.y, z: raw.z }, plane);
          return new THREE.Vector3(g.x, g.y, g.z);
        })();
    if (!point) return;

    if (activeTool === 'rect') {
      commitRect(startPoint, point, plane, startSnapTarget, snap);
    } else {
      commitCircle(startPoint, point, plane, startSnapTarget, snap);
    }
    startSnapTarget = null;
    hideSnapIndicator();
    removeLinePreview();
    hideDimensionLabel();
    cancelCurrentStroke();
  }
}

function commitRect(p1, p2, plane, startSnap, endSnap) {
  // Compute 4 right-angle corners in plane-local space, then convert back to world
  const l1 = worldToPlaneLocal(p1, plane);
  const l2 = worldToPlaneLocal(p2, plane);
  const controlPoints = [
    { ...planeLocalToWorld(l1.x, l1.y, plane) },
    { ...planeLocalToWorld(l2.x, l1.y, plane) },
    { ...planeLocalToWorld(l2.x, l2.y, plane) },
    { ...planeLocalToWorld(l1.x, l2.y, plane) },
  ].map(p => ({ x: p.x, y: p.y, z: p.z }));

  const lineObj     = buildLineObject([...controlPoints, controlPoints[0]], plane.color, true);
  const handleGroup = buildHandleGroup(controlPoints, plane.color);
  handleGroup.visible = false;

  const strokeGroup = new THREE.Group();
  strokeGroup.add(lineObj);
  strokeGroup.add(handleGroup);
  scene.add(strokeGroup);

  const stroke = {
    id:              `stroke_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    planeId:         plane.id,
    type:            'rect',
    color:           plane.color,
    strokeColor:     null,
    selected:        false,
    points:          controlPoints,
    snapConnections: [],
    endpointLinks:   [],
    threeObject:     strokeGroup,
    lineRef:         lineObj,
    handleGroupRef:  handleGroup,
  };
  handleGroup.children.forEach(mesh => { mesh.userData.strokeId = stroke.id; });
  _applySnapConnections(stroke, startSnap, endSnap);

  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId: stroke.id });
  saveCb?.();
}

function commitCircle(centerPt, rimPt, plane, startSnap, endSnap) {
  // Like a rect's corners, both points belong on the plane even if a snap target isn't
  const controlPoints = [centerPt, rimPt].map(pt => {
    const local = worldToPlaneLocal(pt, plane);
    const { x, y, z } = planeLocalToWorld(local.x, local.y, plane);
    return { x, y, z };
  });
  const geomPts     = computeCircleGeometry(...controlPoints, plane);
  const lineObj     = buildLineObject(geomPts, plane.color, true);
  const handleGroup = buildHandleGroup(controlPoints, plane.color);
  handleGroup.visible = false;

  const strokeGroup = new THREE.Group();
  strokeGroup.add(lineObj);
  strokeGroup.add(handleGroup);
  scene.add(strokeGroup);

  const stroke = {
    id:              `stroke_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    planeId:         plane.id,
    type:            'circle',
    color:           plane.color,
    strokeColor:     null,
    selected:        false,
    points:          controlPoints,
    snapConnections: [],
    endpointLinks:   [],
    threeObject:     strokeGroup,
    lineRef:         lineObj,
    handleGroupRef:  handleGroup,
  };
  handleGroup.children.forEach(mesh => { mesh.userData.strokeId = stroke.id; });
  _applySnapConnections(stroke, startSnap, endSnap);

  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId: stroke.id });
  saveCb?.();
}

// ─── Freehand tool ────────────────────────────────────────────────────────────
function commitFreehand(rawPoints, plane, startSnap, endSnap) {
  let controlPoints = simplifyPoints(rawPoints, 0.05);
  if (controlPoints.length < 2) return;

  // Grid-snap simplified control points; skip endpoints that already locked to a stroke
  controlPoints = controlPoints.map((pt, i) => {
    if (i === 0 && startSnap) return pt;
    if (i === controlPoints.length - 1 && endSnap) return pt;
    return applyGridSnap(pt, plane);
  });

  const lineObj     = buildLineObject(controlPoints, plane.color);
  const handleGroup = buildHandleGroup(controlPoints, plane.color);
  handleGroup.visible = false;

  const strokeGroup = new THREE.Group();
  strokeGroup.add(lineObj);
  strokeGroup.add(handleGroup);
  scene.add(strokeGroup);

  const stroke = {
    id:               `stroke_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    planeId:          plane.id,
    type:             'freehand',
    color:            plane.color,
    strokeColor:      null,
    selected:         false,
    points:           controlPoints,
    snapConnections:  [],
    endpointLinks:    [],
    threeObject:      strokeGroup,
    lineRef:          lineObj,
    handleGroupRef:   handleGroup,
  };

  handleGroup.children.forEach(mesh => { mesh.userData.strokeId = stroke.id; });
  _applySnapConnections(stroke, startSnap, endSnap);

  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId: stroke.id });
  saveCb?.();
}

function cancelFreehand() {
  if (freehandPreviewLine) {
    scene.remove(freehandPreviewLine);
    freehandPreviewLine.geometry.dispose();
    freehandPreviewLine.material.dispose();
    freehandPreviewLine = null;
  }
  rawPoints3D     = [];
  activePointerId = null;
  if (drawState === STATE_FREEHAND_DRAWING) drawState = STATE_IDLE;
}

// ─── Delete stroke ────────────────────────────────────────────────────────────
function deleteStroke(strokeId) {
  const idx = strokes.findIndex(s => s.id === strokeId);
  if (idx === -1) return;
  const stroke = strokes[idx];

  if (stroke.selected) deselectAll();
  scene.remove(stroke.threeObject);
  stroke.lineRef.geometry.dispose();
  stroke.lineRef.material.dispose();
  stroke.handleGroupRef.children.forEach(m => { m.geometry.dispose(); m.material.dispose(); });

  removeLinksTo(stroke);

  strokes.splice(idx, 1);
  // Remove this stroke's history entries (erase is not undoable)
  history.splice(0, history.length, ...history.filter(e => e.strokeId !== strokeId));
  saveCb?.();
}

// ─── Snap connections ─────────────────────────────────────────────────────────
function _applySnapConnections(newStroke, startSnap, endSnap) {
  const snaps = [
    { snap: startSnap, myIndex: 0 },
    // A rect's second tap sets the corner opposite the first
    { snap: endSnap,   myIndex: newStroke.type === 'rect' ? 2 : newStroke.points.length - 1 },
  ];
  for (const { snap, myIndex } of snaps) {
    if (!snap) continue;
    const target = strokes.find(s => s.id === snap.strokeId);
    if (!target) continue;

    if (!newStroke.snapConnections.includes(snap.strokeId))
      newStroke.snapConnections.push(snap.strokeId);
    if (!target.snapConnections.includes(newStroke.id))
      target.snapConnections.push(newStroke.id);

    // Link only when the snap matched an actual endpoint (not mid-line) and the two really
    // meet: a rect or circle stays on its own plane even if the snap target is on another
    const mine  = newStroke.points[myIndex];
    const meets = Math.hypot(mine.x - snap.point.x, mine.y - snap.point.y, mine.z - snap.point.z) < 1e-4;
    if (snap.pointIndex !== undefined && meets) {
      const theirIndex = snap.pointIndex;
      if (!newStroke.endpointLinks.some(l => l.targetId === snap.strokeId && l.myIndex === myIndex))
        newStroke.endpointLinks.push({ targetId: snap.strokeId, myIndex, theirIndex });
      if (!target.endpointLinks.some(l => l.targetId === newStroke.id && l.myIndex === theirIndex))
        target.endpointLinks.push({ targetId: newStroke.id, myIndex: theirIndex, theirIndex: myIndex });
    }
  }
}

// Make every connected stroke forget this one (call when deleting it)
function removeLinksTo(stroke) {
  stroke.snapConnections.forEach(otherId => {
    const other = strokes.find(s => s.id === otherId);
    if (!other) return;
    other.snapConnections = other.snapConnections.filter(id => id !== stroke.id);
    other.endpointLinks   = other.endpointLinks.filter(l => l.targetId !== stroke.id);
  });
}

// Put one control point somewhere. Doesn't redraw the stroke or move anything else.
function setPoint(stroke, index, { x, y, z }) {
  stroke.points[index] = { x, y, z };
  stroke.handleGroupRef.children[index]?.position.set(x, y, z);
}

function shiftPoint(stroke, index, shift) {
  const { x, y, z } = stroke.points[index];
  setPoint(stroke, index, { x: x + shift.x, y: y + shift.y, z: z + shift.z });
}

// Move a control point the way dragging its handle does, along with everything linked to it
function moveHandle(stroke, index, pos) {
  const moved = [index];
  if (stroke.type === 'circle' && index === 0) { // the center carries the whole circle
    shiftPoint(stroke, 1, new THREE.Vector3().subVectors(pos, stroke.points[0]));
    moved.push(1);
  }
  setPoint(stroke, index, pos);
  regenerateStrokeGeometry(stroke);
  followLinks(moved.map(i => ({ stroke, index: i })));
}

// Bring along everything linked to points that have just moved.
// moved: [{ stroke, index }], already in their new places
//
// A line or freehand stroke stretches: only its linked end moves. A rect or circle is carried
// as a whole, so it keeps its shape, and whatever is linked to the rest of it comes along too.
function followLinks(moved) {
  const key     = (stroke, index) => `${stroke.id}:${index}`;
  const settled = new Set(moved.map(m => key(m.stroke, m.index)));
  const sources = new Set(moved.map(m => m.stroke)); // already as the user wants them
  const changed = new Set();
  const queue   = [...moved];
  const pulled  = new Map(); // rect or circle → how far each of its linked points was pulled

  while (queue.length || pulled.size) {
    if (queue.length) {
      const { stroke, index } = queue.shift();
      for (const link of stroke.endpointLinks) {
        if (link.myIndex !== index) continue;
        const target = strokes.find(s => s.id === link.targetId);
        if (!target || settled.has(key(target, link.theirIndex))) continue;

        const pull = new THREE.Vector3().subVectors(stroke.points[index], target.points[link.theirIndex]);
        setPoint(target, link.theirIndex, stroke.points[index]);
        settled.add(key(target, link.theirIndex));
        changed.add(target);
        queue.push({ stroke: target, index: link.theirIndex });
        if ((target.type === 'rect' || target.type === 'circle') && !sources.has(target)) {
          pulled.set(target, [...(pulled.get(target) ?? []), pull]);
        }
      }
    } else {
      // Every direct link is in place, so carry the rest of one pulled shape. If its points
      // were pulled different ways, the rest goes by the average.
      const [shape, pulls] = pulled.entries().next().value;
      pulled.delete(shape);
      const shift = pulls.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(pulls.length);
      shape.points.forEach((_, index) => {
        if (settled.has(key(shape, index))) return;
        shiftPoint(shape, index, shift);
        settled.add(key(shape, index));
        queue.push({ stroke: shape, index });
      });
    }
  }
  changed.forEach(regenerateStrokeGeometry);
}

// After whole strokes have moved or been reshaped, bring along everything linked to them
function pullLinkedStrokes(movedIds) {
  followLinks(strokes
    .filter(s => movedIds.includes(s.id))
    .flatMap(stroke => stroke.points.map((_, index) => ({ stroke, index }))));
}

// ─── Snap indicator ───────────────────────────────────────────────────────────
function showSnapIndicator(point, planeNormal) {
  if (!snapIndicatorMesh) {
    const geo = new THREE.RingGeometry(0.15, 0.22, 24);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
    });
    snapIndicatorMesh = new THREE.Mesh(geo, mat);
    scene.add(snapIndicatorMesh);
  }
  const normal = new THREE.Vector3(planeNormal.x, planeNormal.y, planeNormal.z).normalize();
  snapIndicatorMesh.position.set(point.x, point.y, point.z);
  snapIndicatorMesh.position.addScaledVector(normal, 0.02); // prevent z-fighting
  snapIndicatorMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
  snapIndicatorMesh.visible = true;
}

function hideSnapIndicator() {
  if (snapIndicatorMesh) snapIndicatorMesh.visible = false;
}

// ─── Move gizmo interaction ───────────────────────────────────────────────────
function handleGizmoPointerDown(e) {
  setNDC(e);
  const gizmoMeshes = getAllPlanes().flatMap(p => p.moveGizmoMeshes ?? []);
  if (!gizmoMeshes.length) return false;
  const hits = raycaster.intersectObjects(gizmoMeshes, false);
  if (!hits.length) return false;

  const hit     = hits[0];
  const axis    = hit.object.userData.gizmoAxis;    // THREE.Vector3
  const planeId = hit.object.userData.gizmoPlaneId;
  const plane   = getPlaneById(planeId);
  if (!plane || !axis) return false;

  // Helper plane: contains drag axis, best-facing the camera
  const camDir = camera.getWorldDirection(new THREE.Vector3());
  const perp   = new THREE.Vector3().crossVectors(axis, camDir);
  const hNorm  = new THREE.Vector3().crossVectors(perp, axis).normalize();
  if (hNorm.lengthSq() < 0.001) hNorm.copy(camDir); // axis parallel to camera → fallback
  const helperPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(hNorm, hit.point);

  deselectAll();
  planeDragState = {
    plane,
    axis:       axis.clone(),
    helperPlane,
    startHitPt: hit.point.clone(),
    startPos:   new THREE.Vector3(plane.position.x, plane.position.y, plane.position.z),
  };
  drawState = PLANE_DRAG;
  getControls().enabled = false;
  renderer.domElement.setPointerCapture(e.pointerId);
  return true;
}

function handleGizmoDrag(e) {
  if (!planeDragState) return;
  const { plane, axis, helperPlane, startHitPt, startPos } = planeDragState;
  setNDC(e);
  const hitPt = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(helperPlane, hitPt)) return;

  const delta  = hitPt.clone().sub(startHitPt).dot(axis);
  const newPos = startPos.clone().addScaledVector(axis, delta);
  const dp     = newPos.clone().sub(new THREE.Vector3(plane.position.x, plane.position.y, plane.position.z));

  plane.threeObject.position.copy(newPos);
  plane.position = { x: newPos.x, y: newPos.y, z: newPos.z };
  if (plane.moveGizmoGroup) plane.moveGizmoGroup.position.copy(newPos);

  // Live-update side panel position inputs (skip any field that is focused)
  const ppx = document.getElementById('plane-pos-x');
  const ppy = document.getElementById('plane-pos-y');
  const ppz = document.getElementById('plane-pos-z');
  if (ppx && document.activeElement !== ppx) ppx.value = newPos.x.toFixed(2);
  if (ppy && document.activeElement !== ppy) ppy.value = newPos.y.toFixed(2);
  if (ppz && document.activeElement !== ppz) ppz.value = newPos.z.toFixed(2);

  movePlaneContents(plane.id, dp.x, dp.y, dp.z);
}

// ─── Select tool ──────────────────────────────────────────────────────────────
function handleSelectPointerDown(e) {
  setNDC(e);

  // 1. Try handle spheres on already-selected strokes
  const allHandleMeshes = strokes.flatMap(s =>
    (s.handleGroupRef?.visible) ? s.handleGroupRef.children : []
  );

  const handleHits = raycaster.intersectObjects(allHandleMeshes);
  if (handleHits.length > 0) {
    const hitMesh    = handleHits[0].object;
    const strokeId   = hitMesh.userData.strokeId;
    const pointIndex = hitMesh.userData.pointIndex;
    const stroke     = strokes.find(s => s.id === strokeId);
    if (stroke) {
      dragState = {
        stroke,
        pointIndex,
        oldPoint: { ...stroke.points[pointIndex] },
      };
      drawState = SELECT_HANDLE_DRAGGING;
      renderer.domElement.setPointerCapture(e.pointerId);
      return;
    }
  }

  // 2. Try solid meshes before strokes — solid sits on top of its source stroke,
  //    so checking solids first prevents the buried Line2 from stealing the click.
  const solidHit = intersectSolids()[0];
  if (solidHit) {
    const solid = solids.find(s => s.meshRef === solidHit.object);
    if (selectedSolidId !== solid.id) selectSolid(solid);
    startSolidDrag(e, solid, solidHit.point);
    return;
  }

  // 3. Try line geometries (Line2 uses pixel-space threshold based on linewidth)
  const lineHits = intersectStrokes(e);
  if (lineHits.length > 0) {
    const stroke = strokes.find(s => s.lineRef === lineHits[0].object);
    if (stroke) {
      if (e.ctrlKey || e.metaKey) {
        addToSelection(stroke);
      } else if (selectedStrokeIds.has(stroke.id) && selectedStrokeIds.size > 1) {
        // Start group drag — keeps current multi-selection
        startGroupDrag(e);
      } else {
        selectStroke(stroke);
      }
      return;
    }
  }

  // 4. Nothing hit — start lasso rect
  if (!(e.ctrlKey || e.metaKey)) deselectAll();
  lassoState = { startX: e.clientX, startY: e.clientY, additive: e.ctrlKey || e.metaKey, started: false };
  renderer.domElement.setPointerCapture(e.pointerId);
}

function handleSelectDrag(e) {
  if (!dragState) return;
  // Use the stroke's own plane for intersection so handles move along the correct surface
  const plane = getPlaneById(dragState.stroke.planeId) || getActivePlaneFn();
  if (!plane || !plane.meshRef) return;

  const pt = getPlaneIntersection(e, plane.meshRef);
  if (!pt) return;

  moveHandle(dragState.stroke, dragState.pointIndex, pt);
}

function handleSelectPointerUp(e) {
  if (solidDrag) {
    if (e.pointerId === solidDrag.pointerId) endSolidDrag();
    return;
  }

  if (drawState === PLANE_DRAG) {
    drawState      = SELECT_IDLE;
    planeDragState = null;
    getControls().enabled = (activeTool === 'orbit');
    saveCb?.();
    return;
  }

  if (drawState === GROUP_DRAG) {
    drawState = SELECT_IDLE;
    getControls().enabled = (activeTool === 'orbit');
    if (groupDragState) {
      const entries = [];
      selectedStrokeIds.forEach(id => {
        const s       = strokes.find(st => st.id === id);
        const origPts = groupDragState.startPositions.get(id);
        if (!s || !origPts) return;
        entries.push({ strokeId: id, oldPoints: origPts, newPoints: s.points.map(p => ({ ...p })) });
      });
      if (entries.some(en => JSON.stringify(en.oldPoints) !== JSON.stringify(en.newPoints))) {
        pushHistory({ action: 'move_group', entries });
        saveCb?.();
      }
      groupDragState = null;
    }
    return;
  }

  if (lassoState) {
    if (lassoState.started) finalizeLasso(lassoState.startX, lassoState.startY, e.clientX, e.clientY, lassoState.additive);
    hideLassoRectEl();
    lassoState = null;
    return;
  }

  if (drawState !== SELECT_HANDLE_DRAGGING || !dragState) return;

  const { stroke, pointIndex, oldPoint } = dragState;
  const newPoint = { ...stroke.points[pointIndex] };

  if (oldPoint.x !== newPoint.x || oldPoint.y !== newPoint.y || oldPoint.z !== newPoint.z) {
    pushHistory({ action: 'reshape_stroke', strokeId: stroke.id, pointIndex, oldPoint, newPoint });
    saveCb?.();
  }

  dragState = null;
  drawState = SELECT_IDLE;

  void e;
}

function selectStroke(stroke) {
  deselectAll();
  stroke.selected = true;
  stroke.lineRef.material.color.set(0xffff00);
  stroke.handleGroupRef.visible = true;
  selectedStroke = stroke;
  selectedStrokeIds.add(stroke.id);
  if (stroke.type === 'line' && stroke.points.length === 2) {
    const plane = getPlaneById(stroke.planeId) || getActivePlaneFn();
    if (plane) showCoordBarForSelect(stroke, plane);
  }
  colorTargetId = stroke.id;
  strokeSelectCb?.(stroke.strokeColor || stroke.color, !!stroke.strokeColor);
  const extrudeBtn = document.getElementById('extrude-btn');
  if (extrudeBtn) extrudeBtn.classList.toggle('visible', isExtrudableStroke(stroke));
}

function addToSelection(stroke) {
  if (selectedStrokeIds.has(stroke.id)) {
    // Toggle off
    selectedStrokeIds.delete(stroke.id);
    stroke.selected = false;
    stroke.lineRef.material.color.set(new THREE.Color(stroke.strokeColor || stroke.color));
    stroke.handleGroupRef.visible = false;
    if (selectedStroke?.id === stroke.id) {
      commitSelectEdit();
      selectedStroke = null;
      hideCoordBar();
      strokeSelectCb?.(null, false);
    }
    return;
  }
  // Downgrade primary to secondary (orange, no handles, no coord bar)
  if (selectedStroke) {
    selectedStroke.lineRef.material.color.set(0xff8c00);
    selectedStroke.handleGroupRef.visible = false;
    commitSelectEdit();
    hideCoordBar();
    strokeSelectCb?.(null, false);
    selectedStroke = null;
  }
  stroke.selected = true;
  stroke.lineRef.material.color.set(0xff8c00);
  selectedStrokeIds.add(stroke.id);
}

function deselectAll() {
  commitSelectEdit();
  endSolidDrag();
  commitSolidEdit();
  selectedStrokeIds.forEach(id => {
    const s = strokes.find(st => st.id === id);
    if (s) {
      s.lineRef.material.color.set(new THREE.Color(s.strokeColor || s.color));
      s.handleGroupRef.visible = false;
      s.selected = false;
    }
  });
  selectedStrokeIds.clear();
  if (selectedStroke) {
    selectedStroke = null;
    strokeSelectCb?.(null, false);
  }
  deselectSolid();
  const extrudeBtn = document.getElementById('extrude-btn');
  if (extrudeBtn) extrudeBtn.classList.remove('visible');
  dragState = null;
  selectEditOldPoints = null;
  hideCoordBar();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function buildLineObject(controlPoints, color, noSmooth = false) {
  const pts      = noSmooth ? controlPoints : catmullRomCurve(controlPoints, 20);
  const positions = pts.flatMap(p => [p.x, p.y, p.z]);
  const geo       = new LineGeometry();
  geo.setPositions(positions);
  const mat = new LineMaterial({
    color:      new THREE.Color(color),
    linewidth:  lineWidth,
    resolution: new THREE.Vector2(renderer.domElement.clientWidth, renderer.domElement.clientHeight),
  });
  return new Line2(geo, mat);
}

// ─── Solid (extrude) helpers ──────────────────────────────────────────────────

function isExtrudableStroke(stroke) {
  if (stroke.type === 'rect' || stroke.type === 'circle') return true;
  if (stroke.type === 'freehand' && stroke.points.length >= 3) {
    const p0 = stroke.points[0];
    const pn = stroke.points[stroke.points.length - 1];
    const d2 = (p0.x - pn.x) ** 2 + (p0.y - pn.y) ** 2 + (p0.z - pn.z) ** 2;
    return d2 < 0.02; // within ~0.14 world units = closed loop
  }
  return false;
}

// A closed stroke's outline in plane-local 2D: what a solid stores and is built from
function getOutline(stroke, plane) {
  if (stroke.type === 'circle') {
    const c = worldToPlaneLocal(stroke.points[0], plane);
    const r = worldToPlaneLocal(stroke.points[1], plane);
    return { shapePoints: null, arcData: { cx: c.x, cy: c.y, r: Math.hypot(r.x - c.x, r.y - c.y) } };
  }
  const pts = stroke.type === 'rect' ? stroke.points : catmullRomCurve(stroke.points, 24);
  return { shapePoints: pts.map(p => worldToPlaneLocal(p, plane)), arcData: null };
}

function sameOutline(a, b) {
  const near = (p, q) => Math.abs(p - q) < 1e-4;
  if (a.arcData && b.arcData) return Object.keys(a.arcData).every(k => near(a.arcData[k], b.arcData[k]));
  return a.shapePoints?.length === b.shapePoints?.length
      && !!a.shapePoints?.every((p, i) => near(p.x, b.shapePoints[i].x) && near(p.y, b.shapePoints[i].y));
}

function moveOutline({ shapePoints, arcData }, dx, dy) {
  return {
    shapePoints: shapePoints?.map(p => ({ x: p.x + dx, y: p.y + dy })) ?? null,
    arcData:     arcData && { ...arcData, cx: arcData.cx + dx, cy: arcData.cy + dy },
  };
}

function buildSolidGeometry({ shapePoints, arcData, depth, bevelEnabled, bevelSize, bevelSegments }) {
  const shape = new THREE.Shape();
  if (arcData) {
    shape.absarc(arcData.cx, arcData.cy, arcData.r, 0, Math.PI * 2, false);
  } else {
    shape.setFromPoints(shapePoints.map(p => new THREE.Vector2(p.x, p.y)));
    shape.closePath();
  }
  const bevelled = bevelEnabled && bevelSize > 0;
  return new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled:   bevelled,
    bevelSegments:  bevelled ? bevelSegments : 0,
    bevelSize:      bevelled ? bevelSize     : 0,
    bevelThickness: bevelled ? bevelSize     : 0,
  });
}

// Build a solid's mesh and add it to the sketch. data: every saved field of a solid.
function addSolid(data, plane) {
  const material = new THREE.MeshStandardMaterial({
    color:     new THREE.Color(data.color),
    roughness: 0.65,
    metalness: 0.05,
    side:      THREE.DoubleSide,
  });
  const solid = { ...data, meshRef: new THREE.Mesh(buildSolidGeometry(data), material) };
  solid.meshRef.visible = plane.linesVisible !== false;
  alignSolidToPlane(solid.meshRef, plane);
  scene.add(solid.meshRef);
  solids.push(solid);
  return solid;
}

// Change a solid's outline, depth, or bevel, and rebuild its mesh to match
function updateSolid(solid, changes) {
  Object.assign(solid, changes);
  solid.meshRef.geometry.dispose();
  solid.meshRef.geometry = buildSolidGeometry(solid);
}

// Give a solid a new outline. Rebuilding a detailed solid takes long enough to make dragging
// stutter, so if the outline has only moved, slide the mesh it already has.
function setSolidOutline(solid, outline) {
  const anchor = o => o.arcData ? { x: o.arcData.cx, y: o.arcData.cy } : o.shapePoints[0];
  const from = anchor(solid), to = anchor(outline);
  const dx = to.x - from.x, dy = to.y - from.y;
  if (!sameOutline(moveOutline(solid, dx, dy), outline)) {
    updateSolid(solid, outline);
  } else if (Math.hypot(dx, dy) > 1e-6) {
    solid.meshRef.geometry.translate(dx, dy, 0);
    Object.assign(solid, outline);
  }
}

// Keep solids matched to the sketch they came from. Runs whenever a stroke's shape changes.
function updateSolidsFrom(stroke) {
  const linked = solids.filter(s => s.sourceStrokeId === stroke.id);
  const plane  = linked.length && getPlaneById(stroke.planeId);
  if (!plane) return;
  const outline = getOutline(stroke, plane);
  // A shape squashed flat has no inside to extrude: keep the last good solid
  const area = outline.arcData ? outline.arcData.r ** 2 : Math.abs(THREE.ShapeUtils.area(outline.shapePoints));
  if (area < 1e-4) return;
  linked.forEach(solid => setSolidOutline(solid, outline));
}

// Solid geometry is plane-local, so matching the plane's transform puts it in place
function alignSolidToPlane(mesh, plane) {
  plane.threeObject.getWorldPosition(mesh.position);
  plane.threeObject.getWorldQuaternion(mesh.quaternion);
}

function selectSolid(solid) {
  deselectAll(); // also calls deselectSolid, so selectedSolidId is null here
  selectedSolidId = solid.id;
  solid.meshRef.material.emissive.set(0x4488bb);
  solid.meshRef.material.emissiveIntensity = 0.45;
  fillExtrudeInputs(solid);
  openCoordBar(['coord-row-extrude', 'coord-row-extrude-bevel']);
}

function deselectSolid() {
  if (!selectedSolidId) return;
  const solid = solids.find(s => s.id === selectedSolidId);
  if (solid) { solid.meshRef.material.emissive.set(0x000000); solid.meshRef.material.emissiveIntensity = 0; }
  selectedSolidId = null;
}

function showExtrudePanel(stroke) {
  extrudeSourceStroke = stroke;
  openCoordBar(['coord-row-extrude', 'coord-row-extrude-bevel', 'extrude-commit-btn']);
  document.getElementById('extrude-depth-input')?.focus();
}

const EXTRUDE_INPUTS = ['extrude-depth-input', 'extrude-bevel-enabled', 'extrude-bevel-size', 'extrude-bevel-segs'];

// Read the depth and bevel fields. A blank or invalid field keeps its value from `current`.
function readExtrudeInputs(current) {
  const [depthEl, enabledEl, sizeEl, segsEl] = EXTRUDE_INPUTS.map(id => document.getElementById(id));
  const depth = parseFloat(depthEl.value);
  const size  = parseFloat(sizeEl.value);
  const segs  = parseInt(segsEl.value, 10);
  return {
    depth:         depth > 0 ? Math.max(0.01, depth) : current.depth,
    bevelEnabled:  enabledEl.checked,
    bevelSize:     size >= 0 ? size : current.bevelSize,
    bevelSegments: segs >= 1 ? Math.min(16, segs) : current.bevelSegments,
  };
}

function fillExtrudeInputs(solid) {
  const [depthEl, enabledEl, sizeEl, segsEl] = EXTRUDE_INPUTS.map(id => document.getElementById(id));
  depthEl.value     = solid.depth;
  enabledEl.checked = solid.bevelEnabled;
  sizeEl.value      = solid.bevelSize;
  segsEl.value      = solid.bevelSegments;
}

function commitExtrude() {
  const stroke = extrudeSourceStroke;
  if (!stroke) return;
  const plane = getPlaneById(stroke.planeId) || getActivePlaneFn();
  if (!plane) return;

  const solid = addSolid({
    id:             `solid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sourceStrokeId: stroke.id,
    planeId:        plane.id,
    color:          stroke.strokeColor ?? stroke.color,
    ...readExtrudeInputs({ depth: 1, bevelSize: 0.08, bevelSegments: 8 }),
    ...getOutline(stroke, plane),
  }, plane);
  pushHistory({ action: 'add_solid', solidId: solid.id });
  saveCb?.();

  document.activeElement?.blur(); // put the phone keyboard away
  selectSolid(solid);             // ready to drag or adjust
}

// ── Editing a selected solid ───────────────────────────────────────────────────
function onSolidEditInput() {
  const solid = solids.find(s => s.id === selectedSolidId);
  if (!solid) return; // the fields are setting up a new solid
  const { depth, bevelEnabled, bevelSize, bevelSegments } = solid;
  solidEditOld ??= { depth, bevelEnabled, bevelSize, bevelSegments };
  updateSolid(solid, readExtrudeInputs(solid));
}

// Make the depth/bevel changes since the last commit one undo step
function commitSolidEdit() {
  const solid = solids.find(s => s.id === selectedSolidId);
  const old   = solidEditOld;
  solidEditOld = null;
  if (!solid || !old || Object.keys(old).every(k => old[k] === solid[k])) return;
  pushHistory({ action: 'edit_solid', solidId: solid.id, old });
  saveCb?.();
}

// ── Dragging a solid ───────────────────────────────────────────────────────────
// A solid slides along its own plane and takes its sketch with it. If the sketch has been
// erased, the solid moves by itself.
function startSolidDrag(e, solid, hitPoint) {
  const plane = getPlaneById(solid.planeId);
  if (!plane) return;
  const quat   = plane.threeObject.getWorldQuaternion(new THREE.Quaternion());
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  // Seen nearly edge-on, a tiny finger movement would cover a huge distance along the plane,
  // so follow the finger on a surface facing the camera instead
  const edgeOn = Math.abs(raycaster.ray.direction.dot(normal)) < 0.2;
  const facing = edgeOn ? camera.getWorldDirection(new THREE.Vector3()) : normal;
  const stroke = strokes.find(s => s.id === solid.sourceStrokeId);

  solidDrag = {
    solid, stroke, plane,
    pointerId:  e.pointerId,
    downPos:    { x: e.clientX, y: e.clientY },
    startHit:   hitPoint.clone(),
    surface:    new THREE.Plane().setFromNormalAndCoplanarPoint(facing, hitPoint),
    xAxis:      new THREE.Vector3(1, 0, 0).applyQuaternion(quat),
    yAxis:      new THREE.Vector3(0, 1, 0).applyQuaternion(quat),
    oldPoints:  stroke?.points.map(p => ({ ...p })),
    oldOutline: moveOutline(solid, 0, 0),
    moved:      false,
  };
  renderer.domElement.setPointerCapture(e.pointerId);
}

function handleSolidDrag(e) {
  const { solid, stroke, plane, pointerId, downPos, startHit, surface, xAxis, yAxis, oldPoints, oldOutline } = solidDrag;
  if (e.pointerId !== pointerId) return;
  if (!solidDrag.moved && Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) < TAP_MOVE_THRESHOLD) return;

  setNDC(e);
  const hit = raycaster.ray.intersectPlane(surface, new THREE.Vector3());
  if (!hit || hit.distanceTo(camera.position) > 60) return; // at the horizon: too far to be meant

  const delta = hit.sub(startHit);
  let dx = delta.dot(xAxis), dy = delta.dot(yAxis);
  if (snapEnabled && plane.gridSnap !== false) {
    // Move in grid steps, so a shape drawn on the grid stays on it
    const step = (plane.gridResolution ?? 0.5) / 2;
    dx = Math.round(dx / step) * step;
    dy = Math.round(dy / step) * step;
  }
  solidDrag.moved = true;

  if (!stroke) {
    setSolidOutline(solid, moveOutline(oldOutline, dx, dy));
    return;
  }
  const shift = xAxis.clone().multiplyScalar(dx).addScaledVector(yAxis, dy);
  oldPoints.forEach((p, i) => {
    stroke.points[i] = { x: p.x + shift.x, y: p.y + shift.y, z: p.z + shift.z };
    stroke.handleGroupRef.children[i]?.position.copy(stroke.points[i]);
  });
  regenerateStrokeGeometry(stroke); // moves the solid too
  pullLinkedStrokes([stroke.id]);
}

function endSolidDrag() {
  if (!solidDrag) return;
  const { solid, stroke, oldPoints, oldOutline } = solidDrag;
  solidDrag = null;
  if (sameOutline(solid, oldOutline)) return;
  if (stroke) {
    const newPoints = stroke.points.map(p => ({ ...p }));
    pushHistory({ action: 'move_group', entries: [{ strokeId: stroke.id, oldPoints, newPoints }] });
  } else {
    pushHistory({ action: 'edit_solid', solidId: solid.id, old: oldOutline });
  }
  saveCb?.();
}

// Remove a solid from the scene, the list, and the undo stack. Does not save.
function removeSolid(solid) {
  if (selectedSolidId === solid.id) deselectAll();
  scene.remove(solid.meshRef);
  solid.meshRef.geometry.dispose();
  solid.meshRef.material.dispose();
  solids.splice(solids.indexOf(solid), 1);
  history.splice(0, history.length, ...history.filter(e => e.solidId !== solid.id));
}

function deleteSolid(solidId) {
  const solid = solids.find(s => s.id === solidId);
  if (!solid) return;
  removeSolid(solid);
  saveCb?.();
}

function computeCircleGeometry(centerPt, rimPt, plane) {
  const c      = worldToPlaneLocal(centerPt, plane);
  const r      = worldToPlaneLocal(rimPt, plane);
  const radius = Math.sqrt((r.x - c.x) ** 2 + (r.y - c.y) ** 2);
  const N      = 64;
  const pts    = [];
  for (let i = 0; i <= N; i++) {
    const θ  = (i / N) * Math.PI * 2;
    const wp = planeLocalToWorld(c.x + radius * Math.cos(θ), c.y + radius * Math.sin(θ), plane);
    pts.push({ x: wp.x, y: wp.y, z: wp.z });
  }
  return pts;
}

// Returns geometry points appropriate for buildLineObject given the stroke type.
// For circle: computes circumference points from the 2 semantic points.
// For rect: closes the 4-corner loop.
// For line/freehand: returns points as-is (buildLineObject applies Catmull-Rom).
function getStrokeGeomPoints(type, points, plane) {
  if (type === 'circle') return plane ? computeCircleGeometry(points[0], points[1], plane) : points;
  if (type === 'rect')   return [...points, points[0]];
  return points;
}

function buildHandleGroup(controlPoints, color) {
  const group       = new THREE.Group();
  const handleColor = new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.5);

  controlPoints.forEach((pt, index) => {
    const geo  = new THREE.SphereGeometry(0.08, 8, 8);
    const mat  = new THREE.MeshBasicMaterial({ color: handleColor });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pt.x, pt.y, pt.z);
    mesh.userData.pointIndex = index;
    // userData.strokeId is set by the caller after stroke creation
    group.add(mesh);
  });

  return group;
}

function regenerateStrokeGeometry(stroke) {
  let pts;
  if (stroke.type === 'circle') {
    const plane = getPlaneById(stroke.planeId);
    pts = plane ? computeCircleGeometry(stroke.points[0], stroke.points[1], plane) : catmullRomCurve(stroke.points, 20);
  } else if (stroke.type === 'rect') {
    pts = [...stroke.points, stroke.points[0]];
  } else {
    pts = catmullRomCurve(stroke.points, 20);
  }
  const positions = pts.flatMap(p => [p.x, p.y, p.z]);
  stroke.lineRef.geometry.setPositions(positions);
  stroke.lineRef.computeLineDistances();
  updateSolidsFrom(stroke);
}

function createPreviewLine(points, color) {
  const vectors = points.map(p => new THREE.Vector3(p.x, p.y, p.z));
  const geo     = new THREE.BufferGeometry().setFromPoints(vectors);
  const mat     = new THREE.LineBasicMaterial({ color: new THREE.Color(color), opacity: 0.5, transparent: true });
  return new THREE.Line(geo, mat);
}

function updatePreviewLine(line, points) {
  const vectors = points.map(p => new THREE.Vector3(p.x, p.y, p.z));
  line.geometry.setFromPoints(vectors);
  line.geometry.attributes.position.needsUpdate = true;
}

function placeStartMarker(position, color) {
  if (startMarker) removeStartMarker();
  const geo  = new THREE.SphereGeometry(0.07, 8, 8);
  const mat  = new THREE.MeshBasicMaterial({ color: new THREE.Color(color) });
  startMarker = new THREE.Mesh(geo, mat);
  startMarker.position.copy(position);
  scene.add(startMarker);
}

function removeStartMarker() {
  if (!startMarker) return;
  scene.remove(startMarker);
  startMarker.geometry.dispose();
  startMarker.material.dispose();
  startMarker = null;
}

function getPlaneIntersection(event, planeMesh) {
  const canvas = renderer.domElement;
  const rect   = canvas.getBoundingClientRect();
  const ndcX   =  ((event.clientX - rect.left) / rect.width)  * 2 - 1;
  const ndcY   = -((event.clientY - rect.top)  / rect.height) * 2 + 1;
  raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);

  // Try finite mesh first (respects plane bounds)
  const hits = raycaster.intersectObject(planeMesh);
  if (hits.length > 0) return hits[0].point;

  // Fallback: infinite plane so drawing works at any camera angle.
  // Derive world-space normal and position from the mesh's current transform.
  const worldNormal   = new THREE.Vector3(0, 0, 1)
    .applyQuaternion(planeMesh.getWorldQuaternion(new THREE.Quaternion()));
  const worldPos      = planeMesh.getWorldPosition(new THREE.Vector3());
  const infinitePlane = new THREE.Plane().setFromNormalAndCoplanarPoint(worldNormal, worldPos);
  const target        = new THREE.Vector3();
  return raycaster.ray.intersectPlane(infinitePlane, target);
}

function setNDC(event) {
  const canvas = renderer.domElement;
  const rect   = canvas.getBoundingClientRect();
  const ndcX   =  ((event.clientX - rect.left) / rect.width)  * 2 - 1;
  const ndcY   = -((event.clientY - rect.top)  / rect.height) * 2 + 1;
  raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);
}

const HIT_BONUS = { touch: 20, pen: 14, mouse: 6 };

function intersectStrokes(event) {
  const bonus   = HIT_BONUS[event?.pointerType] ?? HIT_BONUS.mouse;
  // Raycaster ignores .visible, so leave out strokes on planes whose lines are hidden
  const targets = strokes.filter(s => s.threeObject.visible).map(s => s.lineRef);
  targets.forEach(ref => {
    ref.material._savedLW  = ref.material.linewidth;
    ref.material.linewidth = ref.material._savedLW + bonus;
  });
  const hits = raycaster.intersectObjects(targets);
  targets.forEach(ref => {
    ref.material.linewidth = ref.material._savedLW;
    delete ref.material._savedLW;
  });
  return hits;
}

// Visible solids under the pointer, nearest first (call setNDC first)
function intersectSolids() {
  return raycaster.intersectObjects(solids.map(s => s.meshRef).filter(m => m.visible), false);
}

// The stroke or solid nearest the camera under the pointer (call setNDC first).
// Erase can't be undone, so it must never delete something hidden behind another object.
function pickFrontmost(event) {
  const strokeHit = intersectStrokes(event)[0];
  const solidHit  = intersectSolids()[0];
  const stroke    = strokeHit && strokes.find(s => s.lineRef === strokeHit.object);
  const solid     = solidHit  && solids.find(s => s.meshRef === solidHit.object);
  if (!stroke || !solid) return { stroke, solid };

  // Without a bevel, a solid's outline lies flush on its back face — treat that as the solid
  const isOutline = solid.sourceStrokeId === stroke.id;
  const tolerance = isOutline ? -0.05 : 0.05;
  return strokeHit.distance <= solidHit.distance + tolerance ? { stroke } : { solid };
}

function pushHistory(entry) {
  history.push(entry);
  if (history.length > MAX_HISTORY) history.shift();
}

// ─── Public API ───────────────────────────────────────────────────────────────
// Carry everything on a plane along with it. Call after the plane itself has moved.
export function movePlaneContents(planeId, dx, dy, dz) {
  const planeStrokes = strokes.filter(s => s.planeId === planeId);
  planeStrokes.forEach(stroke => {
    stroke.points.forEach(pt => { pt.x += dx; pt.y += dy; pt.z += dz; });
    stroke.handleGroupRef?.children.forEach(h => {
      h.position.x += dx; h.position.y += dy; h.position.z += dz;
    });
    regenerateStrokeGeometry(stroke);
  });
  pullLinkedStrokes(planeStrokes.map(s => s.id));

  const plane = getPlaneById(planeId);
  if (plane) solids.filter(s => s.planeId === planeId).forEach(s => alignSolidToPlane(s.meshRef, plane));
}

export function undoLast() {
  cancelCurrentStroke();
  if (drawState === STATE_FREEHAND_DRAWING) cancelFreehand();
  // A typed change that isn't committed yet is the latest step, so it's what Undo should undo
  commitSelectEdit();
  commitDimEdit();
  endSolidDrag();
  commitSolidEdit();

  if (history.length === 0) return;
  const entry = history.pop();

  if (entry.action === 'add_stroke') {
    const idx = strokes.findIndex(s => s.id === entry.strokeId);
    if (idx === -1) return;
    const stroke = strokes[idx];

    if (stroke.selected) deselectAll();

    scene.remove(stroke.threeObject);
    stroke.lineRef.geometry.dispose();
    stroke.lineRef.material.dispose();
    stroke.handleGroupRef.children.forEach(mesh => {
      mesh.geometry.dispose();
      mesh.material.dispose();
    });

    removeLinksTo(stroke);

    strokes.splice(idx, 1);
    saveCb?.();

  } else if (entry.action === 'reshape_stroke') {
    const stroke = strokes.find(s => s.id === entry.strokeId);
    if (!stroke) return;

    moveHandle(stroke, entry.pointIndex, entry.oldPoint);
    saveCb?.();

  } else if (entry.action === 'edit_line_endpoints') {
    const stroke = strokes.find(s => s.id === entry.strokeId);
    if (!stroke) return;
    entry.oldPoints.forEach((pt, i) => {
      stroke.points[i] = { ...pt };
      stroke.handleGroupRef.children[i]?.position.set(pt.x, pt.y, pt.z);
    });
    regenerateStrokeGeometry(stroke);
    pullLinkedStrokes([stroke.id]);
    if (selectedStroke?.id === stroke.id) {
      const plane = getPlaneById(stroke.planeId) || getActivePlaneFn();
      if (plane) {
        fillCoordStart(stroke.points[0], plane);
        fillCoordEnd(stroke.points[1], plane);
        fillCoordAngle(stroke, plane);
      }
    }
    // Refresh dim bar if this stroke is currently dim-selected
    if (dimSelectedStroke?.id === stroke.id && activeTool === 'annotate') {
      const plane = getPlaneById(stroke.planeId) || getActivePlaneFn();
      if (plane) showDimBar(stroke, plane);
    }
    saveCb?.();

  } else if (entry.action === 'add_solid') {
    deleteSolid(entry.solidId);

  } else if (entry.action === 'edit_solid') {
    const solid = solids.find(s => s.id === entry.solidId);
    if (!solid) return;
    updateSolid(solid, entry.old);
    if (selectedSolidId === solid.id) fillExtrudeInputs(solid);
    saveCb?.();

  } else if (entry.action === 'move_group') {
    entry.entries.forEach(({ strokeId, oldPoints }) => {
      const stroke = strokes.find(s => s.id === strokeId);
      if (!stroke) return;
      oldPoints.forEach((pt, i) => {
        stroke.points[i] = { ...pt };
        stroke.handleGroupRef.children[i]?.position.set(pt.x, pt.y, pt.z);
      });
      regenerateStrokeGeometry(stroke);
    });
    pullLinkedStrokes(entry.entries.map(e => e.strokeId));
    saveCb?.();
  }
}

export function setSnapEnabled(enabled) {
  snapEnabled = enabled;
  if (!enabled) hideSnapIndicator();
}

export function isSnapEnabled() {
  return snapEnabled;
}

export function setLineWidth(w) {
  lineWidth = Math.max(1, Math.min(20, w));
  // Update all existing stroke materials
  strokes.forEach(s => {
    if (s.lineRef?.material) {
      s.lineRef.material.linewidth = lineWidth;
      s.lineRef.material.needsUpdate = true;
    }
  });
}

export function getLineWidth() {
  return lineWidth;
}

// Delete every stroke and solid on a plane. Does not save.
export function deletePlaneContents(planeId) {
  solids.filter(s => s.planeId === planeId).forEach(removeSolid);

  const toDelete = strokes.filter(s => s.planeId === planeId);
  toDelete.forEach(stroke => {
    if (stroke.selected) deselectAll();
    scene.remove(stroke.threeObject);
    stroke.lineRef.geometry.dispose();
    stroke.lineRef.material.dispose();
    stroke.handleGroupRef.children.forEach(m => { m.geometry.dispose(); m.material.dispose(); });
    removeLinksTo(stroke);
  });
  // Remove from strokes array
  const deleteIds = new Set(toDelete.map(s => s.id));
  strokes.splice(0, strokes.length, ...strokes.filter(s => !deleteIds.has(s.id)));
  // Remove history entries that reference deleted strokes
  history.splice(0, history.length, ...history.filter(e => !deleteIds.has(e.strokeId)));
}

export function setActiveTool(toolName) {
  const prevTool = activeTool;

  if (drawState === STATE_FREEHAND_DRAWING) cancelFreehand();
  if (prevTool === 'select'   && toolName !== 'select')   { deselectAll(); hideLassoRectEl(); lassoState = null; }
  if (prevTool === 'annotate' && toolName !== 'annotate') clearDimSelection();

  activeTool = toolName;

  // Cancel in-progress drawing unless re-selecting the same shape tool
  const isShapeTool = t => t === 'line' || t === 'rect' || t === 'circle';
  if (!isShapeTool(toolName) || prevTool !== toolName) cancelCurrentStroke();

  if (toolName === 'select') {
    drawState = SELECT_IDLE;
  } else {
    drawState = STATE_IDLE;
  }

  // Always hide snap indicator when switching tools
  hideSnapIndicator();

  // Orbit controls only active when the Orbit tool is selected
  const controls = getControls();
  if (controls) controls.enabled = (toolName === 'orbit');

  // CSS cursor hint
  if (renderer) {
    renderer.domElement.classList.remove('tool-line', 'tool-freehand', 'tool-select', 'tool-erase', 'tool-orbit', 'tool-rect', 'tool-circle');
    renderer.domElement.classList.add(`tool-${toolName}`);
  }
}

// Show or hide everything drawn on a plane: strokes and solids
export function setPlaneContentsVisible(planeId, visible) {
  if (!visible) deselectAll(); // don't leave something hidden selected
  strokes.filter(s => s.planeId === planeId).forEach(s => { s.threeObject.visible = visible; });
  solids.filter(s => s.planeId === planeId).forEach(s => { s.meshRef.visible = visible; });
}

export function getStrokes() {
  return strokes;
}

// Reconstruct Three.js objects from saved plain data (called on load, no history/saveCb).
export function restoreStroke(strokeData) {
  const effectiveColor = strokeData.strokeColor || strokeData.color;
  const plane          = getPlaneById(strokeData.planeId);
  const noSmooth       = strokeData.type === 'rect' || strokeData.type === 'circle';
  const geomPts        = getStrokeGeomPoints(strokeData.type, strokeData.points, plane);
  const lineObj     = buildLineObject(geomPts, effectiveColor, noSmooth);
  const handleGroup = buildHandleGroup(strokeData.points, effectiveColor);
  handleGroup.visible = false;

  const strokeGroup = new THREE.Group();
  strokeGroup.add(lineObj);
  strokeGroup.add(handleGroup);
  scene.add(strokeGroup);

  const stroke = {
    id:               strokeData.id,
    planeId:          strokeData.planeId,
    type:             strokeData.type,
    color:            strokeData.color,
    strokeColor:      strokeData.strokeColor ?? null,
    selected:         false,
    points:           strokeData.points.map(p => ({ ...p })),
    snapConnections:  [...(strokeData.snapConnections || [])],
    endpointLinks:    [...(strokeData.endpointLinks   || [])],
    threeObject:      strokeGroup,
    lineRef:          lineObj,
    handleGroupRef:   handleGroup,
  };

  handleGroup.children.forEach(mesh => { mesh.userData.strokeId = stroke.id; });

  strokes.push(stroke);
}

export function getSolids() {
  return solids;
}

export function clearAllSolids() {
  solids.forEach(s => {
    scene.remove(s.meshRef);
    s.meshRef.geometry.dispose();
    s.meshRef.material.dispose();
  });
  solids.length = 0;
  selectedSolidId = null;
}

// Call after the strokes are restored
export function restoreSolid(solidData) {
  const plane = getPlaneById(solidData.planeId);
  if (!plane) return;
  const solid = addSolid(solidData, plane);

  // Solids didn't always follow their sketch. If an older sketch has the two apart, leave them
  // where they are and unlink them, or the solid would jump the next time the sketch changed.
  const source = strokes.find(s => s.id === solid.sourceStrokeId);
  if (source && !sameOutline(solid, getOutline(source, plane))) solid.sourceStrokeId = null;
}

export function copySelectedStroke() {
  if (!selectedStroke) return false;
  clipboard = {
    type:          selectedStroke.type,
    points:        selectedStroke.points.map(p => ({ x: p.x, y: p.y, z: p.z })),
    sourcePlaneId: selectedStroke.planeId,
    strokeColor:   selectedStroke.strokeColor ?? null,
  };
  return true;
}

export function pasteStroke() {
  if (!clipboard) return false;
  const targetPlane = getActivePlaneFn();
  if (!targetPlane) return false;

  const OFFSET = 0.25;
  const sourcePlane = getPlaneById(clipboard.sourcePlaneId);

  const newPoints = clipboard.points.map(wp => {
    const v = new THREE.Vector3(wp.x, wp.y, wp.z);
    if (sourcePlane) sourcePlane.threeObject.worldToLocal(v);
    v.x += OFFSET;
    v.y += OFFSET;
    v.z = 0;
    targetPlane.threeObject.localToWorld(v);
    return { x: v.x, y: v.y, z: v.z };
  });

  const strokeId = 'stroke_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const pasteColor = clipboard.strokeColor || targetPlane.color;
  const stroke = {
    id:              strokeId,
    planeId:         targetPlane.id,
    type:            clipboard.type,
    color:           targetPlane.color,
    strokeColor:     clipboard.strokeColor ?? null,
    selected:        false,
    points:          newPoints,
    snapConnections: [],
    endpointLinks:   [],
  };

  const noSmoothPaste = stroke.type === 'rect' || stroke.type === 'circle';
  const geomPtsPaste  = getStrokeGeomPoints(stroke.type, newPoints, targetPlane);
  stroke.threeObject    = new THREE.Group();
  stroke.lineRef        = buildLineObject(geomPtsPaste, pasteColor, noSmoothPaste);
  stroke.handleGroupRef = buildHandleGroup(stroke.points, pasteColor);
  stroke.handleGroupRef.visible = false;
  stroke.handleGroupRef.children.forEach(m => { m.userData.strokeId = strokeId; });
  stroke.threeObject.add(stroke.lineRef);
  stroke.threeObject.add(stroke.handleGroupRef);
  scene.add(stroke.threeObject);
  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId });

  if (activeTool === 'select') {
    deselectAll();
    selectStroke(stroke);
  }

  saveCb();
  return true;
}

export function selectAllStrokes() {
  deselectAll();
  strokes.filter(s => s.threeObject.visible).forEach(s => {
    s.selected = true;
    s.lineRef.material.color.set(0xff8c00);
    selectedStrokeIds.add(s.id);
  });
}

export { deleteSelectedStrokes };
export function setStrokeSelectCallback(fn) {
  strokeSelectCb = fn;
}

export function setSelectedStrokeColor(hex) {
  const target = selectedStroke ?? strokes.find(s => s.id === colorTargetId);
  if (!target) return;
  target.strokeColor = hex;
  target.lineRef.material.color.set(hex);
  const handleColor = new THREE.Color(hex).lerp(new THREE.Color(0xffffff), 0.5);
  target.handleGroupRef.children.forEach(m => m.material.color.copy(handleColor));
  saveCb();
}

export function clearSelectedStrokeColor() {
  const target = selectedStroke ?? strokes.find(s => s.id === colorTargetId);
  if (!target) return;
  target.strokeColor = null;
  colorTargetId = null;
  const plane = getPlaneById(target.planeId);
  const col = plane?.color || target.color;
  target.lineRef.material.color.set(col);
  const handleColor = new THREE.Color(col).lerp(new THREE.Color(0xffffff), 0.5);
  target.handleGroupRef.children.forEach(m => m.material.color.copy(handleColor));
  strokeSelectCb?.(col, false);
  saveCb();
}

export function mirrorSelectedStroke(axis) {
  // axis: 'H' = flip local X (left-right), 'V' = flip local Y (up-down)
  if (!selectedStroke) return false;
  const plane = getPlaneById(selectedStroke.planeId);
  if (!plane) return false;

  const newPoints = selectedStroke.points.map(wp => {
    const v = new THREE.Vector3(wp.x, wp.y, wp.z);
    plane.threeObject.worldToLocal(v);
    if (axis === 'H') v.x = -v.x;
    else              v.y = -v.y;
    v.z = 0;
    plane.threeObject.localToWorld(v);
    return { x: v.x, y: v.y, z: v.z };
  });

  const strokeId = 'stroke_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const mirrorColor = selectedStroke.strokeColor || plane.color;
  const stroke = {
    id:              strokeId,
    planeId:         plane.id,
    type:            selectedStroke.type,
    color:           plane.color,
    strokeColor:     selectedStroke.strokeColor ?? null,
    selected:        false,
    points:          newPoints,
    snapConnections: [],
    endpointLinks:   [],
  };

  const noSmoothMirror = stroke.type === 'rect' || stroke.type === 'circle';
  const geomPtsMirror  = getStrokeGeomPoints(stroke.type, newPoints, plane);
  stroke.threeObject    = new THREE.Group();
  stroke.lineRef        = buildLineObject(geomPtsMirror, mirrorColor, noSmoothMirror);
  stroke.handleGroupRef = buildHandleGroup(stroke.points, mirrorColor);
  stroke.handleGroupRef.visible = false;
  stroke.handleGroupRef.children.forEach(m => { m.userData.strokeId = strokeId; });
  stroke.threeObject.add(stroke.lineRef);
  stroke.threeObject.add(stroke.handleGroupRef);
  scene.add(stroke.threeObject);
  strokes.push(stroke);
  pushHistory({ action: 'add_stroke', strokeId });

  if (activeTool === 'select') {
    deselectAll();
    selectStroke(stroke);
  }

  saveCb();
  return true;
}
