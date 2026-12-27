// AETERNA 3D SOVEREIGN STUDIO PRO v4.0 — Main WebGL2 Workbench Controller
// Zero Particles · Pro Studio Softbox PMREM · 3-Point Lighting · Live Raycast Sculpting · Offline Exports

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import { BOOK_CATALOG, I18N } from './i18n.js';
import { loadBookPackMaps, synthesizeCustomImageMaps } from './image_maps.js';
import { SculptReliefEngine } from './sculpt_engine.js';
import { NativeArsenalBridge } from './native_bridge.js';
import { CinemaFXController } from './fx_transforms.js';
import {
  buildSculptedGLB,
  buildSculptedOBJ,
  buildSculptedSTL,
  downloadSculptedGLB,
  downloadSculptedOBJ,
  downloadSculptedSTL,
  downloadHeightmapPNG,
  downloadNormalMapPNG,
  captureSnapshotPNG,
  TurntableRecorder
} from './exporters.js';

const LIGHTING_PRESETS = {
  luxury: {
    keyAz: 38, keyEl: 34, keyInt: 2.65, keyCol: '#fff2dc',
    rimInt: 1.95, rimCol: '#00d8ff',
    fillInt: 0.78, fillCol: '#c6d8ff',
    exposure: 1.12
  },
  gallery: {
    keyAz: 28, keyEl: 42, keyInt: 2.35, keyCol: '#ffffff',
    rimInt: 1.05, rimCol: '#e4eeff',
    fillInt: 1.05, fillCol: '#eef4ff',
    exposure: 1.08
  },
  dramatic: {
    keyAz: 62, keyEl: 22, keyInt: 3.15, keyCol: '#ffd9a0',
    rimInt: 2.65, rimCol: '#00f0ff',
    fillInt: 0.36, fillCol: '#6d84b8',
    exposure: 1.16
  },
  clay: {
    keyAz: 46, keyEl: 38, keyInt: 2.55, keyCol: '#fff6eb',
    rimInt: 1.35, rimCol: '#d9ecff',
    fillInt: 0.65, fillCol: '#b7c7e2',
    exposure: 1.04
  },
  crimson: {
    keyAz: -48, keyEl: 26, keyInt: 2.85, keyCol: '#ff7092',
    rimInt: 2.35, rimCol: '#f5c451',
    fillInt: 0.42, fillCol: '#566494',
    exposure: 1.14
  }
};

const BACKDROPS = {
  obsidian: { css: 'radial-gradient(circle at 50% 42%, #151d2e 0%, #07090f 72%)', clear: 0x07090f, alpha: 0 },
  black:    { css: '#000000', clear: 0x000000, alpha: 1 },
  gray:     { css: 'radial-gradient(circle at 50% 42%, #3a404d 0%, #20242c 76%)', clear: 0x20242c, alpha: 0 },
  warmgold: { css: 'radial-gradient(circle at 50% 42%, #292014 0%, #0c0905 74%)', clear: 0x0c0905, alpha: 0 },
  alpha:    { css: '', clear: 0x000000, alpha: 0 }
};

const CAMERA_PRESETS = {
  front: { pos: [0.0, 0.0, 5.95], target: [0, 0, 0] },
  hero:  { pos: [2.15, 0.34, 5.55], target: [0, 0, 0] },
  side:  { pos: [4.95, 0.18, 1.95], target: [0, 0, 0] },
  back:  { pos: [-2.65, 0.38, -5.05], target: [0, 0, 0] },
  top:   { pos: [0.0, 5.55, 1.95], target: [0, 0, 0] },
  reset: { pos: [2.15, 0.34, 5.55], target: [0, 0, 0] }
};

/**
 * Procedural Studio Softbox Environment (PMREM) — gives physical gold/chrome/clearcoat
 * realistic studio reflections with ZERO external HDRI files.
 */
function buildStudioEnvironment(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x0b0f18);

  const boxGeo = new THREE.PlaneGeometry(1, 1);
  const addSoftbox = (color, intensity, pos, rot, sx, sy) => {
    const c = new THREE.Color(color).multiplyScalar(intensity);
    const mat = new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide });
    const m = new THREE.Mesh(boxGeo, mat);
    m.position.set(pos[0], pos[1], pos[2]);
    m.rotation.set(rot[0], rot[1], rot[2]);
    m.scale.set(sx, sy, 1);
    envScene.add(m);
  };

  // Warm key softbox (top-right-front)
  addSoftbox(0xfff1d6, 3.6, [6, 5, 6], [0, -Math.PI / 4, 0], 7, 5);
  // Cool rim strip (back-left)
  addSoftbox(0x88e8ff, 3.0, [-7, 2.5, -4], [0, Math.PI / 3, 0], 5, 8);
  // Overhead diffused studio canopy
  addSoftbox(0xdbe8ff, 1.8, [0, 9, 0], [Math.PI / 2, 0, 0], 11, 11);
  // Subtle warm gold floor bounce
  addSoftbox(0x4a3b22, 1.0, [0, -7, 2], [-Math.PI / 2, 0, 0], 10, 10);

  const rt = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  return rt.texture;
}

