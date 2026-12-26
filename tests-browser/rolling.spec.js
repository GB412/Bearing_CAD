import {test, expect} from '@playwright/test';
const stl = ['solid stub','facet normal 0 0 1',' outer loop','  vertex 0 0 0','  vertex 1 0 0','  vertex 0 1 0',' endloop','endfacet','endsolid stub'].join('\n');
test.beforeEach(async({page})=>{
 await page.route('**/api/v2/cad/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  const id='a'.repeat(32),base='/api/v2/cad/artifacts/'+id;
  if(path==='/api/v2/cad/status')return route.fulfill({json:{available:true,supported_bearings:['rolling.deep_groove_ball']}});
  if(path==='/api/v2/cad/jobs')return route.fulfill({status:201,json:{status:'succeeded',job_id:id,manifest_url:base}});
  if(path.endsWith('.stl'))return route.fulfill({status:200,contentType:'model/stl',body:stl});
  if(path===base){
   const names=['inner_ring','outer_ring','ball','cage'];
   const instances=[...names.slice(0,2).map(x=>({id:x,part_id:x,translation_mm:[0,0,0]})),
      ...Array.from({length:11},(_,i)=>({id:'ball_'+(i+1),part_id:'ball',translation_mm:[27*Math.cos(i*2*Math.PI/11),27*Math.sin(i*2*Math.PI/11),0],rotation_about_z_deg:i===0?90:0})),
      {id:'cage',part_id:'cage',translation_mm:[0,0,0]}];
   const file_urls=Object.fromEntries(names.map(n=>[n+'.stl',base+'/files/'+n+'.stl']));
   return route.fulfill({json:{manifest:{status:'GEOMETRY_VALIDATED',geometry_unit:'mm',request_hash:'b'.repeat(64),completeness:'SIMPLIFIED_CAGE',
    parts:names.map(n=>({id:n,role:n==='ball'?'rolling_element':n})),instances,files:Object.fromEntries(names.map(n=>[n+'.stl',{size_bytes:10,sha256:'stub'}]))},file_urls}});
  }
  return route.fulfill({status:404,json:{error:{message:'not found'}}});
 });
});

