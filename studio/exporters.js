// AETERNA 3D SOVEREIGN STUDIO PRO v4.0 — Pure-JS Offline Export & Video Capture Suite
// Builds valid Binary glTF 2.0 (.glb), Wavefront (.obj), Watertight 3D-Print Binary (.stl),
// Live Heightmap/Normal PNGs, 4K/FHD Snapshots, and 60 FPS WebM Turntable Video.

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function canvasToBytes(canvas, mime = 'image/jpeg', quality = 0.9) {
  const dataUrl = canvas.toDataURL(mime, quality);
  const b64 = dataUrl.split(',')[1];
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}

/**
 * Build a spec-compliant Binary glTF 2.0 (.glb) of the CURRENTLY SCULPTED relief mesh,
 * including recomputed positions, normals, UVs, uint32 indices, and embedded cover texture.
 * Header magic: 0x46546C67 ("glTF"), version: 2.
 */
export function buildSculptedGLB(engine) {
  const geom = engine.reliefGeom;
  const posArr = geom.attributes.position.array;
  const normArr = geom.attributes.normal.array;
  const uvArr = geom.attributes.uv.array;
  const idxArr = geom.index.array;

  const vertCount = posArr.length / 3;
  const idxCount = idxArr.length;

  // Compute exact min/max for glTF POSITION accessor requirement
  const minPos = [Infinity, Infinity, Infinity];
  const maxPos = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < posArr.length; i += 3) {
    if (posArr[i] < minPos[0]) minPos[0] = posArr[i];
    if (posArr[i + 1] < minPos[1]) minPos[1] = posArr[i + 1];
    if (posArr[i + 2] < minPos[2]) minPos[2] = posArr[i + 2];
    if (posArr[i] > maxPos[0]) maxPos[0] = posArr[i];
    if (posArr[i + 1] > maxPos[1]) maxPos[1] = posArr[i + 1];
    if (posArr[i + 2] > maxPos[2]) maxPos[2] = posArr[i + 2];
  }

  // Flip V for glTF standard (top-left origin vs Three.js bottom-left)
  const gltfUV = new Float32Array(uvArr.length);
  for (let i = 0; i < uvArr.length; i += 2) {
    gltfUV[i] = uvArr[i];
    gltfUV[i + 1] = 1.0 - uvArr[i + 1];
  }

  const posBytes = new Uint8Array(posArr.buffer, posArr.byteOffset, posArr.byteLength);
  const normBytes = new Uint8Array(normArr.buffer, normArr.byteOffset, normArr.byteLength);
  const uvBytes = new Uint8Array(gltfUV.buffer, gltfUV.byteOffset, gltfUV.byteLength);
  const idxBytes = new Uint8Array(idxArr.buffer, idxArr.byteOffset, idxArr.byteLength);

  // Embed cover image as JPEG (fast, compact, 100% standard glTF 2.0)
  let imgBytes = null;
  if (engine.maps && engine.maps.coverCanvas) {
    imgBytes = canvasToBytes(engine.maps.coverCanvas, 'image/jpeg', 0.9);
  }

  const align4 = (n) => (n + 3) & ~3;

  let offset = 0;
  const posOff = offset; offset = align4(offset + posBytes.byteLength);
  const normOff = offset; offset = align4(offset + normBytes.byteLength);
  const uvOff = offset; offset = align4(offset + uvBytes.byteLength);
  const idxOff = offset; offset = align4(offset + idxBytes.byteLength);
  const imgOff = offset;
  if (imgBytes) offset = align4(offset + imgBytes.byteLength);
  const binLength = offset;

  const binBuf = new Uint8Array(binLength);
  binBuf.set(posBytes, posOff);
  binBuf.set(normBytes, normOff);
  binBuf.set(uvBytes, uvOff);
  binBuf.set(idxBytes, idxOff);
  if (imgBytes) binBuf.set(imgBytes, imgOff);

  const bufferViews = [
    { buffer: 0, byteOffset: posOff,  byteLength: posBytes.byteLength,  target: 34962 },
    { buffer: 0, byteOffset: normOff, byteLength: normBytes.byteLength, target: 34962 },
    { buffer: 0, byteOffset: uvOff,   byteLength: uvBytes.byteLength,   target: 34962 },
    { buffer: 0, byteOffset: idxOff,  byteLength: idxBytes.byteLength,  target: 34963 }
  ];

  const material = {
    name: 'AeternaSculptPBR',
    doubleSided: true,
    pbrMetallicRoughness: {
      baseColorFactor: [1, 1, 1, 1],
      metallicFactor: Number(engine.pbrParams.metalness.toFixed(3)),
      roughnessFactor: Number(engine.pbrParams.roughness.toFixed(3))
    }
  };

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'AETERNA 3D Sovereign Studio Pro v4.0'
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: engine.bookMeta?.slug || 'AeternaRelief' }],
    meshes: [{
      name: 'SculptedReliefMesh',
      primitives: [{
        attributes: {
          POSITION: 0,
          NORMAL: 1,
          TEXCOORD_0: 2
        },
        indices: 3,
        material: 0
      }]
    }],
    materials: [material],
    buffers: [{ byteLength: binLength }],
    bufferViews,
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertCount, type: 'VEC3', min: minPos, max: maxPos },
      { bufferView: 1, componentType: 5126, count: vertCount, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: vertCount, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: idxCount,  type: 'SCALAR' }
    ]
  };

  if (imgBytes) {
    bufferViews.push({ buffer: 0, byteOffset: imgOff, byteLength: imgBytes.byteLength });
    gltf.images = [{ bufferView: 4, mimeType: 'image/jpeg' }];
    gltf.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
    gltf.textures = [{ sampler: 0, source: 0 }];
    material.pbrMetallicRoughness.baseColorTexture = { index: 0 };
  }

  const encoder = new TextEncoder();
  const rawJsonBytes = encoder.encode(JSON.stringify(gltf));
  const jsonPaddedLen = align4(rawJsonBytes.byteLength);
  const jsonChunk = new Uint8Array(jsonPaddedLen);
  jsonChunk.set(rawJsonBytes, 0);
  // Pad JSON chunk with ASCII spaces (0x20) per glTF 2.0 spec
  for (let i = rawJsonBytes.byteLength; i < jsonPaddedLen; i++) {
    jsonChunk[i] = 0x20;
  }

  const totalLength = 12 + 8 + jsonPaddedLen + 8 + binLength;
  const out = new Uint8Array(totalLength);
  const dv = new DataView(out.buffer);

  // 12-byte GLB header
  dv.setUint32(0, 0x46546C67, true); // "glTF"
  dv.setUint32(4, 2, true);          // version 2
  dv.setUint32(8, totalLength, true);

  // JSON chunk header + payload
  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, 0x4E4F534A, true); // "JSON"
  out.set(jsonChunk, 20);

  // BIN chunk header + payload
  const binChunkStart = 20 + jsonPaddedLen;
  dv.setUint32(binChunkStart, binLength, true);
  dv.setUint32(binChunkStart + 4, 0x004E4942, true); // "BIN\0"
  out.set(binBuf, binChunkStart + 8);

  return out;
}

