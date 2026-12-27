// AETERNA 3D SOVEREIGN STUDIO PRO v4.0 — Real-Time 3D Relief Sculpt Engine & Hardcover Book Assembly
// Supports 200x260 (128 / 200 / 280) live editable relief mesh, 7 brushes, Mirror X, 20-step Undo/Redo,
// 3D Hardcover Book / Bas-Relief Plate / Cinema Curve forms, and < 2ms local normal recomputation.

import * as THREE from 'three';
import {
  sampleGrayscaleGrid,
  buildDepthCanvasFromHeight,
  buildNormalCanvasFromHeight,
  createGildedPagesTexture,
  createSpineTexture,
  createBackCoverTexture
} from './image_maps.js';

export const SUBDIV_PRESETS = {
  low:  { cols: 128, rows: 168, label: '128 × 168' },
  med:  { cols: 200, rows: 260, label: '200 × 260' },
  high: { cols: 280, rows: 364, label: '280 × 364' }
};

export class SculptReliefEngine {
  constructor(scene) {
    this.scene = scene;
    this.root = new THREE.Group();
    this.root.name = 'AeternaBookAssembly';
    this.scene.add(this.root);

    // Physical normalized book dimensions (height = 3.0 units)
    this.bookHeight = 3.0;
    this.bookWidth = 2.16;

    // Subdivision grid
    this.subdivKey = 'med';
    this.cols = SUBDIV_PRESETS.med.cols;
    this.rows = SUBDIV_PRESETS.med.rows;

    // Relief & Book parameters
    this.params = {
      form: 'hardcover',     // 'hardcover' | 'plate' | 'curve'
      reliefDepth: 0.17,     // max Z relief amplitude
      depthContrast: 1.08,   // gamma power
      depthFloor: 0.02,      // floor clamp
      invertRelief: false,
      bookThickness: 0.34,
      normalScale: 1.35,
      aoIntensity: 0.55,
      curveStrength: 0.36
    };

    // Brush state
    this.brush = {
      type: 'raise',         // raise | carve | smooth | sharpen | flatten | inflate | restore
      radius: 0.11,          // normalized UV/world radius relative to height
      strength: 0.42,
      hardness: 0.55,
      mirrorX: false
    };

    // Heightfield arrays
    this.baseDepth = new Float32Array(this.cols * this.rows);
    this.sculptDelta = new Float32Array(this.cols * this.rows);
    this.heightField = new Float32Array(this.cols * this.rows);

    // Undo / Redo stacks (max 20 snapshots)
    this.undoStack = [];
    this.redoStack = [];
    this.maxHistory = 20;
    this.flattenRefHeight = 0.5;
    this.lastStrokeMs = 0;

    // Active asset bundle
    this.maps = null;
    this.bookMeta = null;

    // Live dynamic textures for Depth/Normal inspection modes
    this.liveDepthCanvas = null;
    this.liveDepthTex = null;
    this.liveNormalCanvas = null;
    this.liveNormalTex = null;
    this.depthTexDirty = true;

    // Materials & Meshes
    this.shaderMode = 'pbr';
    this.pbrParams = {
      metalness: 0.14,
      roughness: 0.42,
      clearcoat: 0.28,
      goldTint: 0.18,
      emissiveLift: 0.04
    };

    this._initMaterials();
    this._initBookParts();
    this._initBrushCursor();
  }

