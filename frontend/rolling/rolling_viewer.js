import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const $ = id => document.getElementById(id);
const axis = new THREE.Vector3(0, 0, 1);
const cut = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
const isRing = id => ['outer_ring', 'inner_ring', 'loose_rib'].includes(id);
const palette = {
  inner_ring:  ['inner', '#8e9ca9'],
  outer_ring:  ['outer', '#b3bdc5'],
  rolling_element: ['rolling', '#ced4d9'],
  cage:        ['cage', '#c69856'],
  cage_upper:  ['cage-upper', '#d6aa6b'],
  cage_lower:  ['cage-lower', '#ae7e45'],
  loose_rib:   ['rib', '#8496a2'],
  rivet:       ['rivet', '#d5dbdd'],
};

// A local HDR studio with broad strip lights and dark flags. The contrasting
// bands give both cylindrical and spherical faces a readable reflection.
function studioLighting(renderer) {
  const w = 512, h = w / 2;
  const pixels = new Uint16Array(w * h * 4);
  const half = THREE.DataUtils.toHalfFloat;
  for (let j = 0; j < h; j++) {
    const latitude = Math.PI * ((j + .5) / h - .5);
    const y = Math.sin(latitude), r = Math.cos(latitude);
    for (let i = 0; i < w; i++) {
      const a = 2 * Math.PI * ((i + .5) / w - .5);
      const x = r * Math.cos(a), z = r * Math.sin(a);
      const slope = y + x * .23;
      let light = .025 + .07 * (y + 1);
      if (slope > .34 && slope < .76) light += 2.25;
      if (slope > -.67 && slope < -.51) light += .95;
      if (z > .34 && x < -.22 && x > -.78 && y > -.42) light += .87;
      if (x > .8 && y < .15) light += 2.4;
      if (z < -.6 && y > -.12 && y < -.02) light += 2.5;
      if (y < -.86) light += .37;
      const k = 4 * (j * w + i);
      pixels[k] = half(light * .89);
      pixels[k+1] = half(light * .96);
      pixels[k+2] = half(light + .016);
      pixels[k+3] = half(1);
    }
  }
  const texture = new THREE.DataTexture(pixels, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.needsUpdate = true;
  const generator = new THREE.PMREMGenerator(renderer);
  const target = generator.fromEquirectangular(texture);
  generator.dispose();
  texture.dispose();
  return target.texture;
}

// Smooth the STL once per prototype. The satin finish follows the turned
// faces, with an axial tangent along the bore and cylindrical wall.
function prepareGeometry(id, geometry) {
  toCreasedNormals(geometry, Math.PI / 9);
  geometry.computeBoundingBox();
  const {position, normal} = geometry.attributes;
  if (!isRing(id)) return;
  const tangent = new THREE.BufferAttribute(new Float32Array(4 * position.count), 4);
  const shading = new THREE.BufferAttribute(new Float32Array(3 * position.count), 3);
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i);
    const r = Math.hypot(x, y);
    shading.setXYZ(i, 1, 1, 1);
    if (!r) {
      tangent.setXYZW(i, 1, 0, 0, 1);
      continue;
    }
    // Remove the small tangential normal error from irregular triangulation.
    const radial = (normal.getX(i) * x + normal.getY(i) * y) / r;
    normal.setXYZ(i, x * radial / r, y * radial / r, normal.getZ(i));
    const nz = normal.getZ(i);
    if (Math.abs(nz) > .999) tangent.setXYZW(i, -y / r, x / r, 0, 1);
    else tangent.setXYZW(i, -nz * x / r, -nz * y / r, radial, 1);
    // Mild cavity shading on recessed raceways, independent of model size.
    const facingRace = id === 'outer_ring' ? -radial : radial;
    const shade = 1 - .7 * Math.max(0, facingRace) ** 2;
    shading.setXYZ(i, shade, shade, shade);
  }
  geometry.normalizeNormals();
  geometry.setAttribute('tangent', tangent);
  geometry.setAttribute('color', shading);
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