class StudioApp {
  constructor() {
    this.lang = 'bg';
    this.mode = 'orbit'; // 'orbit' | 'sculpt'
    this.altOrbiting = false;
    this.isPointerDown = false;
    this.lastSculptUV = null;
    this.hudHidden = false;
    this.ready = false;
    this.currentSlug = null;

    this.autoOrbitLight = false;
    this.autoTurntable = false;
    this.lightState = { ...LIGHTING_PRESETS.luxury };

    // Smooth camera tween + zero-idle on-demand renderer state
    this.camAnim = null;
    this.rafId = null;
    this.idleSettleFrames = 8;
    this._lastTs = performance.now();
    this._fpsAcc = 0;
    this._fpsFrames = 0;

    this._initDOM();
    this._initThree();
    this._initLights();

    this.engine = new SculptReliefEngine(this.scene);
    this.recorder = new TurntableRecorder(this.canvas, (bytes) => {
      this._onRecordFinished(bytes);
    });
    this.nativeBridge = new NativeArsenalBridge(this);
    this.fx = new CinemaFXController(this);

    this._populateBookSelect();
    this._bindUI();
    this._bindViewportEvents();
    this._bindShortcuts();
    this._applyLanguage('bg');
    this.applyLightingPreset('luxury');
    this.applyBackdrop('obsidian');
    this.setCameraPreset('hero', true);

    // Expose verification & automation handle
    window.__STUDIO_API__ = this._buildPublicAPI();

    // Determine initial book from URL ?book=<slug>
    const params = new URLSearchParams(window.location.search);
    const reqSlug = params.get('book');
    const initial = BOOK_CATALOG.find((b) => b.slug === reqSlug) || BOOK_CATALOG[0];

    this.requestRender(8);
    this.loadBookBySlug(initial.slug);
  }

  _initDOM() {
    this.shell = document.getElementById('studio-shell');
    this.viewportWrap = document.getElementById('viewport-wrap');
    this.canvas = document.getElementById('gl-canvas');
    this.bookSelect = document.getElementById('book-select');
    this.fileInput = document.getElementById('custom-image-input');
    this.dropOverlay = document.getElementById('drop-overlay');
    this.toastEl = document.getElementById('toast');

    this.sbState = document.getElementById('sb-state');
    this.sbMesh = document.getElementById('sb-mesh');
    this.sbStroke = document.getElementById('sb-stroke');
    this.sbUndo = document.getElementById('sb-undo');
    this.sbFps = document.getElementById('sb-fps');
  }

  _initThree() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.scene = new THREE.Scene();
    this.scene.environment = buildStudioEnvironment(this.renderer);
    this.scene.environmentIntensity = 0.72;

    this.camera = new THREE.PerspectiveCamera(34, window.innerWidth / window.innerHeight, 0.1, 80);
    this.camera.position.set(2.15, 0.34, 5.55);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.minDistance = 1.4;
    this.controls.maxDistance = 14.0;
    this.controls.target.set(0, 0, 0);
    this.controls.update();
    this.controls.addEventListener('change', () => this.requestRender(14));
    this.controls.addEventListener('start', () => this.requestRender(24));

    this.raycaster = new THREE.Raycaster();
    this.pointerNdc = new THREE.Vector2();

    // Clean subtle studio pedestal contact shadow catcher (zero particles!)
    const shadowGeo = new THREE.CircleGeometry(3.2, 48);
    const shadowMat = new THREE.ShadowMaterial({ opacity: 0.28 });
    this.shadowDisc = new THREE.Mesh(shadowGeo, shadowMat);
    this.shadowDisc.rotation.x = -Math.PI / 2;
    this.shadowDisc.position.y = -1.62;
    this.shadowDisc.receiveShadow = true;
    this.scene.add(this.shadowDisc);