test('rolling workbench expands STL prototypes and handles changes',async({page})=>{
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 page.on('console',m=>{if(m.type()==='error' && /THREE|GLSL|shader/i.test(m.text()))errors.push(m.text());});
 await page.goto('/rolling.html');
 await expect(page.locator('#generate')).toBeEnabled();
 await page.locator('#generate').click();
 await expect.poll(()=>page.evaluate(()=>window.rollingViewerSnapshot?.().instances.length)).toBe(14);
 await expect(page.locator('#viewport')).toHaveClass(/studio/);
 const before=await page.evaluate(()=>window.rollingViewerSnapshot());
 expect(before.instances.filter(p=>p.role==='rolling_element')).toHaveLength(11);
 // CAD roles are visibly distinguished and the part tree swatches match
 // the exact colors used for the 3D part material (not just a static legend).
 const sample=id=>before.instances.find(p=>p.id===id)?.color;
 expect(new Set([sample('inner_ring'),sample('outer_ring'),sample('ball_1'),sample('cage')]).size).toBe(4);
 expect(sample('inner_ring')).toMatch(/^#[0-9a-fA-F]{6}$/);
 const treeSwatches=await page.locator('#parts .partrow .swatch').evaluateAll(nodes=>
  nodes.map(n=>getComputedStyle(n).backgroundColor));
 expect(new Set(treeSwatches).size).toBeGreaterThanOrEqual(4);
 await expect(page.locator('#parts .part-name').first()).toHaveText('内圈');
 expect(before.instances.find(p=>p.id==='ball_1').rotationZDeg).toBeCloseTo(90,6);
 expect(new Set(before.instances.filter(p=>p.role==='rolling_element').map(p=>p.position.slice(0,2).join(','))).size).toBe(11);
 await expect(page.locator('#parts input')).toHaveCount(14);
 await expect(page.locator('.material-legend .legend-item:visible')).toHaveCount(4);
 const snapshot=()=>page.evaluate(()=>window.rollingViewerSnapshot());
 expect(before.finish).toBe('metal');
 await page.locator('[data-finish="color"]').click();
 await expect(page.locator('#viewport')).not.toHaveClass(/studio/);
 const colored=await snapshot();
 expect(colored.instances[0].color).not.toBe(before.instances[0].color);
 expect(colored.instances.map(p=>p.position)).toEqual(before.instances.map(p=>p.position));
 await page.locator('[data-view="front"]').click();
 expect((await snapshot()).projection).toBe('OrthographicCamera');
 await page.locator('[data-view="side"]').click();
 expect((await snapshot()).view).toBe('side');
 await page.locator('#viewReset').click();
 expect((await snapshot()).projection).toBe('PerspectiveCamera');
 await page.locator('#modelExpand').click();
 await expect(page.locator('#modelViewer')).toHaveClass(/is-expanded/);
 await expect(page.locator('.workspace-tabs')).toHaveJSProperty('inert',true);
 await page.keyboard.press('Escape');
 await expect(page.locator('#modelExpand')).toHaveAttribute('aria-expanded','false');
 await expect(page.locator('.workspace-tabs')).toHaveJSProperty('inert',false);
 await page.locator('#cutaway').check();
 expect((await snapshot()).instances.filter(p=>p.role==='rolling_element'&&p.visible)).toHaveLength(6);
 await page.locator('#cutaway').uncheck();
 await page.locator('#parts input').nth(2).uncheck();
 expect((await page.evaluate(()=>window.rollingViewerSnapshot())).instances[2].visible).toBe(false);
 await page.locator('#transparent').check();
 expect((await page.evaluate(()=>window.rollingViewerSnapshot())).instances[0].opacity).toBeLessThan(1);
 expect((await snapshot()).instances[3].opacity).toBe(1);
 await page.locator('#explode').fill('50');
 const split=await snapshot();
 expect(split.instances[2].position).toEqual(before.instances[2].position);
 expect(split.instances[1].position[2]).toBeGreaterThan(15);
 await page.locator('#explode').fill('70');
 expect((await page.evaluate(()=>window.rollingViewerSnapshot())).instances[2].position[0]).not.toBe(before.instances[2].position[0]);
 await page.locator('#explode').fill('0');
 expect((await snapshot()).instances.map(p=>p.position)).toEqual(before.instances.map(p=>p.position));
 expect((await snapshot()).requestHash).toBe(before.requestHash);
 await page.locator('#explode').fill('75');
 await page.locator('#param-bore_d_mm').fill('42');
 await expect(page.locator('#transparent')).not.toBeChecked();
 await expect(page.locator('#explode')).toHaveValue('0');
 await expect(page.locator('#explodeValue')).toHaveText('0%');
 await expect.poll(()=>page.evaluate(()=>window.rollingViewerSnapshot().instances.length)).toBe(0);
 await expect(page.locator('.material-legend')).toBeHidden();
 expect(errors).toEqual([]);
});

test('no WebGL keeps CAD downloads and drawing tabs available without fetching STL previews',async({page})=>{
 const previews=[];
 page.on('request',request=>{if(request.url().endsWith('.stl'))previews.push(request.url());});
 await page.addInitScript(()=>{
  const getContext=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(type,...args){
   return type==='webgl2'?null:getContext.call(this,type,...args);
  };
 });
 await page.goto('/rolling.html');
 await page.locator('#generate').click();
 await expect(page.locator('#noWebGL')).toBeVisible();
 await expect(page.locator('#downloads a')).toHaveCount(4);
 await expect(page.locator('#quality')).toContainText('CAD 几何已检查');
 await page.locator('#workspace2dTab').click();
 await expect(page.locator('#drawingWorkspace')).toBeVisible();
 expect(previews).toEqual([]);
});
