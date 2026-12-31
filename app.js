/* Головна інтерактивна логіка 3D-SCADA переглядача вихідних даних ДП (6 вкладок + 60 FPS таймлайн) */
(function () {
  "use strict";

  const D = window.BF_VIEWER_DATA;
  const ZONES = window.BF_ZONE_ORDER; // ["zz","z1","z2","z3","z4"]
  const jetColor = window.BF_JET_COLOR;

  const STATE_LABELS = {
    1: { text: "СТАН 1: Пропуск БД", cls: "badge-stop" },
    2: { text: "СТАН 2: Відмова ТП", cls: "badge-crit" },
    3: { text: "СТАН 3: КОНФЛІКТ", cls: "badge-crit" },
    4: { text: "СТАН 4: Підсилення", cls: "badge-warn" },
    5: { text: "СТАН 5: Гідроблок", cls: "badge-warn" },
    6: { text: "СТАН 6: Резерв 1р", cls: "badge-ok" },
    7: { text: "СТАН 7: Штатний", cls: "badge-ok" },
  };

  // Глобальний стан інтерфейсу
  const S = {
    h: 74,                  // старт на піку 04.01 (макс ΔT4)
    activeTab: "tab-3d",
    layer: "T",             // T, dT, Q, heat, dTdt
    clean: true,
    tMax: 450,
    dtMax: 50,
    folded: true,
    smooth: true,
    angComp: false,
    vdZ3: false,
    autoScale: false,
    tuyMode: "pci",         // pci | dt
    playing: false,
    playTimer: null,
    pickedPlate: { zoneKey: "z3", plateIdx: 20 }, // за замовчуванням T21 (цікавий кейс!)
    xraySel: [
      { zone: "z3", v: "T", chIdx: 20, label: "3р T21" },
      { zone: "z3", v: "T", chIdx: 21, label: "3р T22" },
      { zone: "z3", v: "T", chIdx: 22, label: "3р T23" },
      { zone: "z3", v: "dT", chIdx: 10, label: "3р dT21 (конт.)" },
    ],
  };

  // Швидкі індекси дефектів
  const BAD_T_SETS = {};
  const DUP_T_SETS = {};
  const BAD_Q_SETS = {};
  for (const zk of ZONES) {
    const z = D.zones[zk];
    BAD_T_SETS[zk] = new Set([...z.class_A_T, ...z.class_B_T]);
    DUP_T_SETS[zk] = new Set(z.class_C_T.flat());
    BAD_Q_SETS[zk] = new Set(z.bad_Q);
  }

  function fmt(v, nd = 1) {
    if (v === null || v === undefined || !isFinite(v)) return "—";
    return Number(v).toFixed(nd).replace(".", ",");
  }

  // Мапінг плити pIdx (0..n_plates-1) на індекс водяного контуру cIdx (0..n_circuits-1) з урахуванням зсуву!
  function circuitIdxForPlate(zk, pIdx, shiftPlates) {
    const z = D.zones[zk];
    const nP = z.n_plates;
    // Якщо компенсуємо кутовий зсув (напр. shift=-3 для 4р): контур c відповідає плиті c + shift -> шукаємо контур p - shift
    const effP = ((pIdx - shiftPlates) % nP + nP) % nP;
    if (z.n_circuits === nP) return effP;
    // 18 парних контурів для 36 плит: контур 0 -> T1..T2, контур 1 -> T3..T4 ...
    return Math.floor(effP / 2) % z.n_circuits;
  }

  function getPlateData(zk, h, pIdx, opts = {}) {
    const z = D.zones[zk];
    const clean = opts.clean !== undefined ? opts.clean : S.clean;
    const tMax = opts.tMax !== undefined ? opts.tMax : S.tMax;
    const dtMax = opts.dtMax !== undefined ? opts.dtMax : S.dtMax;
    const shift = opts.shift !== undefined ? opts.shift : (S.angComp ? z.angular_shift_plates : 0);

    const plateNum = pIdx + 1;
    const cIdx = circuitIdxForPlate(zk, pIdx, shift);
    const circNum = z.circuit_nums[cIdx];

    const tRaw = z.T_raw[h][pIdx];
    const qRaw = z.Q_raw[h][cIdx];
    const dtRaw = z.dT_raw[h][cIdx];

    const isBadT = BAD_T_SETS[zk].has(plateNum);
    const isDupT = DUP_T_SETS[zk].has(plateNum);
    const isBadQ = BAD_Q_SETS[zk].has(circNum);

    const tOut = tRaw !== null && (tRaw < 0 || tRaw > tMax);
    const qOut = qRaw !== null && (qRaw <= 0 || qRaw > 30);
    const dtOut = dtRaw !== null && (dtRaw < 0 || dtRaw > dtMax);

    let tVal = tRaw, tFlag = 0;
    if (tRaw === null) tFlag = 1;
    else if (clean && isBadT) { tVal = null; tFlag = 2; }
    else if (tOut) { tVal = clean ? null : tRaw; tFlag = 3; }
    else if (isDupT) tFlag = 4;

    let qVal = qRaw, qFlag = 0;
    if (qRaw === null) qFlag = 1;
    else if (clean && isBadQ) { qVal = null; qFlag = 2; }
    else if (qOut) { qVal = clean ? null : qRaw; qFlag = 3; }

    let dtVal = dtRaw, dtFlag = 0;
    if (dtRaw === null) dtFlag = 1;
    else if (dtOut) { dtVal = clean ? null : dtRaw; dtFlag = 3; }

    // Опція "ВД на 3-му ряді": замінює ΔT3 на оцінку ВД (збережений профіль масштабується або рівномірно)
    if (zk === "z3" && opts.useVD) {
      const vd = D.vd.z3_BiasOnly_kact[h];
      if (vd !== null) { dtVal = vd; dtFlag = 0; }
    }

    const heatKw = (qVal !== null && dtVal !== null && qVal > 0 && dtVal >= 0) ? (qVal * dtVal * 1.163) : null;
    let dTdt = null;
    if (h > 0 && tVal !== null) {
      const prevRaw = z.T_raw[h - 1][pIdx];
      if (prevRaw !== null && prevRaw >= 0 && prevRaw <= tMax && !(clean && isBadT)) {
        dTdt = tVal - prevRaw;
      }
    }

    return {
      plateNum, circNum, cIdx,
      tRaw, qRaw, dtRaw,
      tVal, tFlag, qVal, qFlag, dtVal, dtFlag,
      heatKw, dTdt, isBadT, isDupT, isBadQ,
    };
  }

  function getLayerRange(layer, zoneArrays) {
    const fixed = {
      T: [0, 260, "T тіла плит, °C"],
      dT: [0, 26, "Перепад води ΔT, °C"],
      Q: [0, 14, "Витрата води Q, м³/год"],
      heat: [0, 260, "Теплозйом контуру q, кВт"],
      dTdt: [-40, 40, "Швидкість dT/dt, °C/год"],
    };
    let [vmin, vmax, title] = fixed[layer];
    if (S.autoScale) {
      let lo = Infinity, hi = -Infinity;
      for (const za of zoneArrays) {
        for (const v of za.vals) {
          if (v !== null && isFinite(v)) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
      }
      if (isFinite(lo) && isFinite(hi) && hi > lo) {
        vmin = lo; vmax = hi;
      }
    }
    return { vmin, vmax, title };
  }

  function build3DZoneArrays(h) {
    return ZONES.map((zk) => {
      const n = D.zones[zk].n_plates;
      const vals = new Array(n);
      const flags = new Array(n);
      for (let i = 0; i < n; i++) {
        const pd = getPlateData(zk, h, i, { useVD: S.vdZ3 });
        if (S.layer === "T") { vals[i] = pd.tVal; flags[i] = pd.tFlag; }
        else if (S.layer === "dT") { vals[i] = pd.dtVal; flags[i] = pd.dtFlag; }
        else if (S.layer === "Q") { vals[i] = pd.qVal; flags[i] = pd.qFlag; }
        else if (S.layer === "heat") { vals[i] = pd.heatKw; flags[i] = pd.qFlag || pd.dtFlag; }
        else { vals[i] = pd.dTdt; flags[i] = pd.tFlag; }
      }
      return { n, vals, flags };
    });
  }

  // Агреговані показники поясу на годину h
  function zoneHourStats(zk, h) {
    const z = D.zones[zk];
    let qSum = 0, qCnt = 0, dtSum = 0, dtCnt = 0, heatGcal = 0, tSum = 0, tCnt = 0;
    for (let i = 0; i < z.n_plates; i++) {
      const pNum = i + 1;
      const tv = z.T_raw[h][i];
      if (tv !== null && tv >= 0 && tv <= S.tMax && !(S.clean && BAD_T_SETS[zk].has(pNum))) {
        tSum += tv; tCnt++;
      }
    }
    for (let c = 0; c < z.n_circuits; c++) {
      const cNum = z.circuit_nums[c];
      const qv = z.Q_raw[h][c];
      const dtv = z.dT_raw[h][c];
      const qOk = qv !== null && qv > 0 && qv <= 30 && !(S.clean && BAD_Q_SETS[zk].has(cNum));
      const dtOk = dtv !== null && dtv >= 0 && dtv <= S.dtMax;
      if (qOk) { qSum += qv; qCnt++; }
      if (dtOk) { dtSum += dtv; dtCnt++; }
      if (qOk && dtOk) heatGcal += qv * dtv * 0.001;
    }
    // Для 2-го ряду (2 відмови витратомірів) показуємо також імпутоване до 18 контурів
    if (zk === "z2" && qCnt > 0 && qCnt < 18) {
      const scale = 18 / qCnt;
      qSum *= scale;
      heatGcal *= scale;
    }
    return {
      Q: qCnt ? qSum : null,
      dT: dtCnt ? dtSum / dtCnt : null,
      T: tCnt ? tSum / tCnt : null,
      heat: qCnt && dtCnt ? heatGcal : null,
    };
  }

  // Пошук найближчого випуску чавуну до години h
  function nearestTap(h) {
    let best = null, bestD = 999;
    for (const tp of D.taps) {
      if (tp.h_idx === null) continue;
      const dist = Math.abs(tp.h_idx - h);
      if (dist < bestD) { bestD = dist; best = tp; }
    }
    return bestD <= 4 ? best : null;
  }

  // ================= HI-DPI CANVAS ХЕЛПЕР =================
  function prepCanvas(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(100, Math.round(rect.width));
    const h = Math.max(80, Math.round(rect.height || canvas.height));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  // ================= ПРАВА SCADA-ПАНЕЛЬ =================
  function drawPerifChart(h) {
    const { ctx, w, h: H } = prepCanvas(document.getElementById("cv-perif"));
    const vals = D.perif_N12[h];
    const padL = 34, padR = 10, padT = 18, padB = 18;
    const pw = w - padL - padR, ph = H - padT - padB;
    const ymax = 900;

    // Сітка
    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    for (const gv of [0, 300, 600, 900]) {
      const y = padT + ph * (1 - gv / ymax);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(String(gv), padL - 4, y + 3);
    }

    // Лінія + значення над точками (як у "Температурні зонди" на фото)
    const pts = [];
    for (let i = 0; i < 12; i++) {
      const v = vals[i];
      const x = padL + (i + 0.5) * (pw / 12);
      ctx.fillStyle = "#94a3b8"; ctx.textAlign = "center";
      ctx.fillText("N" + (i + 1), x, H - 5);
      if (v !== null && v >= 0 && v <= 1200) {
        const y = padT + ph * (1 - Math.min(ymax, v) / ymax);
        pts.push({ x, y, v });
      }
    }
    if (pts.length > 1) {
      ctx.strokeStyle = "#f59e0b"; ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.stroke();
    }
    for (const p of pts) {
      ctx.fillStyle = p.v > 650 ? "#ef4444" : "#38bdf8";
      ctx.beginPath(); ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#f8fafc"; ctx.font = "9.5px Consolas"; ctx.textAlign = "center";
      ctx.fillText(Math.round(p.v), p.x, Math.max(10, p.y - 6));
    }
    document.getElementById("val-perif-mean").textContent = "сер. " + fmt(D.tech.T_perif_mean[h], 0) + " °C";
  }

  function drawTuyeresChart(h) {
    const { ctx, w, h: H } = prepCanvas(document.getElementById("cv-tuyeres"));
    const isPci = S.tuyMode === "pci";
    const vals = isPci ? D.tuyeres_PCI[h] : D.tuyeres_dT[h];
    const ymax = isPci ? 1200 : 24;
    const padL = 34, padR = 8, padT = 12, padB = 18;
    const pw = w - padL - padR, ph = H - padT - padB;

    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    const ticks = isPci ? [0, 400, 800, 1200] : [0, 8, 16, 24];
    for (const gv of ticks) {
      const y = padT + ph * (1 - gv / ymax);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(String(gv), padL - 4, y + 3);
    }

    const bw = pw / 20;
    let sum = 0, cnt = 0;
    for (let i = 0; i < 20; i++) {
      const v = vals[i];
      const x = padL + i * bw + 1.5;
      if (i % 2 === 0) {
        ctx.fillStyle = "#94a3b8"; ctx.textAlign = "center";
        ctx.fillText(String(i + 1), x + bw / 2 - 1, H - 5);
      }
      if (v !== null && isFinite(v) && v >= 0) {
        sum += v; cnt++;
        const bh = ph * Math.min(1, v / ymax);
        ctx.fillStyle = isPci ? (v < 100 ? "#64748b" : "#38bdf8") : (v > 14 ? "#ef4444" : "#22c55e");
        ctx.fillRect(x, padT + ph - bh, Math.max(3, bw - 3), bh);
      }
    }
    if (cnt > 0) {
      const avg = sum / cnt;
      const yAvg = padT + ph * (1 - Math.min(1, avg / ymax));
      ctx.strokeStyle = "#facc15"; ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(padL, yAvg); ctx.lineTo(w - padR, yAvg); ctx.stroke();
      ctx.setLineDash([]);
    }
    document.getElementById("tuy-title").textContent = isPci
      ? `20 фурм: ПВП (сума ${fmt(D.tech.PCI[h], 1)} т/год)`
      : `20 фурм: Перепад Δt фурм (сер. ${cnt ? fmt(sum / cnt, 1) : "—"} °C)`;
  }

  function drawZonesMini(h) {
    const { ctx, w, h: H } = prepCanvas(document.getElementById("cv-zones-mini"));
    const padL = 32, padR = 8, padT = 16, padB = 18;
    const pw = w - padL - padR, ph = H - padT - padB;
    const ymax = 24;
    const labels = ["Запл", "1р", "2р", "3р", "4р"];
    const stats = ZONES.map((zk) => zoneHourStats(zk, h));

    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    for (const gv of [0, 8, 16, 24]) {
      const y = padT + ph * (1 - gv / ymax);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(gv + "°", padL - 3, y + 3);
    }

    const colW = pw / 5;
    for (let i = 0; i < 5; i++) {
      const z = D.zones[ZONES[i]];
      const st = stats[i];
      const cx = padL + (i + 0.5) * colW;
      // Проєкт (контур)
      const hDes = ph * Math.min(1, z.design.dT / ymax);
      ctx.fillStyle = "rgba(148,163,184,0.22)";
      ctx.fillRect(cx - colW * 0.34, padT + ph - hDes, colW * 0.30, hDes);
      // Факт
      if (st.dT !== null) {
        const hAct = ph * Math.min(1, st.dT / ymax);
        const hot = (i === 4 && st.dT > 15) || (i === 3 && st.dT > 10) || (i === 0 && st.dT > 9);
        ctx.fillStyle = hot ? "#ef4444" : (i === 1 ? "#22c55e" : "#38bdf8");
        ctx.fillRect(cx + colW * 0.02, padT + ph - hAct, colW * 0.32, hAct);
        ctx.fillStyle = "#f8fafc"; ctx.textAlign = "center"; ctx.font = "10px Consolas";
        ctx.fillText(fmt(st.dT, 1), cx + colW * 0.18, padT + ph - hAct - 3);
      }
      // Якщо 3-й ряд — накладемо жовту мітку ВД!
      if (i === 3 && D.vd.z3_BiasOnly_kact[h] !== null) {
        const yVd = padT + ph * (1 - Math.min(1, D.vd.z3_BiasOnly_kact[h] / ymax));
        ctx.strokeStyle = "#facc15"; ctx.lineWidth = 2.2;
        ctx.beginPath(); ctx.moveTo(cx - 10, yVd); ctx.lineTo(cx + colW * 0.36, yVd); ctx.stroke();
      }
      ctx.fillStyle = "#cbd5e1"; ctx.textAlign = "center"; ctx.font = "10.5px Segoe UI";
      ctx.fillText(labels[i], cx, H - 4);
    }

    // KPI-блоки
    const pIn = D.tech.P_in[h];
    const pTop = pIn !== null ? pIn - 2.73 : null;
    document.getElementById("val-heat-5z").textContent = fmt(D.tech.heat_5z[h], 2) + " Гкал/год";
    document.getElementById("kpi-p").textContent = `${fmt(pIn, 2)} / ${fmt(pTop, 2)}`;
    document.getElementById("kpi-p").style.color = (pTop !== null && pTop < 1.45) ? "#ef4444" : "#f8fafc";
    document.getElementById("kpi-qt").textContent = `${fmt(D.tech.Q_tot[h], 0)} / ${fmt(D.tech.T_in[h], 1)}°`;
    document.getElementById("kpi-vd").textContent = `${fmt(stats[3].dT, 1)} / ${fmt(D.vd.z3_BiasOnly_kact[h], 1)}°`;
    document.getElementById("kpi-probes").textContent = `${fmt(D.tech.probe_L[h], 2)} / ${fmt(D.tech.probe_R[h], 2)}`;

    const tp = nearestTap(h);
    document.getElementById("kpi-charge").textContent = tp ? `${tp.charge || "—"} / №${tp.taphole || "—"}` : "—";
    document.getElementById("kpi-tap").textContent = tp ? `${fmt(tp.T_iron, 0)}° / ${fmt(tp.Si, 2)}%` : "—";

    // Журнал попереджень та станів Алгоритму 2
    const stCode = S.vdZ3 ? D.states.S_vd[h] : D.states.S_real[h];
    const hf = S.vdZ3 ? D.states.H_vd[h] : D.states.H_real[h];
    const gf = S.vdZ3 ? D.states.G_vd[h] : D.states.G_real[h];
    const jf = D.states.J_sec[h];
    document.getElementById("val-flags").textContent = `H=${hf}  G=${gf}  J_sec=${jf}`;

    const alarms = [];
    if (stCode === 1) alarms.push(["crit", "Пропуск годинного архіву БД АСКТП (Стан 1)", D.ts[h]]);
    if (stCode === 3) alarms.push(["crit", "СТАН 3: КРИТИЧНИЙ КОНФЛІКТ (H=1 і G=1) — виклик НС!", "Пріоритет"]);
    if (stats[4].dT !== null && stats[4].dT > 15) alarms.push(["warn", `Перегрів 4-го ряду: ΔT₄ = ${fmt(stats[4].dT, 2)} °C (> 15,0)`, "H=1"]);
    const dt3Chk = S.vdZ3 ? D.vd.z3_BiasOnly_kact[h] : stats[3].dT;
    if (dt3Chk !== null && dt3Chk > 10) alarms.push(["warn", `Перегрів 3-го ряду (${S.vdZ3 ? "ВД" : "факт"}): ΔT₃ = ${fmt(dt3Chk, 2)} °C (> 10,0)`, "H=1"]);
    if (stats[0].dT !== null && stats[0].dT > 9) alarms.push(["warn", `Перегрів заплечиків: ΔT_зп = ${fmt(stats[0].dT, 2)} °C (> 9,0)`, "H=1"]);
    if (jf) alarms.push(["warn", "Спрацював дедуплікований секторний стрибок J_sec (≥2 ТП > 25 °C/год)", "H=1"]);
    if (pIn !== null && pIn < 4.20) alarms.push(["crit", `Низький тиск входу: P_вх = ${fmt(pIn, 2)} атм (P_верх ≈ ${fmt(pTop, 2)})`, "G=1"]);

    // Підрахунок сирих викидів > 300 °C або < 0 на цю годину
    let highTCnt = 0, badRawCnt = 0;
    for (const zk of ZONES) {
      for (const v of D.zones[zk].T_raw[h]) {
        if (v !== null && v > 300 && v <= 450) highTCnt++;
        if (v !== null && (v < 0 || v > 450)) badRawCnt++;
      }
    }
    if (highTCnt > 0) alarms.push(["info", `Локальні піки T_тіла 300–450 °C: ${highTCnt} каналів (перевірте в 3D)`, "КВП"]);
    if (badRawCnt > 0) alarms.push(["info", `Сирі викиди ТП (<0 або >450 °C): ${badRawCnt} датчиків`, "Аудит"]);
    if (!alarms.length) alarms.push(["ok", "Штатний теплогідравлічний режим, критичних відхилень немає", "ОК"]);

    const listEl = document.getElementById("alarms-list");
    listEl.innerHTML = alarms.map(([t, msg, tag]) => `<div class="alarm-row alarm-${t}"><span>${msg}</span><b>${tag}</b></div>`).join("");
  }

  // ================= ВКЛАДКА 2: ПЕРЕРІЗИ & КУТОВИЙ ЗСУВ =================
  function computeZoneAngularCorr(zk, shiftPlates) {
    const z = D.zones[zk];
    // Кореляція між парами (T_plate, dT_circuit) по всьому місяцю (ПХ) для перевірки зсуву
    let sumR = 0, cntR = 0;
    for (let c = 0; c < z.n_circuits; c++) {
      const cNum = z.circuit_nums[c];
      // Яка плита відповідає контуру c при зсуві shiftPlates?
      const pIdx = ((cNum - 1 + shiftPlates) % z.n_plates + z.n_plates) % z.n_plates;
      if (BAD_T_SETS[zk].has(pIdx + 1)) continue;
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
      for (let hh = 0; hh < 744; hh++) {
        if (!D.is_fb_log[hh]) continue;
        const tv = z.T_raw[hh][pIdx];
        const dtv = z.dT_raw[hh][c];
        if (tv !== null && tv >= 0 && tv <= 450 && dtv !== null && dtv >= 0 && dtv <= 50) {
          sx += tv; sy += dtv; sxx += tv * tv; syy += dtv * dtv; sxy += tv * dtv; n++;
        }
      }
      if (n > 40) {
        const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
        if (den > 1e-6) { sumR += (n * sxy - sx * sy) / den; cntR++; }
      }
    }
    return cntR ? sumR / cntR : 0;
  }

  function drawSectionTab() {
    const zk = document.getElementById("sec-zone").value;
    const shift = parseInt(document.getElementById("sec-shift").value, 10);
    document.getElementById("sec-shift-val").textContent = (shift > 0 ? "+" : "") + shift;
    const rMean = computeZoneAngularCorr(zk, shift);
    const z = D.zones[zk];
    document.getElementById("sec-corr-info").textContent =
      `Сер. кореляція контур↔плита на ПХ: r = ${fmt(rMean, 3)} (оптимум БД: ${z.angular_shift_plates} плит)`;

    // 1. Полярна діаграма
    const { ctx, w, h: H } = prepCanvas(document.getElementById("cv-polar"));
    const cx = w / 2, cy = H / 2, R = Math.min(w, H) * 0.39;
    ctx.strokeStyle = "#223452"; ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75, 1.0]) {
      ctx.beginPath(); ctx.arc(cx, cy, R * frac, 0, Math.PI * 2); ctx.stroke();
    }
    const azLbls = [[0, "0° (1|36)"], [90, "90° (Q1|Q2)"], [180, "180° (Q2|Q3)"], [270, "270° (Q3|Q4)"]];
    ctx.font = "11px Segoe UI"; ctx.fillStyle = "#93c5fd"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const [deg, lbl] of azLbls) {
      const a = (deg - 90) * Math.PI / 180;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + R * Math.cos(a), cy + R * Math.sin(a)); ctx.stroke();
      ctx.fillText(lbl, cx + (R + 26) * Math.cos(a), cy + (R + 18) * Math.sin(a));
    }

    const n = z.n_plates;
    const tScale = 300, dtScale = 30;
    // Полігон T_тіла
    const drawPoly = (getter, maxV, strokeCol, fillCol) => {
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= n; i++) {
        const idx = i % n;
        const v = getter(idx);
        const ang = (((idx + 0.5) / n) * 360 - 90) * Math.PI / 180;
        const rr = R * Math.max(0, Math.min(1, (v || 0) / maxV));
        const x = cx + rr * Math.cos(ang), y = cy + rr * Math.sin(ang);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = fillCol; ctx.fill();
      ctx.strokeStyle = strokeCol; ctx.lineWidth = 2.2; ctx.stroke();
    };
    drawPoly((i) => getPlateData(zk, S.h, i, { shift }).tVal, tScale, "#f97316", "rgba(249,115,22,0.22)");
    drawPoly((i) => getPlateData(zk, S.h, i, { shift }).dtVal, dtScale, "#38bdf8", "rgba(56,189,248,0.18)");

    ctx.textAlign = "left"; ctx.font = "11px Segoe UI";
    ctx.fillStyle = "#f97316"; ctx.fillText("■ T тіла (шкала 0..300 °C)", 12, 16);
    ctx.fillStyle = "#38bdf8"; ctx.fillText("■ ΔT води (шкала 0..30 °C, зсув " + shift + ")", 12, 32);

    // 2. Лінійна розгортка поясу по номерах плит (T, dT, Q)
    const { ctx: c2, w: w2, h: H2 } = prepCanvas(document.getElementById("cv-sec-profiles"));
    const padL = 40, padR = 40, padT = 22, padB = 26;
    const pw = w2 - padL - padR, ph = H2 - padT - padB;
    c2.strokeStyle = "#1e2e4a"; c2.lineWidth = 1;
    for (let k = 0; k <= 4; k++) {
      const y = padT + ph * (k / 4);
      c2.beginPath(); c2.moveTo(padL, y); c2.lineTo(w2 - padR, y); c2.stroke();
      c2.fillStyle = "#f97316"; c2.font = "10px Consolas"; c2.textAlign = "right";
      c2.fillText(String(Math.round(tScale * (1 - k / 4))) + "°", padL - 4, y + 3);
      c2.fillStyle = "#38bdf8"; c2.textAlign = "left";
      c2.fillText(String(Math.round(dtScale * (1 - k / 4))) + "°", w2 - padR + 4, y + 3);
    }

    const stepX = pw / n;
    // Стовпчики ΔT
    for (let i = 0; i < n; i++) {
      const pd = getPlateData(zk, S.h, i, { shift });
      const x = padL + i * stepX;
      if (pd.dtVal !== null) {
        const bh = ph * Math.min(1, pd.dtVal / dtScale);
        c2.fillStyle = "rgba(56,189,248,0.45)";
        c2.fillRect(x + 1, padT + ph - bh, Math.max(2, stepX - 2), bh);
      }
      if (i % (n > 40 ? 4 : 3) === 0) {
        c2.fillStyle = "#94a3b8"; c2.textAlign = "center"; c2.font = "10px Consolas";
        c2.fillText("T" + (i + 1), x + stepX / 2, H2 - 8);
      }
    }
    // Лінія T_тіла
    c2.strokeStyle = "#f97316"; c2.lineWidth = 2.2;
    c2.beginPath();
    let inLine = false;
    for (let i = 0; i < n; i++) {
      const pd = getPlateData(zk, S.h, i, { shift });
      const x = padL + (i + 0.5) * stepX;
      if (pd.tVal !== null) {
        const y = padT + ph * (1 - Math.min(1, pd.tVal / tScale));
        if (!inLine) { c2.moveTo(x, y); inLine = true; } else c2.lineTo(x, y);
      } else { inLine = false; }
    }
    c2.stroke();
    document.getElementById("sec-polar-sub").textContent = `${z.label} • ${D.ts[S.h]}`;
    document.getElementById("sec-bar-sub").textContent = "Сині стовпчики: ΔT води • Помаранчева лінія: T тіла";
  }

  // ================= ВКЛАДКА 3: РЕНТГЕН КАНАЛІВ (ТЕПЛОКАРТА + НАКЛАДАННЯ) =================
  function drawXrayTab() {
    const zk = document.getElementById("xray-zone").value;
    const vr = document.getElementById("xray-var").value;
    const showRaw = document.getElementById("xray-raw").checked;
    const z = D.zones[zk];
    const mat = vr === "T" ? z.T_raw : (vr === "dT" ? z.dT_raw : z.Q_raw);
    const nCh = vr === "T" ? z.n_plates : z.n_circuits;
    const labels = vr === "T"
      ? Array.from({ length: nCh }, (_, i) => "T" + (i + 1))
      : z.circuit_nums.map((c) => (vr === "dT" ? "dT" : "Q") + c);

    const hmCv = document.getElementById("cv-xray-hm");
    const { ctx, w, h: H } = prepCanvas(hmCv);
    const padL = 44, padR = 10, padT = 8, padB = 22;
    const pw = w - padL - padR, ph = H - padT - padB;
    const vmax = vr === "T" ? 280 : (vr === "dT" ? 30 : 14);
    const rowH = ph / nCh;
    const colW = pw / 744;

    for (let c = 0; c < nCh; c++) {
      const y = padT + c * rowH;
      const num = vr === "T" ? c + 1 : z.circuit_nums[c];
      const isBad = (vr === "T" && BAD_T_SETS[zk].has(num)) || (vr === "Q" && BAD_Q_SETS[zk].has(num));
      for (let hh = 0; hh < 744; hh++) {
        const v = mat[hh][c];
        let col = "#1e293b";
        if (v === null) col = "#0f172a";
        else if (!showRaw && isBad) col = "#334155";
        else if (v < 0 || (vr === "T" && v > 450) || (vr === "dT" && v > 50) || (vr === "Q" && v > 30)) col = "#d946ef";
        else {
          const [r, g, b] = jetColor(Math.max(0, Math.min(1, v / vmax)));
          col = `rgb(${r},${g},${b})`;
        }
        ctx.fillStyle = col;
        ctx.fillRect(padL + hh * colW, y, Math.ceil(colW), Math.ceil(rowH));
      }
      if (nCh <= 24 || c % 2 === 0) {
        ctx.fillStyle = isBad ? "#f472b6" : "#cbd5e1";
        ctx.font = "9.5px Consolas"; ctx.textAlign = "right";
        ctx.fillText(labels[c], padL - 4, y + rowH * 0.72);
      }
    }

    // Вертикальна лінія поточного часу S.h
    const xNow = padL + (S.h + 0.5) * colW;
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(xNow, padT); ctx.lineTo(xNow, padT + ph); ctx.stroke();

    // Підписи днів знизу
    ctx.fillStyle = "#94a3b8"; ctx.font = "10px Consolas"; ctx.textAlign = "center";
    for (let d = 1; d <= 31; d += 3) {
      const x = padL + ((d - 1) * 24) * colW;
      ctx.fillText((d < 10 ? "0" : "") + d + ".01", x + 12, H - 6);
    }

    // Зберігаємо геометрію для hover/click
    hmCv._meta = { padL, padT, pw, ph, nCh, labels, zk, vr, mat };

    // Нижній графік накладання вибраних каналів
    drawXrayLines();
  }

  function drawXrayLines() {
    const cv = document.getElementById("cv-xray-lines");
    const { ctx, w, h: H } = prepCanvas(cv);
    const padL = 46, padR = 14, padT = 22, padB = 22;
    const pw = w - padL - padR, ph = H - padT - padB;
    const colors = ["#38bdf8", "#f97316", "#22c55e", "#e879f9", "#facc15", "#ef4444"];

    if (!S.xraySel.length) {
      ctx.fillStyle = "#94a3b8"; ctx.font = "13px Segoe UI"; ctx.textAlign = "center";
      ctx.fillText("Клікніть по рядку теплокарти вище або оберіть швидкий кейс", w / 2, H / 2);
      return;
    }

    // Автодіапазон по вибраних рядах
    let vmin = Infinity, vmax = -Infinity;
    const series = S.xraySel.map((item) => {
      const z = D.zones[item.zone];
      const mat = item.v === "T" ? z.T_raw : (item.v === "dT" ? z.dT_raw : z.Q_raw);
      const arr = new Array(744);
      for (let hh = 0; hh < 744; hh++) {
        const val = mat[hh][item.chIdx];
        arr[hh] = val;
        if (val !== null && isFinite(val) && Math.abs(val) < 1000) {
          if (val < vmin) vmin = val;
          if (val > vmax) vmax = val;
        }
      }
      return { ...item, arr };
    });
    if (!isFinite(vmin) || vmax <= vmin) { vmin = 0; vmax = 100; }
    const pad = (vmax - vmin) * 0.08 || 1;
    vmin -= pad; vmax += pad;

    // Сітка
    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    for (let k = 0; k <= 4; k++) {
      const v = vmin + (vmax - vmin) * (1 - k / 4);
      const y = padT + ph * (k / 4);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(fmt(v, 1), padL - 4, y + 3);
    }

    // Лінія поточного часу
    const xNow = padL + (S.h / 743) * pw;
    ctx.strokeStyle = "rgba(255,255,255,0.5)"; ctx.lineWidth = 1.2; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(xNow, padT); ctx.lineTo(xNow, padT + ph); ctx.stroke();
    ctx.setLineDash([]);

    series.forEach((s, si) => {
      const col = colors[si % colors.length];
      ctx.strokeStyle = col; ctx.lineWidth = 1.8;
      ctx.beginPath();
      let down = false;
      for (let hh = 0; hh < 744; hh++) {
        const v = s.arr[hh];
        if (v !== null && isFinite(v) && Math.abs(v) < 1000) {
          const x = padL + (hh / 743) * pw;
          const y = padT + ph * (1 - (v - vmin) / (vmax - vmin));
          if (!down) { ctx.moveTo(x, y); down = true; } else ctx.lineTo(x, y);
        } else { down = false; }
      }
      ctx.stroke();
      // Легенда зверху
      const stepL = Math.min(165, Math.floor(pw / Math.max(1, series.length)));
      ctx.fillStyle = col; ctx.font = "10.5px Consolas"; ctx.textAlign = "left";
      ctx.fillText(`■ ${s.label}: ${fmt(s.arr[S.h], 1)}`, padL + si * stepL, 14);
    });

    ctx.fillStyle = "#94a3b8"; ctx.font = "10px Consolas"; ctx.textAlign = "center";
    for (let d = 1; d <= 31; d += 3) {
      ctx.fillText((d < 10 ? "0" : "") + d + ".01", padL + ((d - 1) * 24 / 743) * pw + 12, H - 5);
    }
  }

  // ================= ВКЛАДКА 4: ТРЕНДИ SCADA =================
  function buildTrendPreset(preset) {
    if (preset === "z3_vd") {
      const real3 = Array.from({ length: 744 }, (_, hh) => zoneHourStats("z3", hh).dT);
      return {
        title: "3-й ряд: Реальний ΔT₃ vs «Сліпий» ВД M3-BiasOnly (0 % ЗЗ)",
        lines: [
          { label: "Реальний ΔT₃ (°C)", arr: real3, color: "#f8fafc", lw: 2.2 },
          { label: "ВД M3-BiasOnly k_act", arr: D.vd.z3_BiasOnly_kact, color: "#38bdf8", lw: 2.0 },
          { label: "ВД M3-BiasOnly k_des", arr: D.vd.z3_BiasOnly_kdes, color: "#22c55e", lw: 1.5, dash: [5, 3] },
        ],
        refY: 10.0,
      };
    }
    if (preset === "all5_dt") {
      const cols = ["#94a3b8", "#22c55e", "#a78bfa", "#f59e0b", "#ef4444"];
      return {
        title: "Усі 5 поясів: Середні перепади температур води ΔT (°C)",
        lines: ZONES.map((zk, i) => ({
          label: D.zones[zk].label,
          arr: Array.from({ length: 744 }, (_, hh) => zoneHourStats(zk, hh).dT),
          color: cols[i], lw: 1.8,
        })),
      };
    }
    if (preset === "all5_heat") {
      const cols = ["#94a3b8", "#22c55e", "#a78bfa", "#f59e0b", "#ef4444"];
      return {
        title: "Усі 5 поясів: Теплозйом поясів (Гкал/год) та сума",
        lines: [
          ...ZONES.map((zk, i) => ({
            label: D.zones[zk].label,
            arr: Array.from({ length: 744 }, (_, hh) => zoneHourStats(zk, hh).heat),
            color: cols[i], lw: 1.6,
          })),
          { label: "Разом 5 поясів", arr: D.tech.heat_5z, color: "#ffffff", lw: 2.2 },
        ],
      };
    }
    if (preset === "hyd") {
      return {
        title: "Гідравліка: Тиск на вході P_вх (атм) та розрахунковий P_верх (+22,8 м)",
        lines: [
          { label: "P_вх сер. (атм)", arr: D.tech.P_in, color: "#38bdf8", lw: 2.0 },
          { label: "P_верх ≈ P_вх − 2,73", arr: D.tech.P_in.map((v) => v !== null ? v - 2.73 : null), color: "#f97316", lw: 2.0 },
        ],
        refY: 1.45,
      };
    }
    if (preset === "blast") {
      return {
        title: "Дуття і периферія: Q_дуття (÷100), T_периф (÷20), ПВП (т/год)",
        lines: [
          { label: "Q_дуття / 100", arr: D.tech.Q_dutya.map((v) => v !== null ? v / 100 : null), color: "#38bdf8", lw: 1.8 },
          { label: "T_периф / 20", arr: D.tech.T_perif_mean.map((v) => v !== null ? v / 20 : null), color: "#f97316", lw: 1.8 },
          { label: "ПВП (т/год)", arr: D.tech.PCI, color: "#22c55e", lw: 1.8 },
        ],
      };
    }
    if (preset === "all5_t") {
      const cols = ["#94a3b8", "#22c55e", "#a78bfa", "#f59e0b", "#ef4444"];
      return {
        title: "Усі 5 поясів: Середня температура тіла плит (°C)",
        lines: ZONES.map((zk, i) => ({
          label: D.zones[zk].label,
          arr: Array.from({ length: 744 }, (_, hh) => zoneHourStats(zk, hh).T),
          color: cols[i], lw: 1.8,
        })),
      };
    }
    if (preset === "probes") {
      return {
        title: "Механічні зонди рівня засипу (м): Лівий та Правий",
        lines: [
          { label: "Лівий зонд (м)", arr: D.tech.probe_L, color: "#38bdf8", lw: 2.0 },
          { label: "Правий зонд (м)", arr: D.tech.probe_R, color: "#f59e0b", lw: 2.0 },
        ],
        refY: 2.5,
      };
    }
    // picked plate
    const pk = S.pickedPlate;
    const z = D.zones[pk.zoneKey];
    const pNum = pk.plateIdx + 1;
    const cIdx = circuitIdxForPlate(pk.zoneKey, pk.plateIdx, S.angComp ? z.angular_shift_plates : 0);
    return {
      title: `Зафіксована плита: ${z.label} T${pNum} / контур ${z.circuit_nums[cIdx]} (T÷10, ΔT, Q)`,
      lines: [
        { label: `T${pNum} / 10 (°C)`, arr: z.T_raw.map((r) => r[pk.plateIdx] !== null ? r[pk.plateIdx] / 10 : null), color: "#f97316", lw: 2.0 },
        { label: `dT${z.circuit_nums[cIdx]} (°C)`, arr: z.dT_raw.map((r) => r[cIdx]), color: "#38bdf8", lw: 2.0 },
        { label: `Q${z.circuit_nums[cIdx]} (м³/год)`, arr: z.Q_raw.map((r) => r[cIdx]), color: "#22c55e", lw: 1.6 },
      ],
    };
  }

  function drawMultiLineChart(canvasId, lblId, cfg) {
    const cv = document.getElementById(canvasId);
    const { ctx, w, h: H } = prepCanvas(cv);
    document.getElementById(lblId).textContent = cfg.title;
    const padL = 46, padR = 12, padT = 22, padB = 22;
    const pw = w - padL - padR, ph = H - padT - padB;

    // Підсвітка Повного ходу (темно-синій фон) і Стоянок
    const colW = pw / 744;
    for (let hh = 0; hh < 744; hh++) {
      if (D.is_fb_log[hh]) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
        ctx.fillRect(padL + hh * colW, padT, Math.ceil(colW), ph);
      } else if (D.tech.Q_dutya[hh] === null) {
        ctx.fillStyle = "rgba(239, 68, 68, 0.18)";
        ctx.fillRect(padL + hh * colW, padT, Math.ceil(colW), ph);
      }
    }

    let vmin = Infinity, vmax = -Infinity;
    for (const ln of cfg.lines) {
      for (const v of ln.arr) {
        if (v !== null && isFinite(v)) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
      }
    }
    if (!isFinite(vmin) || vmax <= vmin) { vmin = 0; vmax = 20; }
    const pad = (vmax - vmin) * 0.08 || 1;
    vmin -= pad; vmax += pad;

    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    for (let k = 0; k <= 4; k++) {
      const v = vmin + (vmax - vmin) * (1 - k / 4);
      const y = padT + ph * (k / 4);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(fmt(v, 1), padL - 4, y + 3);
    }

    if (cfg.refY !== undefined && cfg.refY >= vmin && cfg.refY <= vmax) {
      const yr = padT + ph * (1 - (cfg.refY - vmin) / (vmax - vmin));
      ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(padL, yr); ctx.lineTo(w - padR, yr); ctx.stroke();
      ctx.setLineDash([]);
    }

    cfg.lines.forEach((ln, li) => {
      ctx.strokeStyle = ln.color; ctx.lineWidth = ln.lw || 1.8;
      if (ln.dash) ctx.setLineDash(ln.dash);
      ctx.beginPath();
      let down = false;
      for (let hh = 0; hh < 744; hh++) {
        const v = ln.arr[hh];
        if (v !== null && isFinite(v)) {
          const x = padL + (hh / 743) * pw;
          const y = padT + ph * (1 - (v - vmin) / (vmax - vmin));
          if (!down) { ctx.moveTo(x, y); down = true; } else ctx.lineTo(x, y);
        } else { down = false; }
      }
      ctx.stroke();
      ctx.setLineDash([]);
      const stepL = Math.min(175, Math.floor(pw / Math.max(1, cfg.lines.length)));
      ctx.fillStyle = ln.color; ctx.font = "10.5px Consolas"; ctx.textAlign = "left";
      ctx.fillText(`■ ${ln.label}: ${fmt(ln.arr[S.h], 2)}`, padL + li * stepL, 14);
    });

    const xNow = padL + (S.h / 743) * pw;
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(xNow, padT); ctx.lineTo(xNow, padT + ph); ctx.stroke();

    ctx.fillStyle = "#94a3b8"; ctx.font = "10px Consolas"; ctx.textAlign = "center";
    for (let d = 1; d <= 31; d += 3) {
      ctx.fillText((d < 10 ? "0" : "") + d + ".01", padL + ((d - 1) * 24 / 743) * pw + 12, H - 5);
    }
    cv._meta = { padL, pw };
  }

  function drawTrendsTab() {
    drawMultiLineChart("cv-tr-top", "tr-top-lbl", buildTrendPreset(document.getElementById("tr-top-preset").value));
    drawMultiLineChart("cv-tr-bot", "tr-bot-lbl", buildTrendPreset(document.getElementById("tr-bot-preset").value));
  }

  // ================= ВКЛАДКА 5: ВИПУСКИ ЧАВУНУ ТА ЗОНДИ =================
  function drawTapsTab() {
    const chF = document.getElementById("tap-filter-charge").value;
    const hlF = document.getElementById("tap-filter-hole").value;
    const fbF = document.getElementById("tap-filter-fb").checked;

    const filtered = D.taps.filter((t) => {
      if (chF !== "ALL" && t.charge !== chF) return false;
      if (hlF !== "ALL" && String(t.taphole) !== hlF) return false;
      if (fbF && !t.is_fb) return false;
      return true;
    });
    document.getElementById("tap-count-lbl").textContent = `Показано: ${filtered.length} із ${D.taps.length} випусків`;

    const tbody = document.querySelector("#tbl-taps tbody");
    tbody.innerHTML = filtered.map((t) => {
      const sel = t.h_idx !== null && Math.abs(t.h_idx - S.h) <= 1 ? "row-selected" : "";
      const siCls = t.Si !== null && t.Si >= 0.74 ? "cell-hi2" : "";
      const chCls = t.charge === "ААКК" ? "cell-hi1" : "";
      return `<tr class="${sel}" data-h="${t.h_idx}">
        <td>${t.tap_num}</td><td style="text-align:left">${t.ts}</td><td>№${t.taphole || "—"}</td>
        <td class="${chCls}" style="text-align:left">${t.charge || "—"}</td>
        <td>${fmt(t.mass_t, 0)}</td><td>${fmt(t.T_iron, 0)}</td>
        <td class="${siCls}">${fmt(t.Si, 2)}</td><td>${fmt(t.MgO, 2)}</td><td>${fmt(t.bas, 2)}</td>
      </tr>`;
    }).join("");

    tbody.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => {
        const hi = parseInt(tr.dataset.h, 10);
        if (!isNaN(hi)) setHour(hi);
      });
    });

    // Графік T_чав, [Si] та 5-зонного теплозйому
    const { ctx, w, h: H } = prepCanvas(document.getElementById("cv-taps-chart"));
    const padL = 48, padR = 42, padT = 22, padB = 24;
    const pw = w - padL - padR, ph = H - padT - padB;
    const tMin = 1380, tMax = 1525;

    ctx.strokeStyle = "#1e2e4a"; ctx.lineWidth = 1;
    ctx.font = "10px Consolas"; ctx.fillStyle = "#8aa0c2"; ctx.textAlign = "right";
    for (const v of [1400, 1440, 1480, 1520]) {
      const y = padT + ph * (1 - (v - tMin) / (tMax - tMin));
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(v + "°", padL - 4, y + 3);
    }

    // 5-зонний теплозйом на фоні (права вісь 2..12 Гкал/год)
    ctx.strokeStyle = "rgba(239,68,68,0.65)"; ctx.lineWidth = 1.6;
    ctx.beginPath();
    let dn = false;
    for (let hh = 0; hh < 744; hh++) {
      const q5 = D.tech.heat_5z[hh];
      if (q5 !== null) {
        const x = padL + (hh / 743) * pw;
        const y = padT + ph * (1 - Math.max(0, Math.min(1, (q5 - 2) / 10)));
        if (!dn) { ctx.moveTo(x, y); dn = true; } else ctx.lineTo(x, y);
      } else dn = false;
    }
    ctx.stroke();

    // Точки випусків T_чав
    for (const t of filtered) {
      if (t.h_idx === null || t.T_iron === null) continue;
      const x = padL + (t.h_idx / 743) * pw;
      const y = padT + ph * (1 - Math.max(0, Math.min(1, (t.T_iron - tMin) / (tMax - tMin))));
      ctx.fillStyle = t.charge === "ААКК" ? "#f59e0b" : (t.charge === "КААК" ? "#22c55e" : "#38bdf8");
      ctx.beginPath(); ctx.arc(x, y, 3.3, 0, Math.PI * 2); ctx.fill();
    }

    const xNow = padL + (S.h / 743) * pw;
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(xNow, padT); ctx.lineTo(xNow, padT + ph); ctx.stroke();

    ctx.textAlign = "left"; ctx.font = "10.5px Segoe UI";
    ctx.fillStyle = "#f59e0b"; ctx.fillText("● ААКК", padL, 14);
    ctx.fillStyle = "#22c55e"; ctx.fillText("● КААК", padL + 64, 14);
    ctx.fillStyle = "#38bdf8"; ctx.fillText("● Інша шихта", padL + 128, 14);
    ctx.fillStyle = "#ef4444"; ctx.fillText("— Теплозйом 5 поясів (2..12 Гкал/год)", padL + 230, 14);
  }

  // ================= ВКЛАДКА 6: СИРІ ТАБЛИЦІ =================
  function drawRawTableTab() {
    const zk = document.getElementById("raw-zone").value;
    const vr = document.getElementById("raw-var").value;
    const day = parseInt(document.getElementById("raw-day").value, 10); // 1..31
    const z = D.zones[zk];
    const mat = vr === "T" ? z.T_raw : (vr === "dT" ? z.dT_raw : z.Q_raw);
    const cols = vr === "T"
      ? Array.from({ length: z.n_plates }, (_, i) => "T" + (i + 1))
      : z.circuit_nums.map((c) => (vr === "dT" ? "dT" : "Q") + c);

    const h0 = (day - 1) * 24, h1 = Math.min(744, h0 + 24);
    const thead = document.querySelector("#tbl-raw thead");
    const tbody = document.querySelector("#tbl-raw tbody");
    thead.innerHTML = "<tr><th>Дата/Час</th><th>Режим</th>" + cols.map((c) => `<th>${c}</th>`).join("") + "</tr>";

    let html = "";
    for (let hh = h0; hh < h1; hh++) {
      const sel = hh === S.h ? "row-selected" : "";
      html += `<tr class="${sel}" data-h="${hh}"><td style="text-align:left">${D.ts[hh]}</td><td style="text-align:left">${D.regime_log[hh] === "НЕ_ПОКРИТО" ? D.regime_restored[hh] : D.regime_log[hh]}</td>`;
      for (let j = 0; j < cols.length; j++) {
        const v = mat[hh][j];
        let cls = "";
        if (v === null) cls = "cell-nan";
        else if (v < 0) cls = "cell-neg";
        else if (vr === "T" && v > 450) cls = "cell-err";
        else if (vr === "T" && v > 300) cls = "cell-hi1";
        else if (vr === "dT" && v > 50) cls = "cell-err";
        else if (vr === "dT" && v > 30) cls = "cell-hi1";
        else if (vr === "Q" && v > 30) cls = "cell-err";
        html += `<td class="${cls}">${v === null ? "NaN" : fmt(v, vr === "T" ? 1 : 2)}</td>`;
      }
      html += "</tr>";
    }
    tbody.innerHTML = html;
    tbody.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => setHour(parseInt(tr.dataset.h, 10)));
    });
  }

  // ================= ГОЛОВНЕ ОНОВЛЕННЯ =================
  let viewer3D = null;

  function renderAll() {
    const h = S.h;
    document.getElementById("time-slider").value = h;
    document.getElementById("hdr-clock").textContent = D.ts[h];
    document.getElementById("tl-hour-badge").textContent = `Год ${h + 1} / 744`;

    const reg = D.regime_log[h];
    const regEl = document.getElementById("hdr-regime");
    regEl.textContent = reg === "НЕ_ПОКРИТО" ? D.regime_restored[h] : reg;
    regEl.className = "badge " + (D.is_fb_log[h] ? "badge-fb" : (reg.includes("Стоян") ? "badge-stop" : "badge-other"));

    const stCode = S.vdZ3 ? D.states.S_vd[h] : D.states.S_real[h];
    const stInfo = STATE_LABELS[stCode] || STATE_LABELS[7];
    const stEl = document.getElementById("hdr-state");
    stEl.textContent = stInfo.text;
    stEl.className = "badge " + stInfo.cls;
    document.getElementById("status-dot").style.background = stCode === 3 ? "#ef4444" : (stCode === 4 || stCode === 5 ? "#f59e0b" : "#22c55e");

    // 3D текстура + права панель
    if (S.activeTab === "tab-3d") {
      const za = build3DZoneArrays(h);
      const { vmin, vmax, title } = getLayerRange(S.layer, za);
      viewer3D.updateTexture(za, vmin, vmax, S.smooth);
      viewer3D.updateAuxData(
        S.tuyMode === "pci" ? D.tuyeres_PCI[h] : D.tuyeres_dT[h],
        S.tuyMode,
        D.tech.probe_L[h],
        D.tech.probe_R[h]
      );
      document.getElementById("cb-title").textContent = title;
      const ticksEl = document.getElementById("cb-ticks");
      ticksEl.innerHTML = [0, 0.25, 0.5, 0.75, 1.0].map((f) => `<span>${fmt(vmin + (vmax - vmin) * f, 1)}</span>`).join("");
      drawPerifChart(h);
      drawTuyeresChart(h);
      drawZonesMini(h);
    } else if (S.activeTab === "tab-section") {
      drawSectionTab();
    } else if (S.activeTab === "tab-xray") {
      drawXrayTab();
    } else if (S.activeTab === "tab-trends") {
      drawTrendsTab();
    } else if (S.activeTab === "tab-taps") {
      drawTapsTab();
    } else if (S.activeTab === "tab-table") {
      drawRawTableTab();
    }
  }

  function setHour(h) {
    S.h = Math.max(0, Math.min(743, h));
    const dayNum = Math.floor(S.h / 24) + 1;
    const rawDaySel = document.getElementById("raw-day");
    if (rawDaySel && parseInt(rawDaySel.value, 10) !== dayNum) rawDaySel.value = String(dayNum);
    renderAll();
  }

  function togglePlay() {
    S.playing = !S.playing;
    const btn = document.getElementById("btn-play");
    btn.textContent = S.playing ? "⏸ Pause" : "▶ Play";
    if (S.playTimer) { clearInterval(S.playTimer); S.playTimer = null; }
    if (S.playing) {
      const ms = parseInt(document.getElementById("sel-speed").value, 10);
      S.playTimer = setInterval(() => setHour((S.h + 1) % 744), ms);
    }
  }

  // ================= ІНІЦІАЛІЗАЦІЯ =================
  function init() {
    // Дні січня для сирих таблиць
    const rawDay = document.getElementById("raw-day");
    for (let d = 1; d <= 31; d++) {
      const opt = document.createElement("option");
      opt.value = String(d);
      opt.textContent = `${d < 10 ? "0" : ""}${d}.01.2026`;
      rawDay.appendChild(opt);
    }
    rawDay.value = "4";

    // Швидкі закладки епізодів
    const bmRow = document.getElementById("bookmarks-row");
    for (const bm of D.meta.key_bookmarks) {
      const b = document.createElement("button");
      b.className = "bm-btn";
      b.textContent = bm.label;
      b.title = bm.desc;
      b.addEventListener("click", () => setHour(bm.h_idx));
      bmRow.appendChild(b);
    }

    // 3D Viewer
    const ttEl = document.getElementById("tooltip-3d");
    viewer3D = new window.Furnace3DViewer(
      document.getElementById("three-container"),
      (hit) => {
        if (!hit) { ttEl.style.display = "none"; return; }
        const z = D.zones[hit.zoneKey];
        const pIdx = Math.floor(hit.u01 * z.n_plates) % z.n_plates;
        const pd = getPlateData(hit.zoneKey, S.h, pIdx, { useVD: S.vdZ3 });
        const statusTxt = pd.isBadT ? "КЛАС A/B (дефект ТП)" : (pd.isDupT ? "КЛАС C (дубль ТП)" : "АКТИВНА");
        ttEl.innerHTML = `
          <div class="tt-title">${z.label} • Плита T${pd.plateNum} (${Math.round(hit.azDeg)}°)</div>
          <div class="tt-grid">
            <span>T тіла (сире/оч.):</span><b>${fmt(pd.tRaw, 1)} / ${fmt(pd.tVal, 1)} °C</b>
            <span>Контур №${pd.circNum} ΔT:</span><b>${fmt(pd.dtRaw, 2)} / ${fmt(pd.dtVal, 2)} °C</b>
            <span>Витрата Q${pd.circNum}:</span><b>${fmt(pd.qRaw, 2)} м³/год</b>
            <span>Теплозйом q:</span><b>${fmt(pd.heatKw, 1)} кВт</b>
            <span>Швидкість dT/dt:</span><b>${fmt(pd.dTdt, 1)} °C/год</b>
            <span>Статус ТП:</span><b style="color:${pd.isBadT ? "#f472b6" : (pd.isDupT ? "#facc15" : "#4ade80")}">${statusTxt}</b>
          </div>`;
        ttEl.style.display = "block";
        ttEl.style.left = Math.min(hit.px + 14, document.getElementById("three-container").clientWidth - 235) + "px";
        ttEl.style.top = Math.max(8, hit.py - 10) + "px";
      },
      (hit) => {
        const z = D.zones[hit.zoneKey];
        const pIdx = Math.floor(hit.u01 * z.n_plates) % z.n_plates;
        S.pickedPlate = { zoneKey: hit.zoneKey, plateIdx: pIdx };
        document.getElementById("hint-3d").textContent =
          `Зафіксовано: ${z.label} T${pIdx + 1} (доступно у вкладці «Тренди SCADA» → Зафіксована плита)`;
      }
    );

    // Вкладки навігації
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        S.activeTab = btn.dataset.tab;
        document.getElementById(S.activeTab).classList.add("active");
        if (S.activeTab === "tab-3d") setTimeout(() => viewer3D.resize(), 20);
        renderAll();
      });
    });

    // Контроли 3D
    document.getElementById("sel-layer").addEventListener("change", (e) => { S.layer = e.target.value; renderAll(); });
    document.getElementById("chk-clean").addEventListener("change", (e) => { S.clean = e.target.checked; renderAll(); });
    document.getElementById("sel-dt-max").addEventListener("change", (e) => { S.dtMax = parseFloat(e.target.value); renderAll(); });
    document.getElementById("sel-t-max").addEventListener("change", (e) => { S.tMax = parseFloat(e.target.value); renderAll(); });
    document.getElementById("chk-fold").addEventListener("change", (e) => { S.folded = e.target.checked; viewer3D.setFolded(S.folded); });
    document.getElementById("chk-smooth").addEventListener("change", (e) => { S.smooth = e.target.checked; renderAll(); });
    document.getElementById("chk-ang-comp").addEventListener("change", (e) => { S.angComp = e.target.checked; renderAll(); });
    document.getElementById("chk-vd-z3").addEventListener("change", (e) => { S.vdZ3 = e.target.checked; renderAll(); });
    document.getElementById("chk-autoscale").addEventListener("change", (e) => { S.autoScale = e.target.checked; renderAll(); });
    document.getElementById("btn-reset-cam").addEventListener("click", () => viewer3D.resetCamera());

    // Фурми
    document.getElementById("btn-tuy-pci").addEventListener("click", () => {
      S.tuyMode = "pci";
      document.getElementById("btn-tuy-pci").classList.add("active");
      document.getElementById("btn-tuy-dt").classList.remove("active");
      renderAll();
    });
    document.getElementById("btn-tuy-dt").addEventListener("click", () => {
      S.tuyMode = "dt";
      document.getElementById("btn-tuy-dt").classList.add("active");
      document.getElementById("btn-tuy-pci").classList.remove("active");
      renderAll();
    });

    // Таймлайн
    document.getElementById("time-slider").addEventListener("input", (e) => setHour(parseInt(e.target.value, 10)));
    document.getElementById("btn-prev-h").addEventListener("click", () => setHour(S.h - 1));
    document.getElementById("btn-next-h").addEventListener("click", () => setHour(S.h + 1));
    document.getElementById("btn-play").addEventListener("click", togglePlay);
    document.getElementById("sel-speed").addEventListener("change", () => {
      if (S.playing) { togglePlay(); togglePlay(); }
    });

    // Вкладка 2 (Перерізи)
    document.getElementById("sec-zone").addEventListener("change", () => {
      document.getElementById("sec-shift").value = "0";
      drawSectionTab();
    });
    document.getElementById("sec-shift").addEventListener("input", drawSectionTab);
    document.getElementById("btn-sec-opt").addEventListener("click", () => {
      const zk = document.getElementById("sec-zone").value;
      document.getElementById("sec-shift").value = String(D.zones[zk].angular_shift_plates);
      drawSectionTab();
    });

    // Вкладка 3 (Рентген)
    ["xray-zone", "xray-var", "xray-raw"].forEach((id) => document.getElementById(id).addEventListener("change", drawXrayTab));
    document.getElementById("btn-xray-clear").addEventListener("click", () => { S.xraySel = []; drawXrayLines(); });
    const hmCv = document.getElementById("cv-xray-hm");
    hmCv.addEventListener("mousemove", (e) => {
      const m = hmCv._meta; if (!m) return;
      const r = hmCv.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const hh = Math.floor(((x - m.padL) / m.pw) * 744);
      const ch = Math.floor(((y - m.padT) / m.ph) * m.nCh);
      if (hh >= 0 && hh < 744 && ch >= 0 && ch < m.nCh) {
        document.getElementById("xray-hover-info").textContent = `${m.labels[ch]} @ ${D.ts[hh]} = ${fmt(m.mat[hh][ch], 2)}`;
      }
    });
    hmCv.addEventListener("click", (e) => {
      const m = hmCv._meta; if (!m) return;
      const r = hmCv.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const hh = Math.floor(((x - m.padL) / m.pw) * 744);
      const ch = Math.floor(((y - m.padT) / m.ph) * m.nCh);
      if (hh >= 0 && hh < 744 && ch >= 0 && ch < m.nCh) {
        if (S.xraySel.length >= 6) S.xraySel.shift();
        S.xraySel.push({ zone: m.zk, v: m.vr, chIdx: ch, label: `${m.zk.toUpperCase()} ${m.labels[ch]}` });
        setHour(hh);
      }
    });

    // Швидкі пресети Рентгену
    document.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pr = btn.dataset.preset;
        if (pr === "t21") {
          document.getElementById("xray-zone").value = "z3";
          document.getElementById("xray-var").value = "T";
          S.xraySel = [
            { zone: "z3", v: "T", chIdx: 20, label: "3р T21 (439°)" },
            { zone: "z3", v: "T", chIdx: 21, label: "3р T22 (дубль)" },
            { zone: "z3", v: "T", chIdx: 22, label: "3р T23 (дубль)" },
            { zone: "z3", v: "dT", chIdx: 10, label: "3р dT21 (вода)" },
          ];
          setHour(208);
        } else if (pr === "qdup3") {
          document.getElementById("xray-zone").value = "z3";
          document.getElementById("xray-var").value = "Q";
          S.xraySel = [
            { zone: "z3", v: "Q", chIdx: 10, label: "3р Q21" },
            { zone: "z3", v: "Q", chIdx: 14, label: "3р Q29 (≡Q21)" },
            { zone: "z3", v: "Q", chIdx: 15, label: "3р Q31 (0.5·Q21)" },
            { zone: "z3", v: "Q", chIdx: 2, label: "3р Q5" },
            { zone: "z3", v: "Q", chIdx: 3, label: "3р Q7 (≈2·Q5)" },
          ];
          drawXrayTab();
        } else if (pr === "qbad2") {
          document.getElementById("xray-zone").value = "z2";
          document.getElementById("xray-var").value = "Q";
          S.xraySel = [
            { zone: "z2", v: "Q", chIdx: 10, label: "2р Q21 (відмова)" },
            { zone: "z2", v: "Q", chIdx: 15, label: "2р Q31 (відмова)" },
            { zone: "z2", v: "Q", chIdx: 13, label: "2р Q27" },
            { zone: "z2", v: "Q", chIdx: 14, label: "2р Q29 (≡Q27)" },
          ];
          drawXrayTab();
        } else if (pr === "hot3") {
          document.getElementById("xray-zone").value = "z3";
          document.getElementById("xray-var").value = "T";
          S.xraySel = [
            { zone: "z3", v: "T", chIdx: 6, label: "3р T7 (Q1)" },
            { zone: "z3", v: "T", chIdx: 8, label: "3р T9 (Q1)" },
            { zone: "z3", v: "T", chIdx: 18, label: "3р T19 (Q3)" },
            { zone: "z3", v: "T", chIdx: 34, label: "3р T35 (Q4)" },
          ];
          drawXrayTab();
        }
      });
    });

    // Вкладка 4 (Тренди) — клік для переходу в часі
    ["tr-top-preset", "tr-bot-preset"].forEach((id) => document.getElementById(id).addEventListener("change", drawTrendsTab));
    ["cv-tr-top", "cv-tr-bot"].forEach((id) => {
      const cv = document.getElementById(id);
      cv.addEventListener("click", (e) => {
        const m = cv._meta; if (!m) return;
        const r = cv.getBoundingClientRect();
        const hh = Math.round(((e.clientX - r.left - m.padL) / m.pw) * 743);
        if (hh >= 0 && hh < 744) setHour(hh);
      });
    });

    // Вкладка 5 (Випуски)
    ["tap-filter-charge", "tap-filter-hole", "tap-filter-fb"].forEach((id) => document.getElementById(id).addEventListener("change", drawTapsTab));

    // Вкладка 6 (Сирі таблиці + експорт CSV)
    ["raw-zone", "raw-var", "raw-day"].forEach((id) => document.getElementById(id).addEventListener("change", drawRawTableTab));
    document.getElementById("btn-export-csv").addEventListener("click", () => {
      const zk = document.getElementById("raw-zone").value;
      const vr = document.getElementById("raw-var").value;
      const day = parseInt(document.getElementById("raw-day").value, 10);
      const z = D.zones[zk];
      const mat = vr === "T" ? z.T_raw : (vr === "dT" ? z.dT_raw : z.Q_raw);
      const cols = vr === "T" ? Array.from({ length: z.n_plates }, (_, i) => "T" + (i + 1)) : z.circuit_nums.map((c) => vr + c);
      const lines = ["ts,regime," + cols.join(",")];
      const h0 = (day - 1) * 24, h1 = Math.min(744, h0 + 24);
      for (let hh = h0; hh < h1; hh++) {
        lines.push(`${D.ts[hh]},${D.regime_log[hh]},` + mat[hh].map((v) => v === null ? "" : v).join(","));
      }
      const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `bf_${zk}_${vr}_day${day}.csv`;
      a.click();
    });

    window.addEventListener("resize", () => {
      if (S.activeTab === "tab-3d") viewer3D.resize();
      renderAll();
    });

    renderAll();
  }

  window.addEventListener("DOMContentLoaded", init);
})();
