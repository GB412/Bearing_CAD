import * as THREE from 'three';
import metalShader from './bearing_surface.glsl?raw';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const $ = id => document.getElementById(id);
const axis = new THREE.Vector3(0, 0, 1);
const cut = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
const isRing = id => ['outer_ring', 'inner_ring', 'loose_rib'].includes(id);
const palette = {
  inner_ring:  ['inner', '#91a1b0'],
  outer_ring:  ['outer', '#adb8c2'],
  rolling_element: ['rolling', '#ced4d9'],
  cage:        ['cage', '#c69254'],
  cage_upper:  ['cage-upper', '#c9955a'],
  cage_lower:  ['cage-lower', '#ae7e45'],
  loose_rib:   ['rib', '#8496a2'],
  rivet:       ['rivet', '#d5dbdd'],
};

// A single material per STL prototype, including repeated balls and rivets.
function surfaceMaterial(id, geometry) {
  const ball = id === 'ball';
  const turned = isRing(id) || id === 'roller' || id === 'cage';
  if (!ball) toCreasedNormals(geometry, Math.PI / 9);
  geometry.computeBoundingBox();
  const {min, max} = geometry.boundingBox;
  const {position} = geometry.attributes;
  // Measure the two end annuli, including asymmetric shoulders and loose ribs.
  const rims = [max.x, 0, max.x, 0];
  if (turned) {
    for (let i = 0; i < position.count; i++) {
      const z = position.getZ(i);
      if (z !== min.z && z !== max.z) continue;
      const r = Math.hypot(position.getX(i), position.getY(i));
      const k = z === min.z ? 0 : 2;
      rims[k] = Math.min(rims[k], r);
      rims[k+1] = Math.max(rims[k+1], r);
    }
  }
  const faceWidth = Math.min(rims[1] - rims[0], rims[3] - rims[2]);
  const edge = Math.min(max.x * .023, (max.z - min.z) * .08, faceWidth * .16);
  return new THREE.ShaderMaterial({
    uniforms: {
      tint: {value: new THREE.Color()}, opacity: {value: 1}, metal: {value: true},
      ball: {value: ball}, turned: {value: turned}, assembled: {value: 1},
      recess: {value: id === 'outer_ring' ? -1 : id === 'inner_ring' ? 1 : 0},
      ends: {value: [min.z, max.z]}, rims: {value: rims},
      edge: {value: Math.max(.0001, edge)},
    },
    clipping: true,
    vertexShader: `
      #include <clipping_planes_pars_vertex>
      varying vec3 local, surface, eye;
      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position,1.);
        local = position;
        surface = normal;
        eye = -mvPosition.xyz;
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }`,
    fragmentShader: metalShader,
  });
}

// Each ring is drawn into the stencil independently. The cut face follows
// its actual STL contours, including grooves and clearance to the next part.
function sectionFace(mesh, size, order, pattern) {
  const section = new THREE.Group();
  section.renderOrder = order;
  for (const side of [THREE.BackSide, THREE.FrontSide]) {
    const op = side === THREE.BackSide ? THREE.IncrementWrapStencilOp : THREE.DecrementWrapStencilOp;
    const mask = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({
      side, colorWrite: false, depthWrite: false, depthTest: false,
      clippingPlanes: [cut], stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc,
      stencilZPass: op,
    }));
    mask.renderOrder = 1;
    section.add(mask);
  }
  const cap = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({
    side: THREE.DoubleSide, color: '#ebc888', map: pattern, toneMapped: false,
    stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
    stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
  }));
  cap.rotation.y = Math.PI / 2;
  cap.renderOrder = 2;
  section.add(cap);
  return section;
}

function hatchPattern() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 32, 32);
  ctx.strokeStyle = '#95683c';
  ctx.lineWidth = 3;
  for (const x of [-32, 0, 32]) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x + 32, 32);
  }
  ctx.stroke();
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(48, 48);
  return texture;
}

