// AETERNA 3D SOVEREIGN STUDIO PRO v4.0 — Native Rust/CUDA Arsenal Bridge
// Connects seamlessly to bin/aeterna-3d-studio-server.exe when running locally (0% idle polling)
// Falls back cleanly to Web Standalone Mode on GitHub Pages with zero console noise.

import { BOOK_CATALOG } from './i18n.js';

export class NativeArsenalBridge {
  constructor(app) {
    this.app = app;
    this.online = false;
    this.busy = false;
    this.tools = [];
    this.pollTimer = null;

    this.badgeEl = document.getElementById('native-badge');
    this.toolsRowEl = document.getElementById('native-tools-pills');
    this.onlineWrap = document.getElementById('native-online-controls');
    this.offlineWrap = document.getElementById('native-offline-note');
    this.jobBox = document.getElementById('native-job-box');
    this.jobStateEl = document.getElementById('native-job-state');
    this.jobLogEl = document.getElementById('native-job-log');
    this.jobLinkEl = document.getElementById('native-job-link');
    this.cancelBtn = document.getElementById('btn-native-cancel');
    this.outputsListEl = document.getElementById('native-outputs-list');

    this._bindControls();
    this.probeHealth();
  }

  _bindControls() {
    document.getElementById('btn-run-reel')?.addEventListener('click', () => {
      const scene = document.getElementById('sel-reel-scene')?.value || 'book-hero';
      const preset = document.getElementById('sel-reel-preset')?.value || 'reels';
      const seconds = parseInt(document.getElementById('sel-reel-sec')?.value || '8', 10);
      const book = BOOK_CATALOG.find((b) => b.slug === this.app.currentSlug);
      const payload = {
        action: 'reel_render',
        scene,
        lang: book ? book.lang : this.app.lang,
        preset,
        seconds
      };
      if (book) {
        payload.front = `${book.slug}/${book.slug}.${book.coverExt}`;
      }
      this.runAction(payload);
    });

    document.getElementById('btn-run-logo')?.addEventListener('click', () => {
      const text = (document.getElementById('inp-logo-text')?.value || 'AETERNA').trim() || 'AETERNA';
      this.runAction({ action: 'organic_logo', text, size: 120 });
    });

    document.getElementById('btn-run-glb')?.addEventListener('click', () => {
      const variant = document.getElementById('sel-native-glb')?.value || 'full-hero';
      this.runAction({ action: 'model_glb', variant });
    });

    document.getElementById('btn-run-m37')?.addEventListener('click', () => {
      const book = BOOK_CATALOG.find((b) => b.slug === this.app.currentSlug);
      if (!book) {
        this.app._toast('Select a book pack for native M37 AVX-512 reprocess');
        return;
      }
      this.runAction({
        action: 'm37_reprocess',
        input: `${book.slug}/${book.slug}.${book.coverExt}`,
        depth_scale: Math.max(0.2, this.app.engine.params.reliefDepth * 6.0),
        normal_scale: Math.max(0.5, this.app.engine.params.normalScale)
      });
    });

    this.cancelBtn?.addEventListener('click', () => {
      this.cancelJob();
    });

    document.getElementById('btn-copy-local-cmd')?.addEventListener('click', () => {
      const cmd = '.\\bin\\aeterna-3d-studio-server.exe --port 8737';
      navigator.clipboard?.writeText(cmd).catch(() => {});
      this.app._toast('Copied: ' + cmd);
    });
  }

