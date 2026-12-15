// Orthographic rays travel along -Z. The circular front and planar back use mm.
// Call draw() for each changed source frame (image, video or rendered canvas).
const vertex = `
attribute vec2 position;
varying vec2 uv;
void main() {
  uv = .5 + .5 * position;
  gl_Position = vec4(position, 0., 1.);
}`;
const fragment = `
precision highp float;
varying vec2 uv;
uniform sampler2D scene, normals;
uniform bool useNormals;
uniform vec2 extent, pitches, pixelSize;
uniform float gap, ior;

float coordinate(float u, float size, float pitch, float eta) {
  if (pitch <= 0.) return u;
  float phase = fract(u*size/pitch);
  float x = (phase-.5)*pitch, r = .65*pitch;
  float z = sqrt(r*r-x*x);
  float thickness = 1.5 + z - sqrt(r*r-.25*pitch*pitch);
  vec3 normal = vec3(x/r, 0., z/r);
  if (useNormals) {
    vec2 n = texture2D(normals,vec2(phase,.5)).rb*2.-1.;
    normal = normalize(vec3(n.x, 0., max(.001,n.y)));
  }
  vec3 inside = refract(vec3(0.,0.,-1.),normal,1./eta);
  vec3 outside = refract(inside,vec3(0.,0.,1.),eta);
  if (outside.z >= -0.00001) return -1.;
  return u-(thickness*inside.x/inside.z+gap*outside.x/outside.z)/size;
}
vec4 sampleRay(vec2 pos,float eta) {
  // Local Y runs down the paper. Texture coordinates increase upwards.
  vec2 source=vec2(coordinate(pos.x,extent.x,pitches.x,eta),
                   1.-coordinate(1.-pos.y,extent.y,pitches.y,eta));
  if(any(lessThan(source,vec2(0.))) || any(greaterThan(source,vec2(1.)))) return vec4(0.);
  return texture2D(scene,source);
}
vec4 trace(vec2 pos) {
  float spread=min(.004,(ior-1.)*.02);
  vec4 red=sampleRay(pos,ior-spread), green=sampleRay(pos,ior), blue=sampleRay(pos,ior+spread);
  return vec4(red.r,green.g,blue.b,max(red.a,max(green.a,blue.a)));
}
void main() {
  if (ior == 1. || all(equal(pitches,vec2(0.)))) { gl_FragColor=texture2D(scene,uv); return; }
  vec2 d=.25*pixelSize*sign(pitches);
  if (d.y==0. || d.x==0.) gl_FragColor=.5*(trace(uv-d)+trace(uv+d));
  else gl_FragColor=.25*(trace(uv-d)+trace(uv+d)+trace(uv+vec2(-d.x,d.y))+trace(uv+vec2(d.x,-d.y)));
}`;

export function createFlutedGlass(canvas) {
  const gl = canvas.getContext('webgl',{alpha:true,antialias:false,premultipliedAlpha:true});
  if (!gl) throw Error('WebGL is unavailable for the color preview.');
  const program = gl.createProgram();
  for (const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
  const pos = gl.getAttribLocation(program,'position');
  gl.enableVertexAttribArray(pos);
  gl.vertexAttribPointer(pos,2,gl.FLOAT,false,0,0);
  const uniforms = Object.fromEntries(['scene','normals','extent','pitches','gap','ior','useNormals','pixelSize']
    .map(k=>[k,gl.getUniformLocation(program,k)]));
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
  const textures = ['scene','normals'].map((key,i)=>{
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0+i);
    gl.bindTexture(gl.TEXTURE_2D,texture);
    for (const axis of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,axis,gl.CLAMP_TO_EDGE);
    for (const filter of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D,filter,gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([128,128,255,255]));
    gl.uniform1i(uniforms[key],i);
    return texture;
  });
  return {
    draw(source,{widthMM,heightMM=widthMM*canvas.height/canvas.width,pitch_mm,subdivisions_x=12,subdivisions_y=8,gap_mm=12,ior=1.52,normalMap=null}) {
      gl.viewport(0,0,canvas.width,canvas.height);
      for (const [i,image] of [source,normalMap].entries()) {
        if (!image) continue;
        gl.activeTexture(gl.TEXTURE0+i);
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
      }
      gl.uniform1i(uniforms.useNormals,Boolean(normalMap));
      gl.uniform2f(uniforms.extent,widthMM,heightMM);
      gl.uniform2f(uniforms.pixelSize,1/canvas.width,1/canvas.height);
      gl.uniform2f(uniforms.pitches,pitch_mm ?? (subdivisions_x>1?widthMM/subdivisions_x:0),
        pitch_mm || subdivisions_y===1 ? 0 : heightMM/subdivisions_y);
      for (const [key,value] of Object.entries({gap:gap_mm,ior})) {
        gl.uniform1f(uniforms[key],value);
      }
      gl.drawArrays(gl.TRIANGLES,0,3);
    },
    dispose() {
      textures.forEach(t=>gl.deleteTexture(t));
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  };
}
