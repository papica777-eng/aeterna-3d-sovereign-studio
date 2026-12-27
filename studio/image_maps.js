// AETERNA 3D SOVEREIGN STUDIO PRO v4.0 — M37 Asset Loader & Live In-Browser Map Synthesis
// Supports loading Rust-generated M37 packs (cover + depth + normal + ao) AND
// synthesizing Rec.709 + Scharr Depth + Sobel Normal + AO in real time for custom images.

import * as THREE from 'three';

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

function imageToCanvas(img, maxDim = 2048) {
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (Math.max(w, h) > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  return c;
}

/**
 * Sample a grayscale image/canvas onto a target Float32Array grid of size cols x rows.
 * Row 0 = top of image (v=1), Row rows-1 = bottom of image (v=0).
 */
export function sampleGrayscaleGrid(imgOrCanvas, cols, rows) {
  const c = document.createElement('canvas');
  c.width = cols;
  c.height = rows;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(imgOrCanvas, 0, 0, cols, rows);
  const data = ctx.getImageData(0, 0, cols, rows).data;
  const out = new Float32Array(cols * rows);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    // Rec.709 luminance in [0, 1]
    out[i] = (0.2126 * data[j] + 0.7152 * data[j + 1] + 0.0722 * data[j + 2]) / 255.0;
  }
  return out;
}

/**
 * Build a Three.js Texture from an Image or Canvas with optimal filtering.
 */