  async probeHealth() {
    // Auto-probe only on canonical local Rust daemon port (8737) or ?native=1 to guarantee zero 404s on static hosts/GitHub Pages
    const host = window.location.hostname;
    const port = window.location.port;
    const params = new URLSearchParams(window.location.search);
    const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    const shouldProbe = isLocalHost && (port === '8737' || params.get('native') === '1');
    if (!shouldProbe) {
      this._setOfflineUI();
      return;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    try {
      const res = await fetch('/api/health', { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (!res.ok) throw new Error('offline');
      const data = await res.json();
      if (data && data.status === 'ok') {
        this.online = true;
        this.busy = Boolean(data.busy);
        this.tools = Array.isArray(data.tools) ? data.tools : [];
        this._setOnlineUI();
        this.refreshOutputs();
        if (this.busy) this._startPolling();
        return;
      }
    } catch {
      clearTimeout(timer);
    }
    this._setOfflineUI();
  }

  _setOnlineUI() {
    const readyCount = this.tools.filter((t) => t.available).length;
    if (this.badgeEl) {
      this.badgeEl.textContent = `RUST DAEMON · ${readyCount}/${this.tools.length} GPU READY`;
      this.badgeEl.classList.add('online');
      this.badgeEl.classList.remove('standalone');
    }
    if (this.toolsRowEl) {
      const shortLabels = {
        m82_reel_forge: 'M82 CUDA',
        m37_3d_studio: 'M37 AVX512',
        m82_choreographer: 'MOJO AOT',
        cad_8k: '8K CAD',
        ram_verifier: 'RAM VERIFY',
        voice_forge: 'VOICE DSP'
      };
      this.toolsRowEl.innerHTML = this.tools
        .map((t) => `<span class="tool-chip ${t.available ? 'ok' : 'off'}" title="${t.name}">${shortLabels[t.id] || t.id}</span>`)
        .join('');
    }
    if (this.onlineWrap) this.onlineWrap.hidden = false;
    if (this.offlineWrap) this.offlineWrap.hidden = true;
  }

  _setOfflineUI() {
    this.online = false;
    if (this.badgeEl) {
      this.badgeEl.textContent = 'WEB STANDALONE · 0% IDLE GPU';
      this.badgeEl.classList.remove('online');
      this.badgeEl.classList.add('standalone');
    }
    if (this.onlineWrap) this.onlineWrap.hidden = true;
    if (this.offlineWrap) this.offlineWrap.hidden = false;
  }

  async runAction(payload) {
    if (!this.online) return;
    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        this.app._toast(data.error || `HTTP ${res.status}`);
        return;
      }
      this.busy = true;
      if (this.jobBox) this.jobBox.hidden = false;
      if (this.jobLinkEl) this.jobLinkEl.hidden = true;
      this.app._toast(`RTX 4050 / Rust Job #${data.job_id}: ${payload.action}`);
      this._startPolling();
    } catch (err) {
      this.app._toast(`Bridge error: ${err.message || err}`);
    }
  }

  async cancelJob() {
    if (!this.online) return;
    try {
      await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' })
      });
      this.app._toast('Native job cancel requested');
      await this._pollOnce();
    } catch {
      // ignore
    }
  }

  _startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this._pollOnce();
    this.pollTimer = setInterval(() => this._pollOnce(), 800);
  }

  async _pollOnce() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) return;
      const st = await res.json();
      this.busy = Boolean(st.busy);
      if (this.jobBox) this.jobBox.hidden = false;
      if (this.jobStateEl) {
        const secs = (Number(st.elapsed_ms || 0) / 1000).toFixed(1);
        this.jobStateEl.textContent = `${(st.status || 'idle').toUpperCase()} · ${st.tool || ''} (${secs}s)`;
        this.jobStateEl.className = `native-job-state st-${st.status || 'idle'}`;
      }
      if (this.cancelBtn) this.cancelBtn.hidden = !this.busy;
      if (this.jobLogEl && Array.isArray(st.log_tail)) {
        this.jobLogEl.textContent = st.log_tail.slice(-5).join('\n');
      }
      if (!this.busy) {
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
        if (st.status === 'done' && st.output_url && this.jobLinkEl) {
          this.jobLinkEl.href = st.output_url;
          this.jobLinkEl.textContent = `↗ ${st.output_url.split('/').pop()}`;
          this.jobLinkEl.hidden = false;
        }
        this.refreshOutputs();
      }
    } catch {
      // stop polling on disconnect
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    }
  }

  async refreshOutputs() {
    if (!this.online || !this.outputsListEl) return;
    try {
      const res = await fetch('/api/outputs', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const files = Array.isArray(data.files) ? data.files.slice(0, 6) : [];
      if (files.length === 0) {
        this.outputsListEl.innerHTML = '<div class="micro-hint">No native exports yet.</div>';
        return;
      }
      this.outputsListEl.innerHTML = files
        .map((f) => {
          const kb = f.size_bytes >= 1048576
            ? `${(f.size_bytes / 1048576).toFixed(1)} MB`
            : `${Math.max(1, Math.round(f.size_bytes / 1024))} KB`;
          return `<a class="native-out-item" href="${f.url}" target="_blank" rel="noopener"><span>${f.name}</span><span class="out-sz">${kb}</span></a>`;
        })
        .join('');
    } catch {
      // ignore
    }
  }
}