export function createRollingViewer(context) {
  const loader = new STLLoader();
  const stage = $('viewport');
  const legend = stage.querySelector('.material-legend');
  const directions = stage.querySelector('.view-directions');
  const scene = new THREE.Scene();
  const perspective = new THREE.PerspectiveCamera(25, 1, .1, 5000);
  const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1);
  let camera = perspective;
  const renderer = new THREE.WebGLRenderer({canvas: context.canvas, context});
  renderer.setPixelRatio(THREE.MathUtils.clamp(devicePixelRatio, 1.5, 2));
  renderer.localClippingEnabled = true;
  const controls = new OrbitControls(camera, renderer.domElement);
  const finishes = document.querySelectorAll('[data-finish]');
  const tools = document.querySelectorAll('#modelViewer .toolbar, #modelViewer .viewer-actions');
  let surfaces = new Map();
  const hatch = hatchPattern();
  const items = [];
  let finish = 'metal', view = 'iso', diameter = 1, width = 1, windowTravel = 0, frame = null;
  const axes = Array.from($('modelAxes').children);

  // No continuous WebGL loop while editing dimensions, inspecting DXF or
  // running analysis. Coalesce changes during slider drags and orbiting.
  function invalidate() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (!stage.clientWidth) return;
      if (!items.length) { renderer.clear(); return; }
      renderer.render(scene, camera);
      const inv = camera.quaternion.clone().invert();
      axes.forEach((g, i) => {
        const v = new THREE.Vector3().setComponent(i, 1).applyQuaternion(inv);
        g.setAttribute('opacity', Math.abs(v.z) > .98 ? '0' : '1');
        g.firstElementChild.setAttribute('x2', v.x * 24);
        g.firstElementChild.setAttribute('y2', -v.y * 24);
        g.lastElementChild.setAttribute('x', v.x * 33);
        g.lastElementChild.setAttribute('y', -v.y * 33);
      });
    });
  }
  controls.addEventListener('change', invalidate);
  controls.addEventListener('start', () => {
    view = 'free';
    highlightView();
  });

  function highlightView() {
    for (const b of directions.children) b.setAttribute('aria-pressed', String(view === b.dataset.view));
  }
  function fit() {
    if (!items.length) return;
    if (view !== 'free') {
      camera = view === 'iso' ? perspective : orthographic;
      controls.object = camera;
    }
    const exploded = Number($('explode').value) / 100;
    // A longer lens keeps the near and far rings comparable when exploded.
    perspective.fov = 26 - 16 * exploded;
    const dir = view === 'free' ? camera.position.clone().sub(controls.target)
      : view === 'front' ? axis.clone()
      : view === 'side' ? new THREE.Vector3(1, 0, 0)
      : $('cutaway').checked ? new THREE.Vector3(1, .35, .80)
      : new THREE.Vector3(.67 + 2.62 * exploded, .44 + .48 * exploded, 1);
    dir.normalize();
    let lo = Infinity, hi = -Infinity, radius = 0;
    for (const {mesh} of items) {
      const {min, max} = mesh.geometry.boundingBox;
      const p = mesh.position;
      lo = Math.min(lo, min.z + p.z);
      hi = Math.max(hi, max.z + p.z);
      radius = Math.max(radius, Math.hypot(p.x, p.y) +
        Math.max(max.x, max.y, -min.x, -min.y));
    }
    // Project the bounding cylinder onto both screen axes. A narrow
    // viewport must fit the whole assembly, including an exploded collar.
    const depth = (hi - lo) / 2;
    const tangent = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
    const right = new THREE.Vector3().crossVectors(camera.up, dir).normalize();
    const up = new THREE.Vector3().crossVectors(dir, right);
    let distance = 0;
    for (const unit of [right, up]) {
      const aspect = unit === right ? perspective.aspect : 1;
      const margin = unit === right ? .88 : (stage.clientHeight < 450 && perspective.aspect < 1.5 ? .72 : .83);
      for (const sign of [-1, 1]) {
        const n = camera.isOrthographicCamera ? new THREE.Vector3() : dir.clone();
        n.addScaledVector(unit, sign / (tangent * margin * aspect));
        distance = Math.max(distance, radius * Math.hypot(n.x, n.y) + depth * Math.abs(n.z));
      }
    }
    if (camera.isOrthographicCamera) {
      camera.zoom = 1;
      camera.top = distance * tangent;
      camera.bottom = -camera.top;
      camera.right = camera.top * perspective.aspect;
      camera.left = -camera.right;
      distance = 2 * Math.max(diameter, hi - lo);
    }
    controls.target.set(0, 0, (hi + lo) / 2);
    // Recenter just the visible half horizontally in section view.
    if ($('cutaway').checked) controls.target.addScaledVector(right, -.46 * radius * right.x);
    camera.position.copy(controls.target).addScaledVector(dir, distance || 1);
    camera.near = Math.max(.001, diameter / 1000);
    camera.far = Math.max(distance, diameter) * 20;
    controls.minDistance = diameter * .05;
    controls.maxDistance = camera.far * .75;
    camera.updateProjectionMatrix();
    controls.update();
    highlightView();
    invalidate();
  }
  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    perspective.aspect = w/h;
    perspective.updateProjectionMatrix();
    fit();
  }
  new ResizeObserver(resize).observe(stage);
  resize();

  function applyFinish() {
    const style = getComputedStyle(document.documentElement);
    const metal = finish === 'metal';
    stage.classList.toggle('studio', metal && items.length > 0);
    for (const b of finishes)
      b.setAttribute('aria-pressed', String(b.dataset.finish === finish));
    for (const el of legend.children) el.hidden = true;
    for (const [id, part] of surfaces) {
      const [swatch, tint] = palette[id] ?? palette[part.role] ?? ['default', '#aabbcc'];
      part.color = metal ? tint : style.getPropertyValue('--part-' + swatch).trim();
      part.material.uniforms.tint.value.set(part.color);
      part.material.uniforms.metal.value = metal;
      const symbol = legend.querySelector('.swatch.' + swatch.split('-')[0]);
      if (symbol) {
        symbol.parentElement.hidden = false;
        symbol.style.backgroundColor = part.color;
      }
    }
    for (const item of items) {
      if (item.swatch) item.swatch.style.backgroundColor = item.surface.color;
    }
    invalidate();
  }
  function updateVisibility(item, clipped = $('cutaway').checked) {
    const {mesh, section} = item;
    // Keep complete balls and rivets on the retained half.
    mesh.visible = item.shown && (!clipped || !!section || mesh.position.x < diameter * 1e-8);
    if (section) section.visible = item.shown && clipped;
    invalidate();
  }
  function updatePose() {
    const t = Number($('explode').value) / 100;
    $('explodeValue').value = $('explode').value + '%';
    // Separate rings first. Window cages release radially, split cages axially.
    const axial = Math.max(width * 3, diameter * 1.02);
    const ring = Math.min(t / .4, 1) * axial;
    const smooth = THREE.MathUtils.smoothstep;
    const cage = windowTravel ? smooth(t, .7, 1) * axial * .40 : smooth(t, .19, .57) * axial * .46;
    const radial = windowTravel ? smooth(t, .4, .7) * windowTravel : smooth(t, .57, 1) * diameter * .095;
    const axialOffsets = {
      outer_ring: ring, inner_ring: -ring, loose_rib: ring * 1.44,
      cage, cage_upper: cage, cage_lower: -cage, rivet: cage * .5,
    };
    const elements = windowTravel ? -cage * .5 : surfaces.has('cage_upper') ? -cage * .17 : 0;
    const clipped = $('cutaway').checked;
    const fade = $('transparent').checked;
    for (const [id, {material}] of surfaces) {
      const transparent = fade && isRing(id);
      material.uniforms.opacity.value = transparent ? (id === 'inner_ring' ? .47 : .23) : 1;
      material.uniforms.assembled.value = 1 - smooth(t, 0, .4);
      material.transparent = transparent;
      material.depthWrite = !transparent;
    }
    for (const item of items) {
      const {mesh, section, id, role} = item;
      mesh.position.copy(item.base);
      if (role === 'rolling_element') {
        mesh.position.addScaledVector(item.radial, radial);
        mesh.position.z += elements;
      } else {
        if (id === 'rivet') mesh.position.addScaledVector(item.radial, -radial);
        mesh.position.z += axialOffsets[id] ?? 0;
      }
      if (section) {
        section.position.copy(mesh.position);
        mesh.material.clippingPlanes = clipped ? [cut] : null;
      }
      updateVisibility(item, clipped);
    }
  }
  function clear() {
    if (expand.getAttribute('aria-expanded') === 'true') setExpanded(false);
    for (const group of tools) group.inert = true;
    $('transparent').checked = $('cutaway').checked = false;
    $('explode').value = '0';
    $('explodeValue').value = '0%';
    view = 'iso';
    const resources = new Set();
    scene.traverse(node => {
      if (node.isMesh) resources.add(node.geometry).add(node.material);
    });
    scene.clear();
    for (const resource of resources) resource.dispose();
    surfaces.clear();
    stage.classList.remove('studio');
    items.length = 0;
    legend.hidden = directions.hidden = true;
    $('modelAxes').setAttribute('hidden', '');
    invalidate();
  }
  async function load(instances, parts, parameters, signal) {
    // Finish the request locally before publishing any objects to the scene.
    for (const [id, part] of parts) {
      const response = await fetch(part.url, {signal, cache: 'no-store'});
      if (!response.ok) throw Error('STL 下载失败：' + id + ' (HTTP ' + response.status + ')');
      const bytes = await response.arrayBuffer();
      signal.throwIfAborted();
      if (bytes.byteLength > 35_000_000) throw Error('STL 文件过大：' + id);
      part.geometry = loader.parse(bytes);
      part.material = surfaceMaterial(id, part.geometry);
    }
    surfaces = parts;
    diameter = parameters.outside_d_mm;
    width = parameters.width_mm;
    const windowCage = parts.get('cage')?.geometry;
    const element = parameters.roller_d_mm ?? parameters.ball_d_mm;
    windowTravel = windowCage && (parameters.roller_d_mm || parameters.contact_angle_deg)
      ? Math.max(diameter * .095, windowCage.boundingBox.max.x + (element - parameters.pitch_d_mm) / 2 + diameter * .02)
      : 0;
    for (const inst of instances) {
      const {part_id: id, role} = inst;
      const surface = surfaces.get(id);
      const mesh = new THREE.Mesh(surface.geometry, surface.material);
      mesh.name = inst.id;
      mesh.rotation.z = THREE.MathUtils.degToRad(inst.rotation_about_z_deg);
      const base = new THREE.Vector3(...inst.translation_mm);
      const radial = new THREE.Vector3(base.x, base.y, 0).normalize();
      const section = isRing(id) || id.startsWith('cage')
        ? sectionFace(mesh, Math.max(diameter, width) * 1.1, items.length + 1, hatch) : null;
      scene.add(mesh);
      if (section) scene.add(section);
      items.push({mesh, section, id, role, surface, base, radial, shown: true});
    }
    legend.hidden = directions.hidden = false;
    $('modelAxes').removeAttribute('hidden');
    for (const group of tools) group.inert = false;
    applyFinish();
    updatePose();
    fit();
    if (!$('modelWorkspace').hidden && matchMedia('(max-width: 1100px)').matches)
      $('modelViewer').scrollIntoView({block: 'start'});
  }
  for (const button of directions.children) {
    button.addEventListener('click', () => { view = button.dataset.view; fit(); });
  }
  for (const button of finishes) {
    button.addEventListener('click', () => { finish = button.dataset.finish; applyFinish(); });
  }
  $('viewReset').addEventListener('click', () => { view = 'iso'; fit(); });
  $('transparent').addEventListener('input', updatePose);
  for (const id of ['cutaway', 'explode']) {
    $(id).addEventListener('input', () => { updatePose(); fit(); });
  }
  const expand = $('modelExpand');
  function setExpanded(enabled) {
    $('modelViewer').classList.toggle('is-expanded', enabled);
    document.body.classList.toggle('model-expanded', enabled);
    for (const panel of document.querySelectorAll('.side, .workspace-tabs, #modelWorkspace .lower, footer'))
      panel.inert = enabled;
    expand.setAttribute('aria-expanded', String(enabled));
    expand.querySelector('span').textContent = enabled ? '退出展开' : '展开';
    if (!$('modelWorkspace').hidden) expand.focus({preventScroll: true});
  }
  new MutationObserver(() => {
    if ($('modelWorkspace').hidden && expand.getAttribute('aria-expanded') === 'true') setExpanded(false);
  }).observe($('modelWorkspace'), {attributes: true, attributeFilter: ['hidden']});
  expand.addEventListener('click', () => setExpanded(expand.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && expand.getAttribute('aria-expanded') === 'true') setExpanded(false);
  });
  return {clear, load, items, updateVisibility, snapshot: () => ({
    finish, view, projection: camera.type, cutaway: $('cutaway').checked,
    instances: items.map(({mesh, role, surface}) => ({
      id: mesh.name, role, color: surface.color, visible: mesh.visible, position: mesh.position.toArray(),
      triangles: mesh.geometry.attributes.position.count / 3, opacity: mesh.material.uniforms.opacity.value,
      rotationZDeg: THREE.MathUtils.radToDeg(mesh.rotation.z),
    })),
  })};
}