export function downloadSculptedGLB(engine) {
  const bytes = buildSculptedGLB(engine);
  const slug = engine.bookMeta?.slug || 'aeterna_sculpt';
  triggerDownload(new Blob([bytes], { type: 'model/gltf-binary' }), `${slug}_sculpted_v4.glb`);
  return bytes.byteLength;
}

/**
 * Build Wavefront OBJ string of the currently sculpted relief mesh.
 */
export function buildSculptedOBJ(engine) {
  const geom = engine.reliefGeom;
  const pos = geom.attributes.position.array;
  const norm = geom.attributes.normal.array;
  const uv = geom.attributes.uv.array;
  const idx = geom.index.array;

  const lines = [
    '# AETERNA 3D Sovereign Studio Pro v4.0 — Sculpted Relief OBJ',
    `o ${engine.bookMeta?.slug || 'aeterna_relief'}`
  ];

  for (let i = 0; i < pos.length; i += 3) {
    lines.push(`v ${pos[i].toFixed(5)} ${pos[i + 1].toFixed(5)} ${pos[i + 2].toFixed(5)}`);
  }
  for (let i = 0; i < uv.length; i += 2) {
    lines.push(`vt ${uv[i].toFixed(5)} ${uv[i + 1].toFixed(5)}`);
  }
  for (let i = 0; i < norm.length; i += 3) {
    lines.push(`vn ${norm[i].toFixed(5)} ${norm[i + 1].toFixed(5)} ${norm[i + 2].toFixed(5)}`);
  }
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] + 1;
    const b = idx[i + 1] + 1;
    const c = idx[i + 2] + 1;
    lines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}`);
  }
  return lines.join('\n') + '\n';
}

export function downloadSculptedOBJ(engine) {
  const objText = buildSculptedOBJ(engine);
  const slug = engine.bookMeta?.slug || 'aeterna_sculpt';
  const blob = new Blob([objText], { type: 'text/plain;charset=utf-8' });
  triggerDownload(blob, `${slug}_sculpted_v4.obj`);
  return blob.size;
}

/**
 * Build a 100% WATERTIGHT Binary STL (3D-Print Ready!) representing the extruded sculptural relief slab:
 * Top sculpted relief + solid flat back wall + all 4 watertight perimeter side skirts.
 * Exact binary size: 84 + 50 * triCount bytes.
 */
export function buildSculptedSTL(engine) {
  const cols = engine.cols;
  const rows = engine.rows;
  const pos = engine.reliefGeom.attributes.position.array;

  // Determine flat base Z strictly below minimum front relief Z
  let minZ = Infinity;
  for (let i = 2; i < pos.length; i += 3) {
    if (pos[i] < minZ) minZ = pos[i];
  }
  const backZ = minZ - 0.16;

  // Scale to print-friendly millimeters (~150 mm tall collector's relief plate)
  const scaleMm = 50.0;

  const topTris = (cols - 1) * (rows - 1) * 2;
  const botTris = (cols - 1) * (rows - 1) * 2;
  const sideTris = ((cols - 1) * 2 + (rows - 1) * 2) * 2;
  const totalTris = topTris + botTris + sideTris;

  const byteLen = 84 + totalTris * 50;
  const buf = new ArrayBuffer(byteLen);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  const hdr = `AETERNA 3D STUDIO PRO v4.0 WATERTIGHT STL (${cols}x${rows})`;
  for (let i = 0; i < Math.min(80, hdr.length); i++) {
    u8[i] = hdr.charCodeAt(i);
  }
  dv.setUint32(80, totalTris, true);

  let off = 84;
  function writeTri(ax, ay, az, bx, by, bz, cx, cy, cz) {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1.0;
    nx /= len; ny /= len; nz /= len;

    dv.setFloat32(off,      nx, true);
    dv.setFloat32(off + 4,  ny, true);
    dv.setFloat32(off + 8,  nz, true);
    dv.setFloat32(off + 12, ax * scaleMm, true);
    dv.setFloat32(off + 16, ay * scaleMm, true);
    dv.setFloat32(off + 20, az * scaleMm, true);
    dv.setFloat32(off + 24, bx * scaleMm, true);
    dv.setFloat32(off + 28, by * scaleMm, true);
    dv.setFloat32(off + 32, bz * scaleMm, true);
    dv.setFloat32(off + 36, cx * scaleMm, true);
    dv.setFloat32(off + 40, cy * scaleMm, true);
    dv.setFloat32(off + 44, cz * scaleMm, true);
    dv.setUint16(off + 48, 0, true);
    off += 50;
  }

  const getP = (c, r) => {
    const i = (r * cols + c) * 3;
    return [pos[i], pos[i + 1], pos[i + 2]];
  };

  // 1. Top sculpted surface (+Z outward) + 2. Bottom flat wall (-Z outward)
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = getP(c, r);
      const b = getP(c + 1, r);
      const d = getP(c, r + 1);
      const e = getP(c + 1, r + 1);

      // Top face (CCW looking from +Z)
      writeTri(a[0], a[1], a[2], d[0], d[1], d[2], b[0], b[1], b[2]);
      writeTri(b[0], b[1], b[2], d[0], d[1], d[2], e[0], e[1], e[2]);

      // Bottom face (CW looking from +Z -> outward -Z)
      writeTri(a[0], a[1], backZ, b[0], b[1], backZ, d[0], d[1], backZ);
      writeTri(b[0], b[1], backZ, e[0], e[1], backZ, d[0], d[1], backZ);
    }
  }

  // 3. Watertight 4 perimeter side walls
  // Top edge (r = 0, outward +Y)
  for (let c = 0; c < cols - 1; c++) {
    const p0 = getP(c, 0);
    const p1 = getP(c + 1, 0);
    writeTri(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p0[0], p0[1], backZ);
    writeTri(p1[0], p1[1], p1[2], p1[0], p1[1], backZ, p0[0], p0[1], backZ);
  }
  // Bottom edge (r = rows - 1, outward -Y)
  for (let c = 0; c < cols - 1; c++) {
    const p0 = getP(c, rows - 1);
    const p1 = getP(c + 1, rows - 1);
    writeTri(p0[0], p0[1], p0[2], p0[0], p0[1], backZ, p1[0], p1[1], p1[2]);
    writeTri(p1[0], p1[1], p1[2], p0[0], p0[1], backZ, p1[0], p1[1], backZ);
  }
  // Left edge (c = 0, outward -X)
  for (let r = 0; r < rows - 1; r++) {
    const p0 = getP(0, r);
    const p1 = getP(0, r + 1);
    writeTri(p0[0], p0[1], p0[2], p0[0], p0[1], backZ, p1[0], p1[1], p1[2]);
    writeTri(p1[0], p1[1], p1[2], p0[0], p0[1], backZ, p1[0], p1[1], backZ);
  }
  // Right edge (c = cols - 1, outward +X)
  for (let r = 0; r < rows - 1; r++) {
    const p0 = getP(cols - 1, r);
    const p1 = getP(cols - 1, r + 1);
    writeTri(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p0[0], p0[1], backZ);
    writeTri(p1[0], p1[1], p1[2], p1[0], p1[1], backZ, p0[0], p0[1], backZ);
  }

  return { bytes: u8, triCount: totalTris, byteLength: byteLen };
}

export function downloadSculptedSTL(engine) {
  const res = buildSculptedSTL(engine);
  const slug = engine.bookMeta?.slug || 'aeterna_sculpt';
  triggerDownload(new Blob([res.bytes], { type: 'application/octet-stream' }), `${slug}_print_ready_v4.stl`);
  return res;
}

export function downloadHeightmapPNG(engine) {
  const canvas = engine.buildLiveDepthCanvas();
  const slug = engine.bookMeta?.slug || 'aeterna_sculpt';
  canvas.toBlob((blob) => {
    if (blob) triggerDownload(blob, `${slug}_sculpted_depth.png`);
  }, 'image/png');
}

export function downloadNormalMapPNG(engine) {
  const canvas = engine.buildLiveNormalCanvas();
  const slug = engine.bookMeta?.slug || 'aeterna_sculpt';
  canvas.toBlob((blob) => {
    if (blob) triggerDownload(blob, `${slug}_sculpted_normal.png`);
  }, 'image/png');
}

/**
 * Render an ultra-sharp clean snapshot at exact requested resolution (e.g., 3840x2160 4K or 1920x1080)
 * without any HUD or brush cursor overlay.
 */
export function captureSnapshotPNG(renderer, scene, camera, width, height, filename, hideNodes = []) {
  const prevVis = hideNodes.map((n) => n.visible);
  hideNodes.forEach((n) => { n.visible = false; });

  const curW = renderer.domElement.clientWidth || window.innerWidth;
  const curH = renderer.domElement.clientHeight || window.innerHeight;
  const prevPixelRatio = renderer.getPixelRatio();
  const prevAspect = camera.aspect;

  try {
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);

    const dataUrl = renderer.domElement.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    camera.aspect = prevAspect;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(prevPixelRatio);
    renderer.setSize(curW, curH, false);
    hideNodes.forEach((n, i) => { n.visible = prevVis[i]; });
    renderer.render(scene, camera);
  }
}

/**
 * 60 FPS WebM Turntable Video Recorder via canvas.captureStream + MediaRecorder.
 */
export class TurntableRecorder {
  constructor(canvas, onDone) {
    this.canvas = canvas;
    this.onDone = onDone;
    this.recorder = null;
    this.chunks = [];
    this.active = false;
    this.startTime = 0;
    this.durationMs = 6000;
  }

  start(slug = 'aeterna_book', durationMs = 6000) {
    if (this.active) return false;
    if (typeof MediaRecorder === 'undefined' || !this.canvas.captureStream) {
      throw new Error('MediaRecorder / captureStream unavailable in this browser');
    }
    this.slug = slug;
    this.durationMs = durationMs;
    this.chunks = [];
    const stream = this.canvas.captureStream(60);

    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ];
    let mimeType = '';
    for (const m of mimeCandidates) {
      if (MediaRecorder.isTypeSupported(m)) {
        mimeType = m;
        break;
      }
    }

    this.recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 12_000_000 } : undefined);
    this.recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.recorder.onstop = () => {
      this.active = false;
      const blob = new Blob(this.chunks, { type: mimeType || 'video/webm' });
      triggerDownload(blob, `${this.slug}_turntable_60fps.webm`);
      this.chunks = [];
      if (this.onDone) this.onDone(blob.size);
    };

    this.active = true;
    this.startTime = performance.now();
    this.recorder.start(100);
    return true;
  }

  stop() {
    if (!this.active || !this.recorder) return;
    if (this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
  }
}
