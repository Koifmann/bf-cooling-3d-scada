/* 3D WebGL-сцена доменної печі (Three.js) із плавною морф-анімацією 3D-конус <-> 2D-розгортка,
   напівпрозорим горном і колошником, 20 фурмами, 2 зондами рівня засипу та raycast-інспекцією плит. */
(function () {
  "use strict";

  const ZONE_ORDER = ["zz", "z1", "z2", "z3", "z4"]; // знизу вгору
  // Геометрія профілю (радіус і координата Y у 3D-одиницях)
  const PROFILE_Y = [-2.25, -1.05, -0.05, 0.95, 1.95, 2.95];
  const PROFILE_R = [3.35, 4.30, 4.12, 3.90, 3.66, 3.38];

  function jetColor(t) {
    // 0..1 -> синій -> блакитний -> зелений -> жовтий -> червоний (як у SCADA)
    const x = Math.max(0, Math.min(1, t));
    let r = 0, g = 0, b = 0;
    if (x < 0.25) {
      const k = x / 0.25;
      r = 25; g = Math.round(70 + 135 * k); b = Math.round(215 + 30 * k);
    } else if (x < 0.5) {
      const k = (x - 0.25) / 0.25;
      r = Math.round(25 + 15 * k); g = Math.round(205 + 10 * k); b = Math.round(245 - 165 * k);
    } else if (x < 0.75) {
      const k = (x - 0.5) / 0.25;
      r = Math.round(40 + 205 * k); g = Math.round(215 - 20 * k); b = Math.round(80 - 65 * k);
    } else {
      const k = (x - 0.75) / 0.25;
      r = Math.round(245 - 15 * k); g = Math.round(195 - 165 * k); b = Math.round(15 + 15 * k);
    }
    return [r, g, b];
  }

  function makeTextSprite(text, color = "#e2e8f0", fontSize = 26, bg = "rgba(8,14,26,0.72)") {
    const cv = document.createElement("canvas");
    cv.width = 256; cv.height = 64;
    const ctx = cv.getContext("2d");
    ctx.font = `700 ${fontSize}px Segoe UI, sans-serif`;
    const m = ctx.measureText(text);
    const pad = 12;
    const bw = Math.min(252, m.width + pad * 2);
    const bh = fontSize + 14;
    const bx = (256 - bw) / 2, by = (64 - bh) / 2;
    ctx.fillStyle = bg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 8);
    else ctx.rect(bx, by, bw, bh);
    ctx.fill();
    ctx.strokeStyle = "rgba(56,189,248,0.45)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 128, 32);

    const tex = new THREE.CanvasTexture(cv);
    tex.minFilter = THREE.LinearFilter;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sp = new THREE.Sprite(mat);
    sp.scale.set(2.1, 0.52, 1);
    return sp;
  }

  class Furnace3DViewer {
    constructor(containerEl, onHoverPlate, onClickPlate) {
      this.el = containerEl;
      this.onHoverPlate = onHoverPlate;
      this.onClickPlate = onClickPlate;

      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(40, Math.max(1, containerEl.clientWidth) / Math.max(1, containerEl.clientHeight), 0.1, 200);
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.setSize(Math.max(10, containerEl.clientWidth), Math.max(10, containerEl.clientHeight));
      containerEl.appendChild(this.renderer.domElement);

      // Світло (м'яке, щоб не спотворювало теплові кольори!)
      this.scene.add(new THREE.AmbientLight(0xffffff, 0.92));
      const dl1 = new THREE.DirectionalLight(0xffffff, 0.35);
      dl1.position.set(12, 16, 14);
      this.scene.add(dl1);
      const dl2 = new THREE.DirectionalLight(0x93c5fd, 0.22);
      dl2.position.set(-14, -6, -12);
      this.scene.add(dl2);

      // Параметри камери (легкий власний OrbitController)
      this.camSpherical = { theta: 0.65, phi: 1.24, radius: 15.2 };
      this.camTarget = new THREE.Vector3(0, 0.35, 0);
      this.unfold = 0.0;        // 0 = 3D конус, 1 = 2D плоска розгортка
      this.targetUnfold = 0.0;

      // Динамічна текстура (720 x 250 -> 5 поясів x 50 px)
      this.texCanvas = document.createElement("canvas");
      this.texCanvas.width = 720;
      this.texCanvas.height = 250;
      this.texCtx = this.texCanvas.getContext("2d");
      this.shellTexture = new THREE.CanvasTexture(this.texCanvas);
      this.shellTexture.wrapS = THREE.RepeatWrapping;
      this.shellTexture.wrapT = THREE.ClampToEdgeWrapping;
      this.shellTexture.minFilter = THREE.LinearFilter;
      this.shellTexture.magFilter = THREE.LinearFilter;

      this.shellSegU = 96;
      this.shellSegV = 25; // 5 кроків на кожен пояс -> чіткий профіль
      this._buildFurnaceGeometry();
      this._buildAuxSilhouettes();
      this._buildLabels();
      this._updateMorphGeometry(0);
      this._bindEvents();

      this.raycaster = new THREE.Raycaster();
      this.mouseNDC = new THREE.Vector2(-99, -99);
      this._needsRender = true;
      this._animate();
    }

    _profileAtV(v01) {
      // v01 in [0..1] -> 5 інтервалів по 0.2
      const s = Math.max(0, Math.min(0.999999, v01)) * 5;
      const idx = Math.floor(s);
      const f = s - idx;
      const y = PROFILE_Y[idx] + (PROFILE_Y[idx + 1] - PROFILE_Y[idx]) * f;
      const r = PROFILE_R[idx] + (PROFILE_R[idx + 1] - PROFILE_R[idx]) * f;
      return { y, r };
    }

    _vertexPos(u01, v01, unfold) {
      const { y, r } = this._profileAtV(v01);
      // 3D позиція: 0° = +Z, за годинниковою стрілкою (вид зверху): x = r*sin(a), z = r*cos(a)
      const ang = u01 * Math.PI * 2;
      const x3 = r * Math.sin(ang);
      const z3 = r * Math.cos(ang);
      // 2D плоска розгортка шириною 12.6 од.
      const x2 = (u01 - 0.5) * 12.6;
      const z2 = 0.0;
      return [
        x3 + (x2 - x3) * unfold,
        y,
        z3 + (z2 - z3) * unfold,
      ];
    }

    _buildFurnaceGeometry() {
      const su = this.shellSegU, sv = this.shellSegV;
      const nVerts = (su + 1) * (sv + 1);
      const positions = new Float32Array(nVerts * 3);
      const uvs = new Float32Array(nVerts * 2);
      const indices = [];

      let ptr = 0, uptr = 0;
      for (let iv = 0; iv <= sv; iv++) {
        const v01 = iv / sv;
        for (let iu = 0; iu <= su; iu++) {
          const u01 = iu / su;
          const p = this._vertexPos(u01, v01, 0);
          positions[ptr++] = p[0];
          positions[ptr++] = p[1];
          positions[ptr++] = p[2];
          uvs[uptr++] = u01;
          uvs[uptr++] = v01;
        }
      }
      for (let iv = 0; iv < sv; iv++) {
        for (let iu = 0; iu < su; iu++) {
          const a = iv * (su + 1) + iu;
          const b = a + 1;
          const c = a + (su + 1);
          const d = c + 1;
          indices.push(a, b, d, a, d, c);
        }
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();

      const mat = new THREE.MeshLambertMaterial({
        map: this.shellTexture,
        side: THREE.DoubleSide,
      });
      this.shellMesh = new THREE.Mesh(geo, mat);
      this.scene.add(this.shellMesh);

      // Горизонтальні кільця-межі 5 поясів (щоб було чітко видно межі рядів)
      this.ringLines = [];
      for (let k = 0; k <= 5; k++) {
        const v01 = k / 5;
        const pts = new Float32Array((su + 1) * 3);
        const lg = new THREE.BufferGeometry();
        lg.setAttribute("position", new THREE.BufferAttribute(pts, 3));
        const lm = new THREE.LineBasicMaterial({
          color: k === 1 ? 0x38bdf8 : 0xe2e8f0,
          transparent: true,
          opacity: k === 0 || k === 5 ? 0.7 : 0.45,
        });
        const line = new THREE.Line(lg, lm);
        line.userData.v01 = v01;
        this.scene.add(line);
        this.ringLines.push(line);
      }

      // Вертикальні осі квадрантів (0°, 90°, 180°, 270°)
      this.quadLines = [];
      for (let q = 0; q < 4; q++) {
        const u01 = q * 0.25;
        const pts = new Float32Array((sv + 1) * 3);
        const lg = new THREE.BufferGeometry();
        lg.setAttribute("position", new THREE.BufferAttribute(pts, 3));
        const lm = new THREE.LineBasicMaterial({
          color: q === 0 ? 0xfacc15 : 0x94a3b8,
          transparent: true,
          opacity: q === 0 ? 0.9 : 0.4,
        });
        const line = new THREE.Line(lg, lm);
        line.userData.u01 = u01;
        this.scene.add(line);
        this.quadLines.push(line);
      }
    }

    _updateMorphGeometry(unfold) {
      const su = this.shellSegU, sv = this.shellSegV;
      const pos = this.shellMesh.geometry.attributes.position.array;
      let ptr = 0;
      for (let iv = 0; iv <= sv; iv++) {
        const v01 = iv / sv;
        for (let iu = 0; iu <= su; iu++) {
          const u01 = iu / su;
          const p = this._vertexPos(u01, v01, unfold);
          pos[ptr++] = p[0]; pos[ptr++] = p[1]; pos[ptr++] = p[2];
        }
      }
      this.shellMesh.geometry.attributes.position.needsUpdate = true;
      this.shellMesh.geometry.computeVertexNormals();

      for (const line of this.ringLines) {
        const arr = line.geometry.attributes.position.array;
        const v01 = line.userData.v01;
        let p2 = 0;
        for (let iu = 0; iu <= su; iu++) {
          const p = this._vertexPos(iu / su, v01, unfold);
          arr[p2++] = p[0] * (1 + 0.004 * (1 - unfold));
          arr[p2++] = p[1];
          arr[p2++] = p[2] * (1 + 0.004 * (1 - unfold)) + 0.02 * unfold;
        }
        line.geometry.attributes.position.needsUpdate = true;
      }

      for (const line of this.quadLines) {
        const arr = line.geometry.attributes.position.array;
        const u01 = line.userData.u01;
        let p2 = 0;
        for (let iv = 0; iv <= sv; iv++) {
          const p = this._vertexPos(u01, iv / sv, unfold);
          arr[p2++] = p[0] * (1 + 0.006 * (1 - unfold));
          arr[p2++] = p[1];
          arr[p2++] = p[2] * (1 + 0.006 * (1 - unfold)) + 0.03 * unfold;
        }
        line.geometry.attributes.position.needsUpdate = true;
      }

      // Ховаємо допоміжні 3D-силуети горну/колошника при розгортанні у 2D
      if (this.auxGroup) {
        const vis3d = unfold < 0.35;
        this.auxGroup.visible = vis3d;
        if (vis3d) {
          const op = 1.0 - unfold / 0.35;
          this.auxGroup.traverse((o) => {
            if (o.material && o.userData.baseOpacity !== undefined) {
              o.material.opacity = o.userData.baseOpacity * op;
            }
          });
        }
      }
      if (this.zoneSprites && this.azSprites) {
        this._updateLabelPositions(unfold);
      }
    }

    _buildAuxSilhouettes() {
      this.auxGroup = new THREE.Group();
      this.scene.add(this.auxGroup);

      // Підлога/майданчик
      const floorGeo = new THREE.CircleGeometry(7.2, 48);
      const floorMat = new THREE.MeshBasicMaterial({ color: 0x1e293b, transparent: true, opacity: 0.32, side: THREE.DoubleSide });
      const floor = new THREE.Mesh(floorGeo, floorMat);
      floor.rotation.x = -Math.PI / 2;
      floor.position.y = -3.75;
      floor.userData.baseOpacity = 0.32;
      this.auxGroup.add(floor);

      // Напівпрозорий горн знизу (як на зразку)
      const hearthGeo = new THREE.CylinderGeometry(3.35, 3.35, 1.45, 48, 1, true);
      const hearthMat = new THREE.MeshLambertMaterial({ color: 0x334155, transparent: true, opacity: 0.28, side: THREE.DoubleSide });
      const hearth = new THREE.Mesh(hearthGeo, hearthMat);
      hearth.position.y = -2.98;
      hearth.userData.baseOpacity = 0.28;
      this.auxGroup.add(hearth);

      // Напівпрозорий верх шахти та колошник зверху (як на зразку)
      const topGeo = new THREE.CylinderGeometry(2.75, 3.38, 2.1, 48, 1, true);
      const topMat = new THREE.MeshLambertMaterial({ color: 0x2563eb, transparent: true, opacity: 0.16, side: THREE.DoubleSide });
      const topMesh = new THREE.Mesh(topGeo, topMat);
      topMesh.position.y = 4.00;
      topMesh.userData.baseOpacity = 0.16;
      this.auxGroup.add(topMesh);

      // 20 3D-фурм по периметру під заплечиками
      this.tuyereMeshes = [];
      const tuyGeo = new THREE.SphereGeometry(0.14, 12, 10);
      for (let i = 0; i < 20; i++) {
        const ang = ((i + 0.5) / 20) * Math.PI * 2;
        const mat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.92 });
        const m = new THREE.Mesh(tuyGeo, mat);
        m.position.set(3.42 * Math.sin(ang), -2.55, 3.42 * Math.cos(ang));
        m.userData.baseOpacity = 0.92;
        this.auxGroup.add(m);
        this.tuyereMeshes.push(m);
      }

      // 2 механічні зонди зверху (Лівий / Правий)
      const rodGeo = new THREE.CylinderGeometry(0.055, 0.055, 1.0, 8);
      const matL = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9 });
      const matR = new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.9 });
      this.probeMeshL = new THREE.Mesh(rodGeo, matL);
      this.probeMeshR = new THREE.Mesh(rodGeo, matR);
      this.probeMeshL.userData.baseOpacity = 0.9;
      this.probeMeshR.userData.baseOpacity = 0.9;
      this.probeMeshL.position.set(-1.2, 4.4, 0);
      this.probeMeshR.position.set(1.2, 4.4, 0);
      this.auxGroup.add(this.probeMeshL, this.probeMeshR);
    }

    _buildLabels() {
      this.zoneSprites = [];
      const zNames = ["Запл.", "1-й ряд", "2-й ряд", "3-й ряд", "4-й ряд"];
      for (let k = 0; k < 5; k++) {
        const sp = makeTextSprite(zNames[k], "#f8fafc", 26);
        sp.userData.v01 = (k + 0.5) / 5;
        this.scene.add(sp);
        this.zoneSprites.push(sp);
      }

      this.azSprites = [];
      const azDefs = [
        [0.0, "0° (Вісь 1|36)", "#facc15"],
        [0.25, "90° (Q1|Q2)", "#93c5fd"],
        [0.50, "180° (Q2|Q3)", "#93c5fd"],
        [0.75, "270° (Q3|Q4)", "#93c5fd"],
      ];
      for (const [u01, lbl, col] of azDefs) {
        const sp = makeTextSprite(lbl, col, 22);
        sp.userData.u01 = u01;
        this.scene.add(sp);
        this.azSprites.push(sp);
      }
      this._updateLabelPositions(0);
    }

    _updateLabelPositions(unfold) {
      for (const sp of this.zoneSprites) {
        const v01 = sp.userData.v01;
        const { y, r } = this._profileAtV(v01);
        const x3 = 0, z3 = r + 0.55;
        const x2 = -7.35, z2 = 0.1;
        sp.position.set(x3 + (x2 - x3) * unfold, y, z3 + (z2 - z3) * unfold);
      }
      for (const sp of this.azSprites) {
        const u01 = sp.userData.u01;
        const ang = u01 * Math.PI * 2;
        const x3 = 4.55 * Math.sin(ang), z3 = 4.55 * Math.cos(ang), y3 = -2.45;
        const x2 = (u01 - 0.5) * 12.6, z2 = 0.1, y2 = -2.65;
        sp.position.set(x3 + (x2 - x3) * unfold, y3 + (y2 - y3) * unfold, z3 + (z2 - z3) * unfold);
      }
    }

    setFolded(is3D) {
      this.targetUnfold = is3D ? 0.0 : 1.0;
      if (!is3D) {
        this.camSpherical.theta = 0.0;
        this.camSpherical.phi = Math.PI / 2;
        this.camSpherical.radius = 15.8;
        this.camTarget.set(0, 0.35, 0);
      } else {
        this.camSpherical.theta = 0.65;
        this.camSpherical.phi = 1.24;
        this.camSpherical.radius = 15.2;
        this.camTarget.set(0, 0.35, 0);
      }
      this._needsRender = true;
    }

    resetCamera() {
      this.setFolded(this.targetUnfold < 0.5);
    }

    updateAuxData(tuyereVals, tuyMode, probeL, probeR) {
      // Фурми
      const maxV = tuyMode === "pci" ? 1100 : 20;
      for (let i = 0; i < 20; i++) {
        const v = tuyereVals ? tuyereVals[i] : null;
        const mat = this.tuyereMeshes[i].material;
        if (v === null || v === undefined || !isFinite(v)) {
          mat.color.setHex(0x475569);
        } else {
          const [r, g, b] = jetColor(Math.max(0, Math.min(1, v / maxV)));
          mat.color.setRGB(r / 255, g / 255, b / 255);
        }
      }
      // Зонди рівня засипу (0..3.5 м)
      const setProbe = (mesh, val) => {
        if (val === null || val === undefined || !isFinite(val)) {
          mesh.visible = false;
        } else {
          mesh.visible = true;
          const depth = Math.max(0.2, Math.min(2.0, val * 0.55));
          mesh.scale.y = depth;
          mesh.position.y = 5.05 - depth / 2;
        }
      };
      setProbe(this.probeMeshL, probeL);
      setProbe(this.probeMeshR, probeR);
      this._needsRender = true;
    }

    updateTexture(zoneArrays, vmin, vmax, smoothMode) {
      // zoneArrays: масив із 5 об'єктів (zz..z4), у кожному { n, vals[], flags[] }
      // flags: 0=ok, 1=nan, 2=classA/B, 3=out_of_range, 4=classC_dup
      const W = this.texCanvas.width;
      const H = this.texCanvas.height;
      const ctx = this.texCtx;
      const img = ctx.createImageData(W, H);
      const data = img.data;
      const bandH = H / 5; // 50 px на пояс

      // Функція отримання валідного значення на поясі k та кутовій координаті u01
      const sampleZone = (k, u01) => {
        const z = zoneArrays[k];
        const n = z.n;
        const pos = ((u01 % 1) + 1) % 1 * n;
        const idx0 = Math.floor(pos) % n;
        if (!smoothMode) {
          return { val: z.vals[idx0], flag: z.flags[idx0], frac: pos - Math.floor(pos) };
        }
        // Плавна кругова інтерполяція по центру плит
        const pCenter = pos - 0.5;
        const iA = ((Math.floor(pCenter) % n) + n) % n;
        const iB = (iA + 1) % n;
        const f = pCenter - Math.floor(pCenter);
        const vA = z.vals[iA], vB = z.vals[iB];
        const okA = vA !== null && isFinite(vA) && (z.flags[iA] === 0 || z.flags[iA] === 4);
        const okB = vB !== null && isFinite(vB) && (z.flags[iB] === 0 || z.flags[iB] === 4);
        if (okA && okB) return { val: vA + (vB - vA) * f, flag: 0, frac: f };
        if (okA) return { val: vA, flag: 0, frac: f };
        if (okB) return { val: vB, flag: 0, frac: f };
        return { val: null, flag: z.flags[idx0] || 1, frac: f };
      };

      const span = Math.max(1e-6, vmax - vmin);

      for (let py = 0; py < H; py++) {
        // У Canvas y=0 зверху -> відповідає v=1 (4-й ряд, k=4)
        const v01 = 1.0 - (py + 0.5) / H;
        const zFloat = v01 * 5.0;
        const k = Math.min(4, Math.max(0, Math.floor(zFloat)));
        const zLocal = zFloat - k; // 0..1 всередині поясу

        // Для плавного режиму інтерполюємо ще й вертикально між сусідніми поясами!
        let kA = k, kB = k, vf = 0;
        if (smoothMode) {
          const zc = zFloat - 0.5;
          kA = Math.max(0, Math.min(4, Math.floor(zc)));
          kB = Math.max(0, Math.min(4, kA + 1));
          vf = Math.max(0, Math.min(1, zc - kA));
        }

        for (let px = 0; px < W; px++) {
          const u01 = (px + 0.5) / W;
          const off = (py * W + px) * 4;
          let r = 45, g = 55, b = 72;

          if (smoothMode) {
            const sA = sampleZone(kA, u01);
            const sB = sampleZone(kB, u01);
            let val = null;
            if (sA.val !== null && sB.val !== null) val = sA.val + (sB.val - sA.val) * vf;
            else if (sA.val !== null) val = sA.val;
            else if (sB.val !== null) val = sB.val;

            if (val !== null) {
              [r, g, b] = jetColor((val - vmin) / span);
            } else {
              const fl = sA.flag || sB.flag;
              if (fl === 3) { r = 192; g = 132; b = 252; }
              else { r = 64; g = 78; b = 100; }
            }
          } else {
            const s = sampleZone(k, u01);
            const isBorder = zLocal < 0.04 || zLocal > 0.96 || s.frac < 0.04 || s.frac > 0.96;
            if (s.flag === 2) {
              // Клас A/B — темно-сіра штриховка
              const stripe = ((px + py) % 10) < 4;
              r = stripe ? 52 : 76; g = stripe ? 64 : 90; b = stripe ? 82 : 112;
            } else if (s.flag === 3) {
              // Поза межами (<0 або обрив) — фіолетовий
              r = 192; g = 110; b = 250;
            } else if (s.val === null || !isFinite(s.val)) {
              r = 35; g = 45; b = 62;
            } else {
              [r, g, b] = jetColor((s.val - vmin) / span);
              if (s.flag === 4 && isBorder) { r = 255; g = 255; b = 255; }
              else if (isBorder) { r = Math.round(r * 0.55); g = Math.round(g * 0.55); b = Math.round(b * 0.55); }
            }
          }
          data[off] = r; data[off + 1] = g; data[off + 2] = b; data[off + 3] = 255;
        }
      }

      ctx.putImageData(img, 0, 0);
      this.shellTexture.needsUpdate = true;
      this._needsRender = true;
    }

    _bindEvents() {
      const dom = this.renderer.domElement;
      let dragging = false, btn = 0, lastX = 0, lastY = 0, moved = false;

      dom.addEventListener("contextmenu", (e) => e.preventDefault());
      dom.addEventListener("mousedown", (e) => {
        dragging = true; btn = e.button; lastX = e.clientX; lastY = e.clientY; moved = false;
      });
      window.addEventListener("mouseup", () => { dragging = false; });
      window.addEventListener("mousemove", (e) => {
        const rect = dom.getBoundingClientRect();
        if (dragging) {
          const dx = e.clientX - lastX, dy = e.clientY - lastY;
          if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
          lastX = e.clientX; lastY = e.clientY;
          if (btn === 0) {
            this.camSpherical.theta -= dx * 0.0075;
            this.camSpherical.phi = Math.max(0.22, Math.min(Math.PI - 0.22, this.camSpherical.phi - dy * 0.0075));
          } else {
            this.camTarget.y = Math.max(-3.5, Math.min(4.5, this.camTarget.y + dy * 0.012));
          }
          this._needsRender = true;
          return;
        }
        // Hover raycast
        if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
          this.mouseNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
          this.mouseNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
          this._pickAtMouse(e.clientX - rect.left, e.clientY - rect.top, false);
        } else if (this.onHoverPlate) {
          this.onHoverPlate(null);
        }
      });

      dom.addEventListener("click", (e) => {
        if (moved) return;
        const rect = dom.getBoundingClientRect();
        this.mouseNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        this.mouseNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        this._pickAtMouse(e.clientX - rect.left, e.clientY - rect.top, true);
      });

      dom.addEventListener("wheel", (e) => {
        e.preventDefault();
        this.camSpherical.radius = Math.max(6.5, Math.min(28.0, this.camSpherical.radius + e.deltaY * 0.01));
        this._needsRender = true;
      }, { passive: false });

      window.addEventListener("resize", () => this.resize());
    }

    _pickAtMouse(px, py, isClick) {
      this.raycaster.setFromCamera(this.mouseNDC, this.camera);
      const hits = this.raycaster.intersectObject(this.shellMesh, false);
      if (!hits.length || !hits[0].uv) {
        if (!isClick && this.onHoverPlate) this.onHoverPlate(null);
        return;
      }
      const uv = hits[0].uv;
      const u01 = ((uv.x % 1) + 1) % 1;
      const v01 = Math.max(0, Math.min(0.9999, uv.y));
      const zIdx = Math.floor(v01 * 5);
      const zoneKey = ZONE_ORDER[zIdx];
      const info = { zoneKey, u01, v01, azDeg: u01 * 360.0, px, py };
      if (isClick && this.onClickPlate) this.onClickPlate(info);
      if (!isClick && this.onHoverPlate) this.onHoverPlate(info);
    }

    resize() {
      const w = Math.max(10, this.el.clientWidth);
      const h = Math.max(10, this.el.clientHeight);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      this._needsRender = true;
    }

    _animate() {
      requestAnimationFrame(() => this._animate());
      if (Math.abs(this.unfold - this.targetUnfold) > 0.001) {
        this.unfold += (this.targetUnfold - this.unfold) * 0.14;
        if (Math.abs(this.unfold - this.targetUnfold) < 0.003) this.unfold = this.targetUnfold;
        this._updateMorphGeometry(this.unfold);
        this._needsRender = true;
      }
      if (this._needsRender) {
        const { theta, phi, radius } = this.camSpherical;
        this.camera.position.set(
          this.camTarget.x + radius * Math.sin(phi) * Math.sin(theta),
          this.camTarget.y + radius * Math.cos(phi),
          this.camTarget.z + radius * Math.sin(phi) * Math.cos(theta)
        );
        this.camera.lookAt(this.camTarget);
        this.renderer.render(this.scene, this.camera);
        this._needsRender = false;
      }
    }
  }

  window.Furnace3DViewer = Furnace3DViewer;
  window.BF_JET_COLOR = jetColor;
  window.BF_ZONE_ORDER = ZONE_ORDER;
})();
