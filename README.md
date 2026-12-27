# AETERNA 3D Sovereign Studio Pro v4.0

**Zero-Particle Interactive 3D Relief Sculpting, PBR Workbench & Pure-Rust Local GPU Daemon**

- **Live Web Studio (GitHub Pages):** https://papica777-eng.github.io/aeterna-3d-sovereign-studio/
- **4-Book Asset Hub:** https://papica777-eng.github.io/aeterna-3d-sovereign-studio/hub.html
- **Series:** *Parallel Reality* (`parallelrealitybook.com`) — Books I, Chronicles, II & III (BG & EN editions)
- **Author / Architect:** Dimitar Stavrev Prodromov (ORCID `0009-0004-8070-1348`)

## Key Capabilities

1. **Zero-Idle-Load Architecture (`0.0%` GPU / CPU when idle):**
   - Demand-driven WebGL2 rendering wakes up at 60–144 FPS during orbit, sculpting, camera presets, or video recording, and drops straight to `IDLE · 0% GPU` when stationary.
   - Pure-`std` zero-crate Rust local daemon (`studio_server/`, `353 KB` stripped binary, `4.6 MB` RAM, `0.0%` idle CPU, 64 KiB `O(1)`-RAM HTTP `Range` streaming).
2. **Real-Time 3D Relief Sculpting Workbench (`studio/`):**
   - **7 Raycast Brushes:** Raise, Carve, Smooth, Sharpen, Flatten, Inflate, and Restore M37 Master, with **Mirror X Symmetry**, 20-step Undo/Redo, and Edge-Preserving Smooth.
   - **3D Form Presets:** Full 3D Hardcover Book (spine, gilt page block, back cover), Bas-Relief Plate, and Cinema Curve (`42K` / `103K` / `203K` triangles).
   - **8 Viewport Shaders:** Final PBR (ACES Filmic + procedural studio softbox PMREM), ZBrush Clay Sculpt, Gold Foil Emboss, Obsidian Chrome, Wireframe, Depth, Normal, and AO.
   - **Drag & Drop Custom Images:** Instant in-browser Rec.709 + Scharr Depth + Sobel Normal + AO synthesis for any PNG/JPG/WEBP.
3. **100% Client-Side Pro Exporters:**
   - Binary **glTF 2.0 `.glb`**, Wavefront **`.obj`**, watertight 3D-print **`.stl`**, sculpted **Depth/Normal PNG**, **4K/1080p PNG snapshots**, and **60 FPS 360° `.webm` turntable video**.
4. **Local Native GPU Arsenal Bridge (`studio_server/`):**
   - Run locally to unlock 1-click **M82 CUDA RTX 4050** 9-scene video reels, organic 3D logo forge, parametric `.glb` synthesis, and **M37 AVX-512** native reprocessing with strict 1-job-at-a-time safety locking.

```powershell
cd studio_server
cargo build --release
.\target\release\aeterna-3d-studio-server.exe --port 8737 --root ..
```

## License

Dual-licensed under **CC BY-NC-ND 4.0** and **AETERNA Perpetual Sovereign Research License (PSRL v2.0)**. See [LICENSE](./LICENSE).