    window.addEventListener('resize', () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
      this.requestRender(4);
    });
  }

  _initLights() {
    this.keyLight = new THREE.DirectionalLight(0xfff2dc, 2.65);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(2048, 2048);
    this.keyLight.shadow.camera.near = 0.5;
    this.keyLight.shadow.camera.far = 16;
    const d = 3.2;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight(0x00d8ff, 1.95);
    this.rimLight.position.set(-4.2, 2.1, -3.6);
    this.scene.add(this.rimLight);

    this.fillLight = new THREE.DirectionalLight(0xc6d8ff, 0.78);
    this.fillLight.position.set(-3.4, -0.8, 3.2);
    this.scene.add(this.fillLight);

    this.hemiLight = new THREE.HemisphereLight(0xdbe8ff, 0x1a1d28, 0.45);
    this.scene.add(this.hemiLight);
  }

  _updateLightsFromState() {
    const azRad = (this.lightState.keyAz * Math.PI) / 180;
    const elRad = (this.lightState.keyEl * Math.PI) / 180;
    const dist = 5.8;
    this.keyLight.position.set(
      Math.sin(azRad) * Math.cos(elRad) * dist,
      Math.sin(elRad) * dist,
      Math.cos(azRad) * Math.cos(elRad) * dist
    );
    this.keyLight.intensity = this.lightState.keyInt;
    this.keyLight.color.set(this.lightState.keyCol);

    this.rimLight.intensity = this.lightState.rimInt;
    this.rimLight.color.set(this.lightState.rimCol);

    this.fillLight.intensity = this.lightState.fillInt;
    this.fillLight.color.set(this.lightState.fillCol);
    this.hemiLight.intensity = this.lightState.fillInt * 0.55;

    this.renderer.toneMappingExposure = this.lightState.exposure;
    this.requestRender(3);
  }

  applyLightingPreset(presetKey) {
    const p = LIGHTING_PRESETS[presetKey] || LIGHTING_PRESETS.luxury;
    this.lightState = { ...p };
    this._updateLightsFromState();

    // Sync right-panel sliders
    this._setSlider('sl-key-az', p.keyAz, '°');
    this._setSlider('sl-key-el', p.keyEl, '°');
    this._setSlider('sl-key-int', p.keyInt, '');
    this._setSlider('sl-rim-int', p.rimInt, '');
    this._setSlider('sl-fill-int', p.fillInt, '');
    this._setSlider('sl-exposure', p.exposure, '');

    const keyColEl = document.getElementById('col-key');
    const rimColEl = document.getElementById('col-rim');
    if (keyColEl) keyColEl.value = p.keyCol;
    if (rimColEl) rimColEl.value = p.rimCol;

    document.querySelectorAll('[data-light-preset]').forEach((b) => {
      b.classList.toggle('active', b.dataset.lightPreset === presetKey);
    });
  }

  applyBackdrop(bgKey) {
    const cfg = BACKDROPS[bgKey] || BACKDROPS.obsidian;
    this.viewportWrap.classList.toggle('bg-alpha', bgKey === 'alpha');
    this.viewportWrap.style.background = cfg.css;
    this.renderer.setClearColor(cfg.clear, cfg.alpha);
    const sel = document.getElementById('sel-backdrop');
    if (sel) sel.value = bgKey;
    this.requestRender(3);
  }

  setMode(mode) {
    this.mode = mode === 'sculpt' ? 'sculpt' : 'orbit';
    const isSculpt = this.mode === 'sculpt';
    this.controls.enabled = !isSculpt || this.altOrbiting;
    this.viewportWrap.classList.toggle('is-sculpt', isSculpt && !this.altOrbiting);
    if (!isSculpt) {
      this.engine.updateBrushCursor(null, false);
      this.requestRender(2);
    }

    const btnOrbit = document.getElementById('btn-mode-orbit');
    const btnSculpt = document.getElementById('btn-mode-sculpt');
    btnOrbit?.classList.toggle('active', !isSculpt);
    btnSculpt?.classList.toggle('active', isSculpt);
    btnSculpt?.classList.toggle('sculpt-active', isSculpt);
  }

  setCameraPreset(presetKey, instant = false) {
    const preset = CAMERA_PRESETS[presetKey] || CAMERA_PRESETS.hero;
    const toPos = new THREE.Vector3(...preset.pos);
    const toTarget = new THREE.Vector3(...preset.target);

    if (instant) {
      this.camera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      this.controls.update();
      this.camAnim = null;
      this.requestRender(4);
      return;
    }

    this.camAnim = {
      start: performance.now(),
      duration: 460,
      fromPos: this.camera.position.clone(),
      toPos,
      fromTarget: this.controls.target.clone(),
      toTarget
    };
    this.requestRender(40);
  }

  async loadBookBySlug(slug) {
    const meta = BOOK_CATALOG.find((b) => b.slug === slug) || BOOK_CATALOG[0];
    this.ready = false;
    this._setStatus(I18N[this.lang].statusLoading, true);
    try {
      const maps = await loadBookPackMaps(meta);
      this.engine.loadAssetBundle(maps, meta);
      this.currentSlug = meta.slug;
      this.bookSelect.value = meta.slug;

      // Update URL cleanly without reloading
      const u = new URL(window.location.href);
      u.searchParams.set('book', meta.slug);
      window.history.replaceState({}, '', u.toString());

      this.engine.updatePBR(this.engine.pbrParams);
      this.fx.onBookLoaded();
      this._refreshStats();
      this.ready = true;
      this.requestRender(6);
      this._setStatus(I18N[this.lang].statusReady, false);
      this._toast(`${meta.titleBg}`);
    } catch (err) {
      console.error(err);
      this._setStatus('LOAD ERROR', true);
      this._toast(String(err.message || err));
    }
  }

  async loadCustomImageFile(file) {
    if (!file) return;
    this.ready = false;
    this._setStatus(I18N[this.lang].statusSynth, true);
    try {
      const maps = await synthesizeCustomImageMaps(file, file.name);
      this.engine.loadAssetBundle(maps, {
        slug: maps.slug,
        spineText: maps.slug.toUpperCase().slice(0, 28),
        accent: '#00e5ff',
        spineColor: '#0e1420',
        backColor: '#0a0f18'
      });
      this.currentSlug = maps.slug;
      this.engine.updatePBR(this.engine.pbrParams);
      this.fx.onBookLoaded();
      this._refreshStats();
      this.ready = true;
      this.requestRender(6);
      this._setStatus(I18N[this.lang].statusReady, false);
      this._toast(`M37 LIVE SYNTH: ${file.name}`);
    } catch (err) {
      console.error(err);
      this._setStatus('SYNTH ERROR', true);
    }
  }

  _populateBookSelect() {
    this.bookSelect.innerHTML = BOOK_CATALOG.map((b) =>
      `<option value="${b.slug}">${this.lang === 'bg' ? b.titleBg : b.titleEn}</option>`
    ).join('');
    if (this.currentSlug) this.bookSelect.value = this.currentSlug;
  }

  _applyLanguage(lang) {
    this.lang = lang === 'en' ? 'en' : 'bg';
    const dict = I18N[this.lang];
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.dataset.i18n;
      if (dict[k] !== undefined) el.textContent = dict[k];
    });
    const prev = this.bookSelect.value;
    this._populateBookSelect();
    if (prev) this.bookSelect.value = prev;

    document.getElementById('btn-lang-bg')?.classList.toggle('active', this.lang === 'bg');
    document.getElementById('btn-lang-en')?.classList.toggle('active', this.lang === 'en');
    if (this.ready) this._setStatus(dict.statusReady, false);
  }

  _setSlider(id, val, suffix = '') {
    const el = document.getElementById(id);
    if (el) el.value = String(val);
    const lbl = document.getElementById(`${id}-val`);
    if (lbl) lbl.textContent = `${Number(val).toFixed(suffix === '°' ? 0 : 2)}${suffix}`;
  }

  _bindUI() {
    // Topbar controls
    this.bookSelect.addEventListener('change', () => {
      this.loadBookBySlug(this.bookSelect.value);
    });

    document.getElementById('btn-upload-img').addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => {
      if (this.fileInput.files?.[0]) {
        this.loadCustomImageFile(this.fileInput.files[0]);
        this.fileInput.value = '';
      }
    });

    document.getElementById('btn-mode-orbit').addEventListener('click', () => this.setMode('orbit'));
    document.getElementById('btn-mode-sculpt').addEventListener('click', () => this.setMode('sculpt'));
    document.getElementById('btn-lang-bg').addEventListener('click', () => this._applyLanguage('bg'));
    document.getElementById('btn-lang-en').addEventListener('click', () => this._applyLanguage('en'));
    document.getElementById('btn-hud-toggle').addEventListener('click', () => this.toggleHUD());
    document.getElementById('hud-restore-pill').addEventListener('click', () => this.toggleHUD());

    // Brush selection
    document.querySelectorAll('[data-brush]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.brush.type = btn.dataset.brush;
        document.querySelectorAll('[data-brush]').forEach((b) => b.classList.toggle('active', b === btn));
        this.setMode('sculpt');
      });
    });

    // Brush sliders
    this._bindRange('sl-brush-radius', (v) => { this.engine.brush.radius = v; }, '');
    this._bindRange('sl-brush-strength', (v) => { this.engine.brush.strength = v; }, '');
    this._bindRange('sl-brush-hardness', (v) => { this.engine.brush.hardness = v; }, '');

    document.getElementById('chk-mirror-x').addEventListener('change', (e) => {
      this.engine.brush.mirrorX = e.target.checked;
    });

    document.getElementById('btn-undo').addEventListener('click', () => {
      if (this.engine.undo()) this._refreshStats();
    });
    document.getElementById('btn-redo').addEventListener('click', () => {
      if (this.engine.redo()) this._refreshStats();
    });
    document.getElementById('btn-edge-smooth').addEventListener('click', () => {
      this.engine.edgePreservingSmoothPass();
      this._refreshStats();
      this._toast('Edge-Preserving Smooth Pass Applied');
    });
    document.getElementById('btn-reset-sculpt').addEventListener('click', () => {
      this.engine.resetSculpt();
      this._refreshStats();
      this._toast('Sculpt Reset to M37 Master');
    });

    // Geometry controls
    document.getElementById('sel-form').addEventListener('change', (e) => {
      this.engine.params.form = e.target.value;
      this.engine.updateGeometryFull();
      this.engine.updateBookShell();
      this._refreshStats();
    });

    document.getElementById('sel-subdiv').addEventListener('change', (e) => {
      this.engine.rebuildGrid(e.target.value, false);
      this._refreshStats();
      this._toast(`Mesh: ${this.engine.cols} × ${this.engine.rows}`);
    });

    this._bindRange('sl-relief-depth', (v) => {
      this.engine.params.reliefDepth = v;
      this.engine.updateGeometryFull();
    });
    this._bindRange('sl-depth-contrast', (v) => {
      this.engine.params.depthContrast = v;
      this.engine.updateGeometryFull();
    });
    this._bindRange('sl-depth-floor', (v) => {
      this.engine.params.depthFloor = v;
      this.engine.updateGeometryFull();
    });
    document.getElementById('chk-invert-relief').addEventListener('change', (e) => {
      this.engine.params.invertRelief = e.target.checked;
      this.engine.updateGeometryFull();
    });
    this._bindRange('sl-book-thick', (v) => {
      this.engine.params.bookThickness = v;
      this.engine.updateBookShell();
      this.engine.updateGeometryFull();
    });
    this._bindRange('sl-normal-scale', (v) => {
      this.engine.params.normalScale = v;
      this.engine.updatePBR({});
    });
    this._bindRange('sl-ao-int', (v) => {
      this.engine.params.aoIntensity = v;
      this.engine.updatePBR({});
    });

    // 1-Click Cinema Transformations & Optical Boosters
    document.querySelectorAll('[data-fx-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.fxPreset;
        this.fx.applyPreset(id);
        this._toast(`FX: ${btn.textContent.trim()}`);
      });
    });

    document.querySelectorAll('[data-fx-boost]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.fxBoost;
        this.fx.toggleBooster(key);
        this._toast(`${btn.textContent.trim()}: ${this.fx.boosters[key] ? 'ON' : 'OFF'}`);
      });
    });

    document.getElementById('btn-fx-sharpen')?.addEventListener('click', () => {
      this.fx.applyMicroSharpenBoost();
      this._toast('Micro-Detail Relief Boost Applied (Ctrl+Z to undo)');
    });

    document.getElementById('btn-fx-reset')?.addEventListener('click', () => {
      this.fx.resetAll(false);
    });

    // Viewport & PBR controls
    document.getElementById('sel-shader-mode').addEventListener('change', (e) => {
      this.engine.applyShaderMode(e.target.value);
    });
    document.getElementById('sel-backdrop').addEventListener('change', (e) => {
      this.applyBackdrop(e.target.value);
    });

    this._bindRange('sl-metalness', (v) => this.engine.updatePBR({ metalness: v }));
    this._bindRange('sl-roughness', (v) => this.engine.updatePBR({ roughness: v }));
    this._bindRange('sl-clearcoat', (v) => this.engine.updatePBR({ clearcoat: v }));
    this._bindRange('sl-gold-tint', (v) => this.engine.updatePBR({ goldTint: v }));
    this._bindRange('sl-exposure', (v) => {
      this.lightState.exposure = v;
      this.renderer.toneMappingExposure = v;
    });
    this._bindRange('sl-emissive', (v) => this.engine.updatePBR({ emissiveLift: v }));

    // Lighting presets & controls
    document.querySelectorAll('[data-light-preset]').forEach((btn) => {
      btn.addEventListener('click', () => this.applyLightingPreset(btn.dataset.lightPreset));
    });

    this._bindRange('sl-key-az', (v) => { this.lightState.keyAz = v; this._updateLightsFromState(); }, '°');
    this._bindRange('sl-key-el', (v) => { this.lightState.keyEl = v; this._updateLightsFromState(); }, '°');
    this._bindRange('sl-key-int', (v) => { this.lightState.keyInt = v; this._updateLightsFromState(); });
    this._bindRange('sl-rim-int', (v) => { this.lightState.rimInt = v; this._updateLightsFromState(); });
    this._bindRange('sl-fill-int', (v) => { this.lightState.fillInt = v; this._updateLightsFromState(); });

    document.getElementById('col-key').addEventListener('input', (e) => {
      this.lightState.keyCol = e.target.value;
      this._updateLightsFromState();
    });
    document.getElementById('col-rim').addEventListener('input', (e) => {
      this.lightState.rimCol = e.target.value;
      this._updateLightsFromState();
    });

    document.getElementById('chk-orbit-light').addEventListener('change', (e) => {
      this.autoOrbitLight = e.target.checked;
      if (this.autoOrbitLight) this.requestRender(4);
    });
    document.getElementById('chk-turntable').addEventListener('change', (e) => {
      this.autoTurntable = e.target.checked;
      if (this.autoTurntable) this.requestRender(4);
    });

    // Camera presets
    document.querySelectorAll('[data-cam]').forEach((btn) => {
      btn.addEventListener('click', () => this.setCameraPreset(btn.dataset.cam));
    });

    // Export buttons
    document.getElementById('btn-exp-glb').addEventListener('click', () => {
      this._setStatus(I18N[this.lang].statusExporting, true);
      setTimeout(() => {
        const bytes = downloadSculptedGLB(this.engine);
        this._setStatus(I18N[this.lang].statusReady, false);
        this._toast(`GLB Exported (${(bytes / 1048576).toFixed(2)} MB)`);
      }, 20);
    });
    document.getElementById('btn-exp-obj').addEventListener('click', () => {
      this._setStatus(I18N[this.lang].statusExporting, true);
      setTimeout(() => {
        const bytes = downloadSculptedOBJ(this.engine);
        this._setStatus(I18N[this.lang].statusReady, false);
        this._toast(`OBJ Exported (${(bytes / 1048576).toFixed(2)} MB)`);
      }, 20);
    });
    document.getElementById('btn-exp-stl').addEventListener('click', () => {
      this._setStatus(I18N[this.lang].statusExporting, true);
      setTimeout(() => {
        const res = downloadSculptedSTL(this.engine);
        this._setStatus(I18N[this.lang].statusReady, false);
        this._toast(`Watertight STL (${res.triCount.toLocaleString()} tris · ${(res.byteLength / 1048576).toFixed(2)} MB)`);
      }, 20);
    });
    document.getElementById('btn-exp-depth').addEventListener('click', () => {
      downloadHeightmapPNG(this.engine);
      this._toast('Live Sculpted Depth.png Exported');
    });
    document.getElementById('btn-exp-normal').addEventListener('click', () => {
      downloadNormalMapPNG(this.engine);
      this._toast('Live Sculpted Normal.png Exported');
    });
    document.getElementById('btn-snap-4k').addEventListener('click', () => {
      const slug = this.currentSlug || 'aeterna';
      captureSnapshotPNG(this.renderer, this.scene, this.camera, 3840, 2160, `${slug}_4K.png`, [this.engine.cursorRing, this.engine.cursorMirrorRing]);
      this._toast('4K PNG (3840×2160) Saved');
    });
    document.getElementById('btn-snap-1080').addEventListener('click', () => {
      const slug = this.currentSlug || 'aeterna';
      captureSnapshotPNG(this.renderer, this.scene, this.camera, 1920, 1080, `${slug}_1080p.png`, [this.engine.cursorRing, this.engine.cursorMirrorRing]);
      this._toast('FHD PNG (1920×1080) Saved');
    });
    // Geometry & viewport select/checkbox renders
    ['sel-form', 'sel-subdiv', 'chk-invert-relief', 'sel-shader-mode'].forEach((id) => {
      document.getElementById(id)?.addEventListener('change', () => this.requestRender(4));
    });
    ['btn-undo', 'btn-redo', 'btn-edge-smooth', 'btn-reset-sculpt'].forEach((id) => {
      document.getElementById(id)?.addEventListener('click', () => this.requestRender(4));
    });
    document.getElementById('btn-rec-video').addEventListener('click', () => {
      this._toggleVideoRecord();
    });
  }

  _bindRange(id, onVal, suffix = '') {
    const el = document.getElementById(id);
    const valEl = document.getElementById(`${id}-val`);
    if (!el) return;
    const sync = () => {
      const v = parseFloat(el.value);
      if (valEl) valEl.textContent = `${v.toFixed(suffix === '°' ? 0 : 2)}${suffix}`;
      onVal(v);
      this.requestRender(3);
    };
    el.addEventListener('input', sync);
  }

  _bindViewportEvents() {
    const getHit = (ev) => {
      const rect = this.canvas.getBoundingClientRect();
      this.pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      this.pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointerNdc, this.camera);
      const hits = this.raycaster.intersectObject(this.engine.reliefMesh, false);
      return hits.length > 0 ? hits[0] : null;
    };

    this.canvas.addEventListener('pointerdown', (ev) => {
      if (this.mode !== 'sculpt' || this.altOrbiting || ev.altKey || ev.button !== 0) {
        this.viewportWrap.classList.add('is-orbiting');
        return;
      }
      const hit = getHit(ev);
      if (!hit || !hit.uv) return;
      this.isPointerDown = true;
      this.canvas.setPointerCapture(ev.pointerId);
      this.engine.beginStroke(hit.uv.x, hit.uv.y);
      this.engine.applyBrushAtUV(hit.uv.x, hit.uv.y);
      this.lastSculptUV = hit.uv.clone();
      this.engine.updateBrushCursor(hit, true);
      this._refreshStats();
      this.requestRender(4);
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (this.mode !== 'sculpt' || this.altOrbiting || ev.altKey) {
        this.engine.updateBrushCursor(null, false);
        return;
      }
      const hit = getHit(ev);
      this.engine.updateBrushCursor(hit, Boolean(hit));
      this.requestRender(2);
      if (!this.isPointerDown || !hit || !hit.uv) return;

      // Interpolate brush dabs smoothly along fast strokes
      const cur = hit.uv;
      if (this.lastSculptUV) {
        const dist = cur.distanceTo(this.lastSculptUV);
        const step = Math.max(0.008, this.engine.brush.radius * 0.25);
        const steps = Math.min(12, Math.max(1, Math.ceil(dist / step)));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const u = this.lastSculptUV.x + (cur.x - this.lastSculptUV.x) * t;
          const v = this.lastSculptUV.y + (cur.y - this.lastSculptUV.y) * t;
          this.engine.applyBrushAtUV(u, v);
        }
      } else {
        this.engine.applyBrushAtUV(cur.x, cur.y);
      }
      this.lastSculptUV = cur.clone();
      this._refreshStats();
    });

    const endStroke = () => {
      this.isPointerDown = false;
      this.lastSculptUV = null;
      this.viewportWrap.classList.remove('is-orbiting');
    };
    this.canvas.addEventListener('pointerup', endStroke);
    this.canvas.addEventListener('pointercancel', endStroke);
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.isPointerDown) {
        this.engine.updateBrushCursor(null, false);
        this.requestRender(2);
      }
    });

    // Drag & Drop any custom image onto the viewport
    let dragCounter = 0;
    window.addEventListener('dragenter', (ev) => {
      ev.preventDefault();
      dragCounter++;
      this.dropOverlay.classList.add('active');
    });
    window.addEventListener('dragover', (ev) => ev.preventDefault());
    window.addEventListener('dragleave', (ev) => {
      ev.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) this.dropOverlay.classList.remove('active');
    });
    window.addEventListener('drop', (ev) => {
      ev.preventDefault();
      dragCounter = 0;
      this.dropOverlay.classList.remove('active');
      const file = ev.dataTransfer?.files?.[0];
      if (file && file.type.startsWith('image/')) {
        this.loadCustomImageFile(file);
      }
    });
  }

  _bindShortcuts() {
    window.addEventListener('keydown', (ev) => {
      if (ev.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(ev.target.tagName)) return;

      if (ev.key === 'Alt' && this.mode === 'sculpt') {
        this.altOrbiting = true;
        this.controls.enabled = true;
        this.viewportWrap.classList.remove('is-sculpt');
        this.engine.updateBrushCursor(null, false);
        return;
      }

      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
        ev.preventDefault();
        if (ev.shiftKey) {
          if (this.engine.redo()) { this._refreshStats(); this.requestRender(3); }
        } else {
          if (this.engine.undo()) { this._refreshStats(); this.requestRender(3); }
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') {
        ev.preventDefault();
        if (this.engine.redo()) { this._refreshStats(); this.requestRender(3); }
        return;
      }

      const k = ev.key.toLowerCase();
      if (k === 'v') this.setMode('orbit');
      else if (k === 'b') this.setMode('sculpt');
      else if (k === 'h') this.toggleHUD();
      else if (k === '1') this.setCameraPreset('front');
      else if (k === '2') this.setCameraPreset('hero');
      else if (k === '3') this.setCameraPreset('side');
      else if (k === '4') this.setCameraPreset('back');
      else if (k === '5') this.setCameraPreset('top');
      else if (k === 'r') this.setCameraPreset('reset');
      else if (k === '[') {
        this.engine.brush.radius = Math.max(0.03, this.engine.brush.radius - 0.02);
        this._setSlider('sl-brush-radius', this.engine.brush.radius);
      } else if (k === ']') {
        this.engine.brush.radius = Math.min(0.32, this.engine.brush.radius + 0.02);
        this._setSlider('sl-brush-radius', this.engine.brush.radius);
      }
    });

    window.addEventListener('keyup', (ev) => {
      if (ev.key === 'Alt' && this.altOrbiting) {
        this.altOrbiting = false;
        if (this.mode === 'sculpt') {
          this.controls.enabled = false;
          this.viewportWrap.classList.add('is-sculpt');
        }
      }
    });
  }

  toggleHUD() {
    this.hudHidden = !this.hudHidden;
    this.shell.classList.toggle('hud-hidden', this.hudHidden);
  }

  _toggleVideoRecord() {
    const btn = document.getElementById('btn-rec-video');
    if (this.recorder.active) {
      this.recorder.stop();
      return;
    }
    try {
      this.engine.updateBrushCursor(null, false);
      this._preRecTurntable = this.autoTurntable;
      this.autoTurntable = true;
      this.recorder.start(this.currentSlug || 'aeterna_book', 6000);
      this.requestRender(4);
      btn.classList.add('recording');
      btn.textContent = I18N[this.lang].btnRecStop;
      this._setStatus(I18N[this.lang].statusRecording, true);
    } catch (err) {
      this._toast(String(err.message || err));
    }
  }

  _onRecordFinished(bytes) {
    const btn = document.getElementById('btn-rec-video');
    btn.classList.remove('recording');
    btn.textContent = I18N[this.lang].btnRecStart;
    this.autoTurntable = Boolean(this._preRecTurntable);
    this._setStatus(I18N[this.lang].statusReady, false);
    this._toast(`60 FPS Video Saved (${(bytes / 1048576).toFixed(2)} MB)`);
  }

  _setStatus(text, busy = false) {
    if (!this.sbState) return;
    this.sbState.textContent = text;
    this.sbState.classList.toggle('busy', busy);
  }

  _refreshStats() {
    const st = this.engine.getStats();
    if (this.sbMesh) {
      this.sbMesh.textContent = `${st.cols}×${st.rows} (${st.verts.toLocaleString()}v / ${st.tris.toLocaleString()}t)`;
    }
    if (this.sbStroke) {
      this.sbStroke.textContent = `${st.lastStrokeMs.toFixed(1)} ms`;
    }
    if (this.sbUndo) {
      this.sbUndo.textContent = `${st.undoDepth}/${this.engine.maxHistory}`;
    }
  }

  _toast(msg) {
    if (!this.toastEl) return;
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.toastEl.classList.remove('show');
    }, 2400);
  }

  requestRender(settleFrames = 4) {
    this.idleSettleFrames = Math.max(this.idleSettleFrames, settleFrames);
    if (this.rafId === null) {
      this._lastTs = performance.now();
      this._fpsAcc = 0;
      this._fpsFrames = 0;
      this.rafId = requestAnimationFrame((now) => this._tick(now));
    }
  }

  _tick(now) {
    this.rafId = null;
    const dt = Math.min(0.05, Math.max(0.001, (now - this._lastTs) / 1000));
    this._lastTs = now;

    // Smooth camera transition
    if (this.camAnim) {
      const t = Math.min(1, (now - this.camAnim.start) / this.camAnim.duration);
      const ease = 1 - Math.pow(1 - t, 3);
      this.camera.position.lerpVectors(this.camAnim.fromPos, this.camAnim.toPos, ease);
      this.controls.target.lerpVectors(this.camAnim.fromTarget, this.camAnim.toTarget, ease);
      if (t >= 1) this.camAnim = null;
    }

    if (this.autoOrbitLight) {
      this.lightState.keyAz = (this.lightState.keyAz + dt * 42) % 360;
      const azRad = (this.lightState.keyAz * Math.PI) / 180;
      const elRad = (this.lightState.keyEl * Math.PI) / 180;
      const dist = 5.8;
      this.keyLight.position.set(
        Math.sin(azRad) * Math.cos(elRad) * dist,
        Math.sin(elRad) * dist,
        Math.cos(azRad) * Math.cos(elRad) * dist
      );
    }

    if (this.autoTurntable) {
      this.engine.root.rotation.y += dt * (Math.PI * 2 / 6.0);
      if (this.recorder.active && (now - this.recorder.startTime) >= this.recorder.durationMs) {
        this.recorder.stop();
      }
    }

    const dampingActive = this.controls.update();
    this.renderer.render(this.scene, this.camera);

    this._fpsAcc += dt;
    this._fpsFrames++;
    if (this._fpsAcc >= 0.45) {
      if (this.sbFps) this.sbFps.textContent = `${Math.round(this._fpsFrames / this._fpsAcc)} FPS`;
      this._fpsAcc = 0;
      this._fpsFrames = 0;
    }

    const continuous = Boolean(this.camAnim || this.autoOrbitLight || this.autoTurntable || this.recorder.active || this.isPointerDown || dampingActive);
    if (continuous) {
      this.idleSettleFrames = Math.max(this.idleSettleFrames, 2);
      this.rafId = requestAnimationFrame((t) => this._tick(t));
    } else if (this.idleSettleFrames > 1) {
      this.idleSettleFrames--;
      this.rafId = requestAnimationFrame((t) => this._tick(t));
    } else {
      // Zero-idle sleep: 0.0% GPU / 0.0% CPU until next user interaction
      this.idleSettleFrames = 0;
      if (this.sbFps) this.sbFps.textContent = 'IDLE · 0% GPU';
    }
  }

  _buildPublicAPI() {
    return {
      get ready() { return app.ready; },
      get slug() { return app.currentSlug; },
      get stats() { return app.engine.getStats(); },
      loadBook: (slug) => app.loadBookBySlug(slug),
      setMode: (m) => app.setMode(m),
      setShaderMode: (m) => {
        const sel = document.getElementById('sel-shader-mode');
        if (sel) sel.value = m;
        app.engine.applyShaderMode(m);
        app.requestRender(3);
      },
      setCameraPreset: (p, instant = true) => app.setCameraPreset(p, instant),
      setLightingPreset: (p) => app.applyLightingPreset(p),
      sculptStroke: (u, v, type = 'raise', dabs = 4) => {
        app.engine.beginStroke(u, v);
        for (let i = 0; i < dabs; i++) app.engine.applyBrushAtUV(u, v, type);
        app._refreshStats();
        app.requestRender(3);
      },
      resetSculpt: () => {
        app.engine.resetSculpt();
        app._refreshStats();
        app.requestRender(3);
      },
      get idleGpuSleeping() { return app.rafId === null; },
      get nativeOnline() { return app.nativeBridge.online; },
      applyFxPreset: (id) => app.fx.applyPreset(id),
      toggleFxBooster: (k) => app.fx.toggleBooster(k),
      applyMicroSharpen: () => app.fx.applyMicroSharpenBoost(),
      resetFx: () => app.fx.resetAll(true),
      runSelfTest: () => {
        const eng = app.engine;
        const st = eng.getStats();
        const centerIdx = Math.floor(eng.rows / 2) * eng.cols + Math.floor(eng.cols / 2);
        const zBefore = eng.reliefGeom.attributes.position.array[centerIdx * 3 + 2];

        // 1. Test live Sculpt Raise brush
        eng.beginStroke(0.5, 0.5);
        for (let i = 0; i < 6; i++) eng.applyBrushAtUV(0.5, 0.5, 'raise');
        const zAfter = eng.reliefGeom.attributes.position.array[centerIdx * 3 + 2];
        const deltaZ = Number((zAfter - zBefore).toFixed(5));

        // 2. Test Clay Sculpt mode switch
        eng.applyShaderMode('clay');
        const clayActive = eng.reliefMesh.material === eng.clayMat;

        // 3. Test Binary GLB builder (glTF 2.0 magic 0x46546C67 & exact byte length)
        const glb = buildSculptedGLB(eng);
        const dvGlb = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
        const glbMagic = dvGlb.getUint32(0, true);
        const glbVersion = dvGlb.getUint32(4, true);
        const glbLen = dvGlb.getUint32(8, true);

        // 4. Test Watertight Binary STL builder (84 + 50 * triCount)
        const stl = buildSculptedSTL(eng);
        const dvStl = new DataView(stl.bytes.buffer);
        const stlTriHeader = dvStl.getUint32(80, true);
        const stlExpectedBytes = 84 + 50 * stlTriHeader;

        // 5. Test OBJ builder
        const objStr = buildSculptedOBJ(eng);
        const objOk = objStr.includes('\nv ') && objStr.includes('\nvn ') && objStr.includes('\nf ');

        // 6. Restore clean state (Undo sculpt + PBR mode)
        eng.undo();
        eng.applyShaderMode('pbr');
        app._refreshStats();

        return {
          pass: (
            app.ready &&
            eng.hardcoverGroup.visible === true &&
            deltaZ > 0 &&
            clayActive &&
            glbMagic === 0x46546C67 &&
            glbVersion === 2 &&
            glbLen === glb.byteLength &&
            stl.byteLength === stlExpectedBytes &&
            stlTriHeader === stl.triCount &&
            objOk
          ),
          slug: app.currentSlug,
          form: eng.params.form,
          hardcoverVisible: eng.hardcoverGroup.visible,
          verts: st.verts,
          tris: st.tris,
          deltaZ,
          clayActive,
          glbMagicHex: '0x' + glbMagic.toString(16).toUpperCase(),
          glbVersion,
          glbBytes: glb.byteLength,
          glbLenMatch: glbLen === glb.byteLength,
          stlTriCount: stlTriHeader,
          stlBytes: stl.byteLength,
          stlExactMatch: stl.byteLength === stlExpectedBytes,
          objOk,
          particlesCount: 0
        };
      }
    };
  }
}

const app = new StudioApp();