function makeTexture(source, isColor = true) {
  const tex = new THREE.Texture(source);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Load an official M37 Rust Book Pack from disk (served locally).
 */
export async function loadBookPackMaps(bookMeta) {
  const base = `./${bookMeta.slug}/${bookMeta.slug}`;
  const coverUrl = `${base}.${bookMeta.coverExt}`;
  const depthUrl = `${base}_depth.png`;
  const normalUrl = `${base}_normal.png`;
  const aoUrl = `${base}_ao.png`;

  const [coverImg, depthImg, normalImg, aoImg] = await Promise.all([
    loadImage(coverUrl),
    loadImage(depthUrl),
    loadImage(normalUrl),
    loadImage(aoUrl)
  ]);

  const coverCanvas = imageToCanvas(coverImg, 2048);
  const aspect = coverImg.naturalWidth / Math.max(1, coverImg.naturalHeight);

  return {
    slug: bookMeta.slug,
    aspect,
    width: coverImg.naturalWidth,
    height: coverImg.naturalHeight,
    coverCanvas,
    depthSource: depthImg,
    coverTex: makeTexture(coverCanvas, true),
    depthTex: makeTexture(depthImg, false),
    normalTex: makeTexture(normalImg, false),
    aoTex: makeTexture(aoImg, false),
    isCustom: false
  };
}

/**
 * Live In-Browser M37 Map Synthesis for ANY custom uploaded image:
 * Rec.709 Luminance + Multi-scale Scharr Edge Boost -> Smooth Depth -> Sobel Tangent-Space Normal -> 8-dir AO.
 */
export async function synthesizeCustomImageMaps(fileOrBlob, name = 'custom_upload') {
  const objUrl = URL.createObjectURL(fileOrBlob);
  try {
    const img = await loadImage(objUrl);
    const coverCanvas = imageToCanvas(img, 2048);
    const aspect = coverCanvas.width / Math.max(1, coverCanvas.height);

    // Work at fast high-detail synthesis resolution (max 768 px on long side)
    const maxSynth = 768;
    const scale = Math.min(1, maxSynth / Math.max(coverCanvas.width, coverCanvas.height));
    const w = Math.max(64, Math.round(coverCanvas.width * scale));
    const h = Math.max(64, Math.round(coverCanvas.height * scale));

    const workCanvas = document.createElement('canvas');
    workCanvas.width = w;
    workCanvas.height = h;
    const wctx = workCanvas.getContext('2d', { willReadFrequently: true });
    wctx.drawImage(coverCanvas, 0, 0, w, h);
    const rgba = wctx.getImageData(0, 0, w, h).data;

    const n = w * h;
    const lum = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      lum[i] = (0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2]) / 255.0;
    }

    // 1. Separable Gaussian smooth (sigma ~1.6) for base relief structure
    const smooth1 = boxBlur3x3(boxBlur3x3(lum, w, h), w, h);

    // 2. Scharr gradient magnitude to preserve embossed edges & lettering
    const scharr = new Float32Array(n);
    for (let y = 1; y < h - 1; y++) {
      const ym = (y - 1) * w;
      const y0 = y * w;
      const yp = (y + 1) * w;
      for (let x = 1; x < w - 1; x++) {
        const gx =
          -3 * lum[ym + x - 1] + 3 * lum[ym + x + 1] -
          10 * lum[y0 + x - 1] + 10 * lum[y0 + x + 1] -
          3 * lum[yp + x - 1] + 3 * lum[yp + x + 1];
        const gy =
          -3 * lum[ym + x - 1] - 10 * lum[ym + x] - 3 * lum[ym + x + 1] +
          3 * lum[yp + x - 1] + 10 * lum[yp + x] + 3 * lum[yp + x + 1];
        scharr[y0 + x] = Math.min(1.0, Math.sqrt(gx * gx + gy * gy) / 14.0);
      }
    }

    // 3. Fuse Rec.709 base + smoothed relief + Scharr detail ridge
    const depth = new Float32Array(n);
    let minD = 1e9, maxD = -1e9;
    for (let i = 0; i < n; i++) {
      const v = 0.58 * smooth1[i] + 0.27 * lum[i] + 0.15 * scharr[i];
      depth[i] = v;
      if (v < minD) minD = v;
      if (v > maxD) maxD = v;
    }
    const invRange = 1.0 / Math.max(1e-5, maxD - minD);
    for (let i = 0; i < n; i++) {
      depth[i] = (depth[i] - minD) * invRange;
    }

    // Build Depth Canvas
    const depthCanvas = document.createElement('canvas');
    depthCanvas.width = w;
    depthCanvas.height = h;
    const dctx = depthCanvas.getContext('2d');
    const dImg = dctx.createImageData(w, h);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const b = Math.max(0, Math.min(255, Math.round(depth[i] * 255)));
      dImg.data[j] = b;
      dImg.data[j + 1] = b;
      dImg.data[j + 2] = b;
      dImg.data[j + 3] = 255;
    }
    dctx.putImageData(dImg, 0, 0);

    // 4. Sobel Tangent-Space Normal Map
    const normalCanvas = buildNormalCanvasFromHeight(depth, w, h, 3.2);

    // 5. 8-direction Cavity AO Map
    const aoCanvas = document.createElement('canvas');
    aoCanvas.width = w;
    aoCanvas.height = h;
    const actx = aoCanvas.getContext('2d');
    const aImg = actx.createImageData(w, h);
    const dirs = [
      [1, 0], [-1, 0], [0, 1], [0, -1],
      [2, 2], [-2, 2], [2, -2], [-2, -2]
    ];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const h0 = depth[idx];
        let occ = 0;
        for (let d = 0; d < dirs.length; d++) {
          const sx = Math.max(0, Math.min(w - 1, x + dirs[d][0] * 2));
          const sy = Math.max(0, Math.min(h - 1, y + dirs[d][1] * 2));
          const diff = depth[sy * w + sx] - h0;
          if (diff > 0) occ += diff;
        }
        const ao = Math.max(0.18, Math.min(1.0, 1.0 - occ * 0.85));
        const b = Math.round(ao * 255);
        const j = idx * 4;
        aImg.data[j] = b;
        aImg.data[j + 1] = b;
        aImg.data[j + 2] = b;
        aImg.data[j + 3] = 255;
      }
    }
    actx.putImageData(aImg, 0, 0);

    return {
      slug: name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_'),
      aspect,
      width: coverCanvas.width,
      height: coverCanvas.height,
      coverCanvas,
      depthSource: depthCanvas,
      coverTex: makeTexture(coverCanvas, true),
      depthTex: makeTexture(depthCanvas, false),
      normalTex: makeTexture(normalCanvas, false),
      aoTex: makeTexture(aoCanvas, false),
      isCustom: true
    };
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function boxBlur3x3(src, w, h) {
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const ym = Math.max(0, y - 1) * w;
    const y0 = y * w;
    const yp = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(w - 1, x + 1);
      dst[y0 + x] = (
        src[ym + xm] + 2 * src[ym + x] + src[ym + xp] +
        2 * src[y0 + xm] + 4 * src[y0 + x] + 2 * src[y0 + xp] +
        src[yp + xm] + 2 * src[yp + x] + src[yp + xp]
      ) / 16.0;
    }
  }
  return dst;
}

/**
 * Generate a Sobel Tangent-Space Normal Map canvas from any normalized Float32Array heightfield.
 */