  _initMaterials() {
    this.reliefMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0xffffff),
      metalness: this.pbrParams.metalness,
      roughness: this.pbrParams.roughness,
      clearcoat: this.pbrParams.clearcoat,
      clearcoatRoughness: 0.22,
      specularIntensity: 0.85,
      specularColor: new THREE.Color(0xffe7b3),
      normalScale: new THREE.Vector2(this.params.normalScale, this.params.normalScale),
      aoMapIntensity: this.params.aoIntensity,
      side: THREE.DoubleSide
    });

    this.clayMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#c2b2a3'),
      metalness: 0.02,
      roughness: 0.56,
      clearcoat: 0.08,
      clearcoatRoughness: 0.45,
      aoMapIntensity: 0.65,
      side: THREE.DoubleSide
    });

    this.goldMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#e8bc52'),
      metalness: 0.94,
      roughness: 0.24,
      clearcoat: 0.45,
      clearcoatRoughness: 0.18,
      aoMapIntensity: 0.5,
      side: THREE.DoubleSide
    });

    this.obsidianMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#191f2e'),
      metalness: 0.92,
      roughness: 0.14,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
      specularColor: new THREE.Color('#80e8ff'),
      aoMapIntensity: 0.4,
      side: THREE.DoubleSide
    });

    this.wireMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#00e5ff'),
      wireframe: true
    });

    this.normalModeMat = new THREE.MeshNormalMaterial({
      side: THREE.DoubleSide
    });

    this.depthModeMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0xffffff),
      side: THREE.DoubleSide
    });

    this.aoModeMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(0xffffff),
      side: THREE.DoubleSide
    });

    // Hardcover body materials
    this.pagesTex = createGildedPagesTexture();
    this.pagesMat = new THREE.MeshStandardMaterial({
      map: this.pagesTex,
      metalness: 0.38,
      roughness: 0.48
    });

    this.boardEdgeMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#0d111a'),
      metalness: 0.35,
      roughness: 0.44
    });

    this.spineMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#ffffff'),
      metalness: 0.32,
      roughness: 0.42
    });

    this.backBoardMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#ffffff'),
      metalness: 0.28,
      roughness: 0.46
    });

    this.plateSlabMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#141925'),
      metalness: 0.45,
      roughness: 0.42
    });
  }

  _initBookParts() {
    // 1. Primary editable relief mesh
    this.reliefGeom = null;
    this.reliefMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.reliefMat);
    this.reliefMesh.name = 'SculptedReliefCover';
    this.reliefMesh.castShadow = true;
    this.reliefMesh.receiveShadow = true;
    this.root.add(this.reliefMesh);

    // Subtle dark wireframe backing core so wireframe mode is legible
    this.wireCoreMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({
      color: 0x070a12,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2
    }));
    this.wireCoreMesh.visible = false;
    this.root.add(this.wireCoreMesh);

    // 2. Luxury 3D Hardcover Book Body group
    this.hardcoverGroup = new THREE.Group();
    this.hardcoverGroup.name = 'HardcoverBody';
    this.root.add(this.hardcoverGroup);

    this.frontBoardMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.boardEdgeMat);
    this.frontBoardMesh.castShadow = true;
    this.frontBoardMesh.receiveShadow = true;
    this.hardcoverGroup.add(this.frontBoardMesh);

    this.backBoardMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [
      this.boardEdgeMat,
      this.boardEdgeMat,
      this.boardEdgeMat,
      this.boardEdgeMat,
      this.boardEdgeMat,
      this.backBoardMat
    ]);
    this.backBoardMesh.castShadow = true;
    this.backBoardMesh.receiveShadow = true;
    this.hardcoverGroup.add(this.backBoardMesh);

    this.pageBlockMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.pagesMat);
    this.pageBlockMesh.castShadow = true;
    this.pageBlockMesh.receiveShadow = true;
    this.hardcoverGroup.add(this.pageBlockMesh);

    // Curved luxury spine (half-cylinder along -X)
    this.spineMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.5, 0.5, 1, 24, 1, false, Math.PI, Math.PI),
      this.spineMat
    );
    this.spineMesh.castShadow = true;
    this.spineMesh.receiveShadow = true;
    this.hardcoverGroup.add(this.spineMesh);

    // Subtle gold headband/tailband accents on top & bottom of spine
    const bandMat = new THREE.MeshStandardMaterial({
      color: 0xd4a948,
      metalness: 0.78,
      roughness: 0.28
    });
    this.headbandTop = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), bandMat);
    this.headbandBot = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), bandMat);
    this.hardcoverGroup.add(this.headbandTop, this.headbandBot);

    // 3. Solid Bas-Relief Plate backing (visible in 'plate' form)
    this.plateBackingMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.plateSlabMat);
    this.plateBackingMesh.castShadow = true;
    this.plateBackingMesh.receiveShadow = true;
    this.plateBackingMesh.visible = false;
    this.root.add(this.plateBackingMesh);
  }

  _initBrushCursor() {
    const segs = 48;
    const pts = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a), Math.sin(a), 0));
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({
      color: 0xf5c451,
      transparent: true,
      opacity: 0.95,
      depthTest: false
    });
    this.cursorRing = new THREE.Line(geo, mat);
    this.cursorRing.renderOrder = 999;
    this.cursorRing.visible = false;
    this.scene.add(this.cursorRing);

    // Mirror cursor ring when symmetry X is active
    const matMirror = new THREE.LineBasicMaterial({
      color: 0x00e5ff,
      transparent: true,
      opacity: 0.7,
      depthTest: false
    });
    this.cursorMirrorRing = new THREE.Line(geo.clone(), matMirror);
    this.cursorMirrorRing.renderOrder = 999;
    this.cursorMirrorRing.visible = false;
    this.scene.add(this.cursorMirrorRing);
  }

  /**
   * Load a new book pack or custom synthesized map bundle into the engine.
   */
  loadAssetBundle(maps, bookMeta) {
    // Dispose old textures if custom
    if (this.maps) {
      this.maps.coverTex?.dispose();
      this.maps.depthTex?.dispose();
      this.maps.normalTex?.dispose();
      this.maps.aoTex?.dispose();
    }

    this.maps = maps;
    this.bookMeta = bookMeta || {
      slug: maps.slug,
      spineText: maps.slug.toUpperCase(),
      accent: '#f5c451',
      spineColor: '#0e121b',
      backColor: '#0b0e16'
    };

    const clampedAspect = Math.max(0.45, Math.min(1.8, maps.aspect || 0.72));
    this.bookHeight = 3.0;
    this.bookWidth = this.bookHeight * clampedAspect;

    // Update hardcover procedural spine & back textures
    if (this.spineMat.map) this.spineMat.map.dispose();
    this.spineMat.map = createSpineTexture(
      this.bookMeta.spineText || this.bookMeta.slug.toUpperCase(),
      this.bookMeta.accent || '#f5c451',
      this.bookMeta.spineColor || '#0e121b'
    );
    this.spineMat.needsUpdate = true;

    if (this.backBoardMat.map) this.backBoardMat.map.dispose();
    this.backBoardMat.map = createBackCoverTexture(this.bookMeta);
    this.backBoardMat.needsUpdate = true;

    // Bind PBR & inspection maps
    this.reliefMat.map = maps.coverTex;
    this.reliefMat.normalMap = maps.normalTex;
    this.reliefMat.aoMap = maps.aoTex;
    this.reliefMat.needsUpdate = true;

    this.clayMat.aoMap = maps.aoTex;
    this.clayMat.needsUpdate = true;

    this.goldMat.aoMap = maps.aoTex;
    this.goldMat.normalMap = maps.normalTex;
    this.goldMat.normalScale = new THREE.Vector2(0.45, 0.45);
    this.goldMat.needsUpdate = true;

    this.obsidianMat.aoMap = maps.aoTex;
    this.obsidianMat.normalMap = maps.normalTex;
    this.obsidianMat.normalScale = new THREE.Vector2(0.55, 0.55);
    this.obsidianMat.needsUpdate = true;

    this.aoModeMat.map = maps.aoTex;
    this.aoModeMat.needsUpdate = true;

    // Reset sculpt history and rebuild geometry
    this.undoStack = [];
    this.redoStack = [];
    this.rebuildGrid(this.subdivKey, true);
    this.applyShaderMode(this.shaderMode);
  }

  /**
   * Rebuild the relief mesh grid (128 / 200 / 280), resampling baseDepth & preserving sculptDelta when possible.
   */
  rebuildGrid(subdivKey = 'med', resetSculpt = false) {
    const preset = SUBDIV_PRESETS[subdivKey] || SUBDIV_PRESETS.med;
    const oldCols = this.cols;
    const oldRows = this.rows;
    const oldDelta = this.sculptDelta;

    this.subdivKey = subdivKey;
    this.cols = preset.cols;
    this.rows = preset.rows;

    const count = this.cols * this.rows;
    if (this.maps && this.maps.depthSource) {
      const raw = sampleGrayscaleGrid(this.maps.depthSource, this.cols, this.rows);
      // Gentle spike-clamp despeckle: suppresses 1px bright star needles without softening letters
      this.baseDepth = new Float32Array(raw);
      for (let r = 1; r < this.rows - 1; r++) {
        for (let c = 1; c < this.cols - 1; c++) {
          const i = r * this.cols + c;
          const nAvg = 0.25 * (
            raw[i - 1] + raw[i + 1] + raw[i - this.cols] + raw[i + this.cols]
          );
          if (raw[i] - nAvg > 0.16) {
            this.baseDepth[i] = nAvg + 0.04;
          }
        }
      }
    } else {
      this.baseDepth = new Float32Array(count);
    }

    if (resetSculpt || !oldDelta || oldDelta.length === 0) {
      this.sculptDelta = new Float32Array(count);
    } else {
      // Bilinear resample existing sculptDelta onto new resolution
      const nextDelta = new Float32Array(count);
      for (let r = 0; r < this.rows; r++) {
        const fy = (r / (this.rows - 1)) * (oldRows - 1);
        const y0 = Math.floor(fy);
        const y1 = Math.min(oldRows - 1, y0 + 1);
        const ty = fy - y0;
        for (let c = 0; c < this.cols; c++) {
          const fx = (c / (this.cols - 1)) * (oldCols - 1);
          const x0 = Math.floor(fx);
          const x1 = Math.min(oldCols - 1, x0 + 1);
          const tx = fx - x0;
          const v00 = oldDelta[y0 * oldCols + x0];
          const v10 = oldDelta[y0 * oldCols + x1];
          const v01 = oldDelta[y1 * oldCols + x0];
          const v11 = oldDelta[y1 * oldCols + x1];
          const top = v00 * (1 - tx) + v10 * tx;
          const bot = v01 * (1 - tx) + v11 * tx;
          nextDelta[r * this.cols + c] = top * (1 - ty) + bot * ty;
        }
      }
      this.sculptDelta = nextDelta;
    }

    this.heightField = new Float32Array(count);

    // Build BufferGeometry
    if (this.reliefGeom) this.reliefGeom.dispose();
    const geom = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const normals = new Float32Array(count * 3);
    const uvs = new Float32Array(count * 2);

    for (let r = 0; r < this.rows; r++) {
      const v = 1.0 - r / (this.rows - 1);
      for (let c = 0; c < this.cols; c++) {
        const u = c / (this.cols - 1);
        const idx = r * this.cols + c;
        uvs[idx * 2] = u;
        uvs[idx * 2 + 1] = v;
        normals[idx * 3 + 2] = 1.0;
      }
    }

    const triCount = (this.cols - 1) * (this.rows - 1) * 2;
    const indices = new Uint32Array(triCount * 3);
    let ptr = 0;
    for (let r = 0; r < this.rows - 1; r++) {
      for (let c = 0; c < this.cols - 1; c++) {
        const a = r * this.cols + c;
        const b = a + 1;
        const d = a + this.cols;
        const e = d + 1;
        // Front-facing CCW (+Z)
        indices[ptr++] = a;
        indices[ptr++] = d;
        indices[ptr++] = b;
        indices[ptr++] = b;
        indices[ptr++] = d;
        indices[ptr++] = e;
      }
    }

    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    // Three.js aoMap uses uv1 (or uv); set uv1 identically so AO works everywhere
    geom.setAttribute('uv1', new THREE.BufferAttribute(uvs.slice(), 2));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));

    this.reliefGeom = geom;
    this.reliefMesh.geometry = geom;
    this.wireCoreMesh.geometry = geom;

    this.updateGeometryFull();
    this.updateBookShell();
  }

  /**
   * Compute height value at index i from baseDepth + sculptDelta with gamma/floor/invert/border feather.
   */
  _computeHeightAt(c, r) {
    const idx = r * this.cols + c;
    let h = this.baseDepth[idx];
    if (this.params.invertRelief) h = 1.0 - h;
    h = Math.max(0.0, h - this.params.depthFloor) / Math.max(0.05, 1.0 - this.params.depthFloor);
    h = Math.pow(Math.max(0.0, Math.min(1.0, h)), this.params.depthContrast);
    h += this.sculptDelta[idx];
    // Soft 2-pixel perimeter feather so hardcover & plate edges sit cleanly flush
    const edgeDist = Math.min(c, this.cols - 1 - c, r, this.rows - 1 - r);
    if (edgeDist < 3) {
      h *= edgeDist / 3.0;
    }
    return h;
  }

  /**
   * Compute 3D vertex coordinates for (c, r) with given height h.
   */
  _writeVertexPos(posArr, c, r, h) {
    const idx = r * this.cols + c;
    const u = c / (this.cols - 1);
    const v = 1.0 - r / (this.rows - 1);
    const xFlat = (u - 0.5) * this.bookWidth;
    const yFlat = (v - 0.5) * this.bookHeight;
    const zDisp = h * this.params.reliefDepth;

    if (this.params.form === 'curve') {
      const k = this.params.curveStrength;
      const radius = this.bookWidth / Math.max(0.18, k * 1.45);
      const theta = xFlat / radius;
      const rTotal = radius + zDisp;
      posArr[idx * 3]     = Math.sin(theta) * rTotal;
      posArr[idx * 3 + 1] = yFlat;
      posArr[idx * 3 + 2] = Math.cos(theta) * rTotal - radius;
    } else {
      const baseZ = this.params.form === 'hardcover'
        ? this.params.bookThickness * 0.5 + 0.003
        : 0.06;
      const safeDisp = this.params.form === 'hardcover' ? Math.max(-0.002, zDisp) : zDisp;
      posArr[idx * 3]     = xFlat;
      posArr[idx * 3 + 1] = yFlat;
      posArr[idx * 3 + 2] = baseZ + safeDisp;
    }
  }

  /**
   * Full vertex position + smooth grid normal recomputation (< 4 ms at 200x260).
   */
  updateGeometryFull() {
    const t0 = performance.now();
    this.updateGeometryRegion(0, this.cols - 1, 0, this.rows - 1);
    this.reliefGeom.computeBoundingBox();
    this.reliefGeom.computeBoundingSphere();
    this.depthTexDirty = true;
    if (this.shaderMode === 'depth') this.refreshLiveDepthTexture();
    this.lastStrokeMs = performance.now() - t0;
  }

  /**
   * Ultra-fast partial region update for live sculpting strokes (< 1.5 ms!).
   */
  updateGeometryRegion(cMin, cMax, rMin, rMax) {
    const posAttr = this.reliefGeom.attributes.position;
    const normAttr = this.reliefGeom.attributes.normal;
    const pos = posAttr.array;
    const norm = normAttr.array;

    const c0 = Math.max(0, cMin);
    const c1 = Math.min(this.cols - 1, cMax);
    const r0 = Math.max(0, rMin);
    const r1 = Math.min(this.rows - 1, rMax);

    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const idx = r * this.cols + c;
        const h = this._computeHeightAt(c, r);
        this.heightField[idx] = h;
        this._writeVertexPos(pos, c, r, h);
      }
    }

    // Recompute smooth vertex normals via central-difference cross product (1-pixel padded)
    const nc0 = Math.max(0, c0 - 1);
    const nc1 = Math.min(this.cols - 1, c1 + 1);
    const nr0 = Math.max(0, r0 - 1);
    const nr1 = Math.min(this.rows - 1, r1 + 1);

    for (let r = nr0; r <= nr1; r++) {
      const rm = Math.max(0, r - 1);
      const rp = Math.min(this.rows - 1, r + 1);
      for (let c = nc0; c <= nc1; c++) {
        const cm = Math.max(0, c - 1);
        const cp = Math.min(this.cols - 1, c + 1);

        const iL = (r * this.cols + cm) * 3;
        const iR = (r * this.cols + cp) * 3;
        const iU = (rm * this.cols + c) * 3;
        const iD = (rp * this.cols + c) * 3;

        // Tangent X (left -> right)
        const tx = pos[iR] - pos[iL];
        const ty = pos[iR + 1] - pos[iL + 1];
        const tz = pos[iR + 2] - pos[iL + 2];

        // Tangent Y (down -> up, so +Y)
        const bx = pos[iU] - pos[iD];
        const by = pos[iU + 1] - pos[iD + 1];
        const bz = pos[iU + 2] - pos[iD + 2];

        // Normal = T x B
        let nx = ty * bz - tz * by;
        let ny = tz * bx - tx * bz;
        let nz = tx * by - ty * bx;
        const len = Math.hypot(nx, ny, nz) || 1.0;

        const outIdx = (r * this.cols + c) * 3;
        norm[outIdx]     = nx / len;
        norm[outIdx + 1] = ny / len;
        norm[outIdx + 2] = nz / len;
      }
    }

    posAttr.needsUpdate = true;
    normAttr.needsUpdate = true;
  }

  /**
   * Update the physical 3D Hardcover Book body / Bas-Relief Plate / Cinema Curve layout.
   */
  updateBookShell() {
    const w = this.bookWidth;
    const h = this.bookHeight;
    const t = this.params.bookThickness;
    const boardT = 0.032;

    if (this.params.form === 'hardcover') {
      this.hardcoverGroup.visible = true;
      this.plateBackingMesh.visible = false;

      // Front hardcover board directly behind sculpted relief
      this.frontBoardMesh.scale.set(w + 0.03, h + 0.04, boardT);
      this.frontBoardMesh.position.set(0.015, 0, t * 0.5 - boardT * 0.5 + 0.002);

      // Back hardcover board
      this.backBoardMesh.scale.set(w + 0.03, h + 0.04, boardT);
      this.backBoardMesh.position.set(0.015, 0, -t * 0.5 + boardT * 0.5);

      // Recessed cream/gold gilded page block
      const pageW = w - 0.06;
      const pageH = h - 0.07;
      const pageT = Math.max(0.05, t - boardT * 2 + 0.006);
      this.pageBlockMesh.scale.set(pageW, pageH, pageT);
      this.pageBlockMesh.position.set(0.0, 0, 0);

      // Rounded luxury spine along -X edge
      this.spineMesh.scale.set(t * 0.52, h + 0.04, t * 0.52);
      this.spineMesh.position.set(-w * 0.5, 0, 0);

      // Gold headbands
      this.headbandTop.scale.set(0.06, 0.025, pageT * 0.94);
      this.headbandTop.position.set(-w * 0.5 + 0.02, h * 0.5 - 0.04, 0);
      this.headbandBot.scale.set(0.06, 0.025, pageT * 0.94);
      this.headbandBot.position.set(-w * 0.5 + 0.02, -h * 0.5 + 0.04, 0);
    } else if (this.params.form === 'plate') {
      this.hardcoverGroup.visible = false;
      this.plateBackingMesh.visible = true;
      const slabT = 0.12;
      this.plateBackingMesh.scale.set(w, h, slabT);
      this.plateBackingMesh.position.set(0, 0, 0.06 - slabT * 0.5);
    } else {
      // 'curve'
      this.hardcoverGroup.visible = false;
      this.plateBackingMesh.visible = false;
    }
  }

  /**
   * Apply selected Viewport / Shader mode cleanly.
   */
  applyShaderMode(mode) {
    this.shaderMode = mode;
    this.wireCoreMesh.visible = (mode === 'wireframe');

    switch (mode) {
      case 'clay':
        this.reliefMesh.material = this.clayMat;
        break;
      case 'gold':
        this.reliefMesh.material = this.goldMat;
        break;
      case 'obsidian':
        this.reliefMesh.material = this.obsidianMat;
        break;
      case 'wireframe':
        this.reliefMesh.material = this.wireMat;
        break;
      case 'depth':
        this.refreshLiveDepthTexture();
        this.reliefMesh.material = this.depthModeMat;
        break;
      case 'normal':
        this.reliefMesh.material = this.normalModeMat;
        break;
      case 'ao':
        this.reliefMesh.material = this.aoModeMat;
        break;
      case 'pbr':
      default:
        this.reliefMesh.material = this.reliefMat;
        break;
    }
  }

  refreshLiveDepthTexture() {
    this.liveDepthCanvas = buildDepthCanvasFromHeight(this.heightField, this.cols, this.rows);
    if (this.liveDepthTex) this.liveDepthTex.dispose();
    this.liveDepthTex = new THREE.CanvasTexture(this.liveDepthCanvas);
    this.liveDepthTex.needsUpdate = true;
    this.depthModeMat.map = this.liveDepthTex;
    this.depthModeMat.needsUpdate = true;
    this.depthTexDirty = false;
  }

  updatePBR(pbr) {
    Object.assign(this.pbrParams, pbr);
    this.reliefMat.metalness = this.pbrParams.metalness;
    this.reliefMat.roughness = this.pbrParams.roughness;
    this.reliefMat.clearcoat = this.pbrParams.clearcoat;

    // Gold specular tint blend between neutral white & warm luxury gold
    const t = this.pbrParams.goldTint;
    const specCol = new THREE.Color().lerpColors(
      new THREE.Color(0xffffff),
      new THREE.Color(0xffca57),
      t
    );
    this.reliefMat.specularColor.copy(specCol);

    // Subtle emissive lift from cover texture so dark covers stay legible in studio shadows
    const lift = this.pbrParams.emissiveLift;
    this.reliefMat.emissive.setRGB(lift, lift * 0.98, lift * 0.95);
    this.reliefMat.emissiveMap = this.maps ? this.maps.coverTex : null;
    this.reliefMat.emissiveIntensity = lift > 0.001 ? 1.0 : 0.0;

    this.reliefMat.normalScale.set(this.params.normalScale, this.params.normalScale);
    this.reliefMat.aoMapIntensity = this.params.aoIntensity;
    this.reliefMat.needsUpdate = true;
  }

  // ==================== SCULPTING ENGINE ====================

  pushUndoSnapshot() {
    this.undoStack.push(new Float32Array(this.sculptDelta));
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  undo() {
    if (this.undoStack.length === 0) return false;
    this.redoStack.push(new Float32Array(this.sculptDelta));
    this.sculptDelta = this.undoStack.pop();
    this.updateGeometryFull();
    return true;
  }

  redo() {
    if (this.redoStack.length === 0) return false;
    this.undoStack.push(new Float32Array(this.sculptDelta));
    this.sculptDelta = this.redoStack.pop();
    this.updateGeometryFull();
    return true;
  }

  resetSculpt() {
    this.pushUndoSnapshot();
    this.sculptDelta.fill(0);
    this.updateGeometryFull();
  }

  /**
   * 1-Click Edge-Preserving Bilateral Smooth Pass over the live relief surface.
   */
  edgePreservingSmoothPass() {
    this.pushUndoSnapshot();
    const w = this.cols;
    const h = this.rows;
    const src = new Float32Array(this.heightField);
    const sigmaRange = 0.14;
    const invTwoSigma2 = 1.0 / (2.0 * sigmaRange * sigmaRange);

    for (let r = 1; r < h - 1; r++) {
      for (let c = 1; c < w - 1; c++) {
        const idx = r * w + c;
        const center = src[idx];
        let sum = 0;
        let wSum = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nVal = src[(r + dr) * w + (c + dc)];
            const diff = nVal - center;
            const spatialW = (dr === 0 && dc === 0) ? 2.0 : ((dr === 0 || dc === 0) ? 1.0 : 0.7);
            const rangeW = Math.exp(-(diff * diff) * invTwoSigma2);
            const wt = spatialW * rangeW;
            sum += nVal * wt;
            wSum += wt;
          }
        }
        const smoothed = sum / Math.max(1e-6, wSum);
        this.sculptDelta[idx] += (smoothed - center) * 0.85;
      }
    }
    this.updateGeometryFull();
  }

  /**
   * Begin a sculpt stroke at UV (u, v) — captures Undo snapshot and Flatten target height.
   */
  beginStroke(u, v) {
    this.pushUndoSnapshot();
    const c = Math.max(0, Math.min(this.cols - 1, Math.round(u * (this.cols - 1))));
    const r = Math.max(0, Math.min(this.rows - 1, Math.round((1.0 - v) * (this.rows - 1))));
    this.flattenRefHeight = this.heightField[r * this.cols + c];
  }

  /**
   * Apply a brush dab at UV (u, v). Handles Mirror X symmetry and < 2 ms partial normal recompute.
   */
  applyBrushAtUV(u, v, overrideType = null) {
    const t0 = performance.now();
    const type = overrideType || this.brush.type;
    this._dabUV(u, v, type);
    if (this.brush.mirrorX) {
      this._dabUV(1.0 - u, v, type);
    }
    this.depthTexDirty = true;
    if (this.shaderMode === 'depth') {
      this.refreshLiveDepthTexture();
    }
    this.lastStrokeMs = performance.now() - t0;
  }

  _dabUV(u, v, type) {
    const centerC = u * (this.cols - 1);
    const centerR = (1.0 - v) * (this.rows - 1);
    const radiusCols = Math.max(2, this.brush.radius * this.cols * (this.bookHeight / this.bookWidth));
    const radiusRows = Math.max(2, this.brush.radius * this.rows);

    const cMin = Math.max(2, Math.floor(centerC - radiusCols));
    const cMax = Math.min(this.cols - 3, Math.ceil(centerC + radiusCols));
    const rMin = Math.max(2, Math.floor(centerR - radiusRows));
    const rMax = Math.min(this.rows - 3, Math.ceil(centerR + radiusRows));

    if (cMin > cMax || rMin > rMax) return;

    const str = this.brush.strength * 0.12;
    const hard = Math.max(0.05, Math.min(0.95, this.brush.hardness));

    // Snapshot local region for neighborhood brushes (smooth / sharpen)
    let localCopy = null;
    if (type === 'smooth' || type === 'sharpen') {
      localCopy = new Float32Array(this.heightField);
    }

    for (let r = rMin; r <= rMax; r++) {
      const dy = (r - centerR) / radiusRows;
      for (let c = cMin; c <= cMax; c++) {
        const dx = (c - centerC) / radiusCols;
        const dist = Math.hypot(dx, dy);
        if (dist >= 1.0) continue;

        // Smooth Hermite plateau falloff controlled by hardness
        let falloff;
        if (dist <= hard * 0.65) {
          falloff = 1.0;
        } else {
          const t = (dist - hard * 0.65) / Math.max(0.01, 1.0 - hard * 0.65);
          const s = 1.0 - t;
          falloff = s * s * (3.0 - 2.0 * s);
        }

        const idx = r * this.cols + c;
        const w = falloff * str;

        switch (type) {
          case 'raise':
            this.sculptDelta[idx] += w * 1.15;
            break;
          case 'carve':
            this.sculptDelta[idx] -= w * 1.15;
            break;
          case 'smooth': {
            const avg = (
              localCopy[(r - 1) * this.cols + c] +
              localCopy[(r + 1) * this.cols + c] +
              localCopy[r * this.cols + (c - 1)] +
              localCopy[r * this.cols + (c + 1)] +
              localCopy[idx] * 2.0
            ) / 6.0;
            this.sculptDelta[idx] += (avg - localCopy[idx]) * Math.min(0.9, falloff * this.brush.strength * 0.75);
            break;
          }
          case 'sharpen': {
            const avg = (
              localCopy[(r - 1) * this.cols + c] +
              localCopy[(r + 1) * this.cols + c] +
              localCopy[r * this.cols + (c - 1)] +
              localCopy[r * this.cols + (c + 1)]
            ) * 0.25;
            const detail = localCopy[idx] - avg;
            this.sculptDelta[idx] += detail * falloff * this.brush.strength * 0.85;
            break;
          }
          case 'flatten': {
            const diff = this.flattenRefHeight - this.heightField[idx];
            this.sculptDelta[idx] += diff * Math.min(0.85, falloff * this.brush.strength * 0.65);
            break;
          }
          case 'inflate': {
            const cur = Math.max(0.12, this.heightField[idx] + 0.25);
            this.sculptDelta[idx] += w * cur * 1.4;
            break;
          }
          case 'restore': {
            const blend = Math.min(1.0, falloff * this.brush.strength * 0.55);
            this.sculptDelta[idx] *= (1.0 - blend);
            break;
          }
        }

        // Clamp delta safely so mesh never explodes
        if (this.sculptDelta[idx] > 2.5) this.sculptDelta[idx] = 2.5;
        if (this.sculptDelta[idx] < -2.0) this.sculptDelta[idx] = -2.0;
      }
    }

    this.updateGeometryRegion(cMin, cMax, rMin, rMax);
  }

  /**
   * Project the 3D circular brush ring onto the raycast hit surface point.
   */
  updateBrushCursor(hit, visible) {
    if (!visible || !hit) {
      this.cursorRing.visible = false;
      this.cursorMirrorRing.visible = false;
      return;
    }
    const worldRadius = this.brush.radius * this.bookHeight;
    const normalWorld = hit.face
      ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize()
      : new THREE.Vector3(0, 0, 1);

    this.cursorRing.position.copy(hit.point).addScaledVector(normalWorld, 0.015);
    this.cursorRing.scale.setScalar(worldRadius);
    this.cursorRing.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normalWorld);
    this.cursorRing.visible = true;

    if (this.brush.mirrorX && hit.uv) {
      const localPt = this.root.worldToLocal(hit.point.clone());
      localPt.x = -localPt.x;
      const worldMirror = this.root.localToWorld(localPt);
      this.cursorMirrorRing.position.copy(worldMirror).addScaledVector(normalWorld, 0.015);
      this.cursorMirrorRing.scale.setScalar(worldRadius);
      this.cursorMirrorRing.quaternion.copy(this.cursorRing.quaternion);
      this.cursorMirrorRing.visible = true;
    } else {
      this.cursorMirrorRing.visible = false;
    }
  }

  getStats() {
    const verts = this.cols * this.rows;
    const tris = (this.cols - 1) * (this.rows - 1) * 2;
    return {
      cols: this.cols,
      rows: this.rows,
      verts,
      tris,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
      lastStrokeMs: Number(this.lastStrokeMs.toFixed(2))
    };
  }

  buildLiveDepthCanvas() {
    return buildDepthCanvasFromHeight(this.heightField, this.cols, this.rows);
  }

  buildLiveNormalCanvas() {
    return buildNormalCanvasFromHeight(this.heightField, this.cols, this.rows, 3.2);
  }
}