// These are presentation offsets, not additional transforms in the STEP.
// Separate the races before spreading the rolling elements radially.
function explodedOffset(id, role, t, diameter, width, windowTravel) {
  const axial = Math.max(width * 2.25, diameter * .55);
  const ring = Math.min(t / .4, 1) * axial;
  // A window cage releases radially. The two halves of a pressed cage
  // separate axially before the balls and rivets move out.
  const cage = (windowTravel ? THREE.MathUtils.smoothstep(t, .7, 1)
    : THREE.MathUtils.smoothstep(t, .19, .57)) * axial * .51;
  const radial = windowTravel ? THREE.MathUtils.smoothstep(t, .4, .7) * windowTravel
    : THREE.MathUtils.smoothstep(t, .57, 1) * diameter * .095;
  if (id === 'loose_rib') return [0, ring * 1.58];
  if (id === 'outer_ring') return [0, ring];
  if (id === 'inner_ring') return [0, -ring];
  if (role === 'rolling_element' || id === 'rivet') return [radial, 0];
  return [0, id === 'cage_lower' ? -cage : cage];
}

export function createRollingViewer() {
  const stage = $('viewport');
  const legend = stage.querySelector('.material-legend');
  const directions = stage.querySelector('.view-directions');
  const scene = new THREE.Scene();
  const perspective = new THREE.PerspectiveCamera(25, 1, .1, 5000);
  const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1);
  let camera = perspective;
  const renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, stencil: true});
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = .99;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.localClippingEnabled = true;
  stage.prepend(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  const key = new THREE.DirectionalLight('#fff9ef', 1.75);
  key.position.set(-4, 6, 5);
  const rim = new THREE.DirectionalLight('#d8eeff', 2.2);
  rim.position.set(3, 3, -4);
  scene.add(key, rim, new THREE.HemisphereLight('#ffffff', '#a4b9d3', .86));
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
    const dir = view === 'free' ? camera.position.clone().sub(controls.target)
      : view === 'front' ? axis.clone()
      : view === 'side' ? new THREE.Vector3(1, 0, 0)
      : $('cutaway').checked ? new THREE.Vector3(1, .2, .53)
      : new THREE.Vector3(.62 + 1.4 * exploded, .38, 1);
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
      const margin = unit === right ? .88 : (stage.clientHeight < 450 ? .69 : .8);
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
    for (const b of document.querySelectorAll('[data-finish]'))
      b.setAttribute('aria-pressed', String(b.dataset.finish === finish));
    for (const item of items) {
      const {id, role, mesh} = item;
      const [swatch, tint] = palette[id] ?? palette[role] ?? ['default', '#aabbcc'];
      const material = mesh.material;
      item.color = metal ? tint : style.getPropertyValue('--part-' + swatch).trim();
      material.color.set(item.color);
      material.metalness = metal ? (role === 'rolling_element' ? .98 : .91) : .27;
      material.roughness = metal ? (role === 'rolling_element' ? .18 : isRing(id) ? .24 : .34) : .48;
      if (isRing(id)) material.anisotropy = metal ? .58 : 0;
      material.needsUpdate = true;
      const symbol = legend.querySelector('.swatch.' + swatch.split('-')[0]);
      if (symbol) {
        symbol.parentElement.hidden = false;
        symbol.style.backgroundColor = item.color;
      }
      if (item.swatch) item.swatch.style.backgroundColor = item.color;
    }
    invalidate();
  }
  function updateVisibility(item) {
    const {mesh, section} = item;
    const clipped = $('cutaway').checked;
    // Keep complete balls and rivets on the retained half.
    mesh.visible = item.shown && (!clipped || !!section || mesh.position.x < diameter * 1e-8);
    if (section) section.visible = item.shown && clipped;
    invalidate();
  }
  function updatePose() {
    const t = Number($('explode').value) / 100;
    $('explodeValue').value = $('explode').value + '%';
    for (const item of items) {
      const {mesh, section, id, role} = item;
      const [r, z] = explodedOffset(id, role, t, diameter, width, windowTravel);
      mesh.position.copy(item.base).addScaledVector(item.radial, r);
      mesh.position.z += z;
      if (section) {
        section.position.copy(mesh.position);
        mesh.material.clippingPlanes = $('cutaway').checked ? [cut] : [];
      }
      const transparent = $('transparent').checked && isRing(id);
      mesh.material.opacity = transparent ? (id === 'inner_ring' ? .47 : .23) : 1;
      if (mesh.material.transparent !== transparent) mesh.material.needsUpdate = true;
      mesh.material.transparent = transparent;
      mesh.material.depthWrite = !transparent;
      updateVisibility(item);
    }
  }
  function clear() {
    const geometries = new Set();
    for (const {mesh, section} of items) {
      scene.remove(mesh);
      mesh.material.dispose();
      geometries.add(mesh.geometry);
      if (section) {
        scene.remove(section);
        for (const child of section.children) {
          geometries.add(child.geometry);
          child.material.dispose();
        }
      }
    }
    for (const g of geometries) g.dispose();
    items.length = 0;
    for (const el of legend.children) el.hidden = true;
    legend.hidden = directions.hidden = true;
    $('modelAxes').setAttribute('hidden', '');
    invalidate();
  }
  function load(instances, prototypes, parameters) {
    if (!scene.environment) scene.environment = studioLighting(renderer);
    diameter = parameters.outside_d_mm;
    width = parameters.width_mm;
    for (const [id, geometry] of prototypes) prepareGeometry(id, geometry);
    const windowCage = prototypes.get('cage');
    const element = parameters.roller_d_mm ?? parameters.ball_d_mm;
    windowTravel = windowCage && (parameters.roller_d_mm || parameters.contact_angle_deg)
      ? Math.max(diameter * .095, windowCage.boundingBox.max.x + (element - parameters.pitch_d_mm) / 2 + diameter * .02)
      : 0;
    for (const inst of instances) {
      const {part_id: id, role} = inst;
      const material = isRing(id) ? new THREE.MeshPhysicalMaterial({vertexColors:true}) : new THREE.MeshStandardMaterial();
      const mesh = new THREE.Mesh(prototypes.get(id), material);
      mesh.name = inst.id;
      mesh.rotation.z = THREE.MathUtils.degToRad(inst.rotation_about_z_deg);
      const base = new THREE.Vector3(...inst.translation_mm);
      const radial = new THREE.Vector3(base.x, base.y, 0).normalize();
      const section = isRing(id) || id.startsWith('cage')
        ? sectionFace(mesh, Math.max(diameter, width) * 1.1, items.length + 1, hatch) : null;
      scene.add(mesh);
      if (section) scene.add(section);
      items.push({mesh, section, id, role, base, radial, shown: true});
    }
    legend.hidden = directions.hidden = false;
    $('modelAxes').removeAttribute('hidden');
    $('transparent').checked = $('cutaway').checked = false;
    $('explode').value = '0';
    view = 'iso';
    applyFinish();
    updatePose();
    fit();
    if (!$('modelWorkspace').hidden && matchMedia('(max-width: 1100px)').matches)
      $('modelViewer').scrollIntoView({block: 'start'});
  }
  for (const button of directions.children) {
    button.addEventListener('click', () => { view = button.dataset.view; fit(); });
  }
  for (const button of document.querySelectorAll('[data-finish]')) {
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
    instances: items.map(({mesh, role, color}) => ({
      id: mesh.name, role, color, visible: mesh.visible, position: mesh.position.toArray(),
      triangles: mesh.geometry.attributes.position.count / 3, opacity: mesh.material.opacity,
      rotationZDeg: THREE.MathUtils.radToDeg(mesh.rotation.z),
    })),
  })};
}