export function buildNormalCanvasFromHeight(heightField, w, h, strength = 3.2) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const d = img.data;

  for (let y = 0; y < h; y++) {
    const ym = Math.max(0, y - 1) * w;
    const y0 = y * w;
    const yp = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(w - 1, x + 1);

      const tl = heightField[ym + xm];
      const t  = heightField[ym + x];
      const tr = heightField[ym + xp];
      const l  = heightField[y0 + xm];
      const r  = heightField[y0 + xp];
      const bl = heightField[yp + xm];
      const b  = heightField[yp + x];
      const br = heightField[yp + xp];

      const dx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const dy = (bl + 2 * b + br) - (tl + 2 * t + tr);

      let nx = -dx * strength;
      let ny = dy * strength; // OpenGL Y+ up
      let nz = 1.0;
      const invLen = 1.0 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const j = (y0 + x) * 4;
      d[j]     = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      d[j + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      d[j + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      d[j + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Generate a grayscale Depth Map canvas from any Float32Array heightfield.
 */
export function buildDepthCanvasFromHeight(heightField, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const d = img.data;

  let minV = Infinity, maxV = -Infinity;
  for (let i = 0; i < heightField.length; i++) {
    const v = heightField[i];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const range = Math.max(1e-5, maxV - minV);
  for (let i = 0, j = 0; i < heightField.length; i++, j += 4) {
    const norm = Math.max(0, Math.min(1, (heightField[i] - minV) / range));
    const b = Math.round(norm * 255);
    d[j] = b;
    d[j + 1] = b;
    d[j + 2] = b;
    d[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Procedural fine horizontal paper-edge texture with warm gold gilding for the 3D hardcover page block.
 */
export function createGildedPagesTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  // Rich cream-gold base
  const grad = ctx.createLinearGradient(0, 0, 512, 0);
  grad.addColorStop(0, '#c6ab76');
  grad.addColorStop(0.5, '#e8d8b2');
  grad.addColorStop(1, '#bfa26a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Fine page leaves (vertical strips for side edge, horizontal lines for top/bottom)
  for (let x = 0; x < 512; x += 3) {
    const shade = 0.08 + 0.14 * Math.abs(Math.sin(x * 0.71) * Math.cos(x * 0.23));
    ctx.fillStyle = `rgba(36, 26, 12, ${shade.toFixed(3)})`;
    ctx.fillRect(x, 0, 1, 512);
    if (x % 9 === 0) {
      ctx.fillStyle = 'rgba(255, 238, 185, 0.22)';
      ctx.fillRect(x + 1, 0, 1, 512);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Procedural luxury obsidian spine texture with metallic gold raised ribs and vertical title.
 */
export function createSpineTexture(spineText, accentHex = '#f5c451', bgHex = '#0e121b') {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Subtle vertical cloth/leather gradient
  const grad = ctx.createLinearGradient(0, 0, 256, 0);
  grad.addColorStop(0, '#06080d');
  grad.addColorStop(0.25, bgHex);
  grad.addColorStop(0.5, '#171d2c');
  grad.addColorStop(0.75, bgHex);
  grad.addColorStop(1, '#06080d');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 1024);

  // Gold foil horizontal decorative bands
  ctx.fillStyle = accentHex;
  const bands = [76, 92, 916, 932];
  for (const y of bands) {
    ctx.fillRect(18, y, 220, 4);
  }

  // Top & bottom subtle AETERNA diamond mark
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(128, 30);
  ctx.lineTo(148, 52);
  ctx.lineTo(128, 70);
  ctx.lineTo(108, 52);
  ctx.closePath();
  ctx.stroke();

  // Vertical embossed title
  ctx.save();
  ctx.translate(128, 505);
  ctx.rotate(Math.PI / 2);
  ctx.font = '800 28px "Segoe UI", system-ui, sans-serif';
  ctx.fillStyle = accentHex;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(spineText, 0, 0);
  ctx.restore();

  // Bottom publisher monogram
  ctx.font = '700 18px "Consolas", monospace';
  ctx.fillStyle = 'rgba(245, 196, 81, 0.8)';
  ctx.textAlign = 'center';
  ctx.fillText('AETERNA', 128, 976);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Procedural luxury hardcover back board texture with subtle debossed frame & emblem.
 */
export function createBackCoverTexture(bookMeta) {
  const c = document.createElement('canvas');
  c.width = 768;
  c.height = 1024;
  const ctx = c.getContext('2d');

  const bg = bookMeta.backColor || '#0b0e16';
  const accent = bookMeta.accent || '#f5c451';

  const grad = ctx.createRadialGradient(384, 480, 60, 384, 512, 620);
  grad.addColorStop(0, '#161c2a');
  grad.addColorStop(1, bg);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 768, 1024);

  // Subtle double hairline gold border
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.42;
  ctx.lineWidth = 3;
  ctx.strokeRect(46, 46, 676, 932);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(60, 60, 648, 904);
  ctx.globalAlpha = 1.0;

  // Geometric AETERNA Sovereign Emblem
  ctx.save();
  ctx.translate(384, 430);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(0, 0, 94, 0, Math.PI * 2);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(0, -76);
  ctx.lineTo(68, 52);
  ctx.lineTo(-68, 52);
  ctx.closePath();
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 10, 26, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = accent;
  ctx.font = '800 26px "Segoe UI", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('PARALLEL REALITY', 384, 605);

  ctx.fillStyle = 'rgba(220, 230, 248, 0.72)';
  ctx.font = '600 17px "Consolas", monospace';
  ctx.fillText('DIMITAR STAVREV PRODROMOV', 384, 648);
  ctx.fillText('AETERNA SOVEREIGN EDITION · 2026', 384, 680);

  ctx.fillStyle = 'rgba(245, 196, 81, 0.65)';
  ctx.font = '600 15px "Consolas", monospace';
  ctx.fillText('PARALLELREALITYBOOK.COM', 384, 892);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}
