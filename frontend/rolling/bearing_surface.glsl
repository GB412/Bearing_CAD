// Local coordinates are in mm. Reflections follow the inspection camera.
// All edge highlights are optical, the original STL positions stay intact.
#include <clipping_planes_pars_fragment>
varying vec3 local, surface, eye;
uniform mat4 modelViewMatrix, modelMatrix;
uniform vec3 tint;
uniform bool metal, ball, turned;
uniform float opacity, recess, assembled, edge;
uniform vec2 ends;
uniform vec4 rims;

float strip(float d, float w) {
  return exp2(-d*d/(w*w));
}

// Smooth strip reflections on cylindrical walls, softer rectangular
// highlights on polished rolling elements and stamped pockets.
float studio(vec3 n, vec3 r) {
  float y = n.y - .07*n.x;
  if (turned) {
    float bar = 1.86*strip(y-.35,.14) + .59*strip(y+.59,.20);
    return .006 + bar + .34*strip(y-.92,.26) + .33*strip(y+.13,.043);
  }
  vec2 d = (r.xy-vec2(-.49,.48))/vec2(.38,.32);
  float key = 1.-smoothstep(.22,1.24,length(d));
  float rim = strip(r.x-.86,.11)*smoothstep(-.64,.35,r.y);
  return .034 + 2.8*key*max(0.,r.z) + .72*strip(r.y-.69,.38)
       + .12*strip(r.y+.68,.27) + 1.22*rim + .45*strip(r.y+.53,.22);
}

void main() {
  #include <clipping_planes_fragment>
  vec3 n = normalize(ball ? local : surface);
  vec3 v = isOrthographic ? vec3(0,0,1) : normalize(eye);
  mat3 basis = mat3(modelViewMatrix);
  float radius = length(local.xy);
  vec3 axis = vec3(local.xy/max(radius,.0001),0);
  float radial = dot(axis,n);
  float face = abs(n.z);
  float glint = 0.;
  if (turned) {
    // Correct the triangulated cylinder, keeping the normals of pocket walls.
    if (abs(radial) > .999) n = axis * radial + vec3(0,0,n.z);
    if (metal) {
      if (face > .9999) {
        vec2 ring = n.z > 0. ? rims.zw : rims.xy;
        glint = smoothstep(ring.y-edge,ring.y,radius);
        if (ring.x > edge) glint -= 1.-smoothstep(ring.x,ring.x+edge,radius);
        n += .8 * glint * axis;
      } else if (face < .01) {
        glint = smoothstep(ends.y-edge,ends.y,local.z) - (1.-smoothstep(ends.x,ends.x+edge,local.z));
        n.z += .8 * glint;
      }
    }
  }
  vec3 N = normalize(basis*n);
  float nv = clamp(dot(N,v),0.,1.);
  vec3 light = normalize(vec3(-.45,.75,.6));
  float diffuse = max(0.,dot(N,light));
  float cavity = 1. - .85 * assembled * max(0.,recess * radial);
  if (!turned && !ball) {
    float height = abs(local.z)/max(.001,max(abs(ends.x),abs(ends.y)));
    cavity *= .59 + .41 * smoothstep(.12,.94,height);
  }
  if (ball) {
    vec2 center = modelMatrix[3].xy;
    float flank = abs(dot((mat3(modelMatrix)*n).xy,center))/max(length(center),.001);
    vec3 towardRace = mat3(viewMatrix)*vec3(center/max(length(center),.001),0.);
    float reflected = abs(dot(reflect(-v,N),towardRace));
    cavity *= 1.-assembled*(.85*smoothstep(.25,.98,flank) + .12*(1.-face));
    cavity *= 1.-assembled*.75*smoothstep(.6,.94,reflected);
  }
  vec3 color;
  if (metal) {
    vec3 reflection = reflect(-v,N);
    float power = studio(N,reflection);
    // Concentric satin finish on the end faces, with fine lathe lines.
    if (turned && face > .9999) {
      vec3 direction = basis*axis;
      float a = dot(direction.xy,vec2(.8,.6))/max(length(direction.xy),.001);
      float fan = .048 + 1.6*strip(abs(a)-.72,.185) + .81*strip(a+.17,.21) + .32*strip(a-.15,.13);
      power = mix(power,fan,.97*(1.-abs(glint)));
    }
    float grain = fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))))-.5;
    float distanceMM = face > .9999 ? radius : local.z;
    float groove = distanceMM*6.7/edge;
    float texture = sin(groove)*(1.-smoothstep(1.,3.,fwidth(groove)));
    if (turned) power *= 1.+.105*grain+.046*texture;
    float depth = (local.z-ends.x)/max(.0001,ends.y-ends.x);
    if (turned && face < .1) power *= .42 + .58*mix(1.-depth,depth,smoothstep(-.5,.5,basis[2].z));
    color = tint*(power+.016*diffuse)*cavity;
    if (!turned && !ball) color += tint*.15*diffuse;
    color *= mix(vec3(.75,.86,.96),vec3(1.),smoothstep(.04,1.2,power));
    color += vec3(.32,.37,.43)*pow(1.-nv,6.)*sqrt(cavity) + .28*pow(abs(glint),3.);
    color = color*(2.51*color+.12)/(color*(2.43*color+.59)+.14);
  } else {
    color = tint*(.52+.61*diffuse+.20*N.y)*cavity + .17*pow(max(dot(N,normalize(v+light)),0.),32.);
  }
  gl_FragColor = vec4(color,opacity);
  #include <colorspace_fragment>
}
