/* ============================================================
   AltText Magic — Screencast 本机预览控件
   ------------------------------------------------------------
   只在「通过 http:// 打开」时启用；出片流程用 file:// 加载，
   本文件会立即 return，DOM 与渲染结果不受任何影响。

   能力：播放/暂停、拖动时间轴、按场景跳转、逐帧步进、全屏。
   ============================================================ */
(function () {
  const params = new URLSearchParams(location.search);
  const overHttp = location.protocol === 'http:' || location.protocol === 'https:';
  const enabled = params.has('preview') || (overHttp && !params.has('bare'));
  if (!enabled) return;
  if (!window.DEMO) {
    console.warn('[preview] window.DEMO 不存在，预览控件未启用');
    return;
  }

  const DUR = window.DEMO.duration;
  const SCENES = window.DEMO.scenes;
  const LABELS = {
    s0: '冷开场', s11: 'App Store', s12: '授权', s13: '首次扫描',
    s21: '扫描中', s22: '可离场', s23: '扫描结果', s24: '只读',
    s31: '预检', s32: '生成', s33: '候选审核', s34: '装饰性',
    s41: '影响面', s42: '写回', s43: '验证', s51: '历史·计费', s52: 'CTA',
  };

  /* ---------- 把 1920×1080 舞台等比缩放进窗口 ---------- */
  const css = document.createElement('style');
  css.textContent = `
    html,body{width:100%!important;height:100%!important;overflow:hidden!important;background:#0b0d10!important;}
    #viewport{position:fixed!important;left:50%!important;top:50%!important;
      transform-origin:center center!important;}
    #pv-bar{position:fixed;left:0;right:0;bottom:0;z-index:2147483000;
      display:flex;flex-direction:column;gap:8px;padding:9px 16px 10px;
      background:linear-gradient(to top,rgba(6,8,11,.98),rgba(6,8,11,.9));
      border-top:1px solid rgba(255,255,255,.12);
      font:13px/1.2 -apple-system,"Segoe UI",Inter,Arial,sans-serif;color:#e6e9ee;
      transition:opacity .2s linear;}
    #pv-bar.hidden{opacity:0;pointer-events:none;}
    #pv-row1,#pv-row2{display:flex;align-items:center;gap:14px;}
    #pv-play{width:34px;height:34px;flex:none;border-radius:8px;border:1px solid rgba(255,255,255,.2);
      background:rgba(255,255,255,.1);color:#fff;font-size:12px;cursor:pointer;line-height:1;}
    #pv-play:hover{background:rgba(255,255,255,.18);}
    #pv-track{position:relative;flex:1;min-width:0;height:34px;display:flex;align-items:center;cursor:pointer;}
    #pv-rail{position:absolute;left:0;right:0;height:4px;border-radius:2px;background:rgba(255,255,255,.18);}
    #pv-fill{position:absolute;left:0;height:4px;border-radius:2px;background:#5b9dff;}
    #pv-knob{position:absolute;width:12px;height:12px;margin-left:-6px;border-radius:50%;background:#fff;
      box-shadow:0 1px 4px rgba(0,0,0,.5);}
    #pv-ticks{position:absolute;left:0;right:0;height:100%;pointer-events:none;}
    #pv-ticks i{position:absolute;top:22px;width:1px;height:5px;background:rgba(255,255,255,.32);}
    #pv-time{flex:none;font-family:"Cascadia Mono",Consolas,monospace;font-size:12.5px;
      color:#cfd5de;min-width:118px;text-align:right;}
    #pv-scenes{display:flex;gap:6px;flex:1;min-width:0;overflow-x:auto;padding-bottom:2px;
      scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.25) transparent;}
    #pv-scenes::-webkit-scrollbar{height:6px;}
    #pv-scenes::-webkit-scrollbar-thumb{background:rgba(255,255,255,.22);border-radius:3px;}
    #pv-scenes button{flex:none;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.07);
      color:#c9d0da;font-size:12px;padding:6px 9px;border-radius:6px;cursor:pointer;white-space:nowrap;}
    #pv-scenes button:hover{background:rgba(255,255,255,.16);color:#fff;}
    #pv-scenes button.on{background:#5b9dff;border-color:#5b9dff;color:#06101f;font-weight:600;}
    #pv-hint{flex:none;font-size:11.5px;color:#7d8794;white-space:nowrap;}
    @media (max-width:1320px){#pv-hint{display:none;}}
  `;
  document.head.appendChild(css);

  /* ---------- 舞台缩放 ---------- */
  const vp = document.getElementById('viewport');
  const STAGE_W = 1920, STAGE_H = 1080;
  function fit() {
    // 每次都实测控件高度，避免首帧测量与字体加载后的高度差导致舞台被压住
    const h = bar && !bar.classList.contains('hidden') ? bar.offsetHeight : 0;
    const avail = window.innerHeight - h - 10;
    const s = Math.min(window.innerWidth / STAGE_W, avail / STAGE_H);
    vp.style.transform = `translate(-50%,-50%) scale(${s})`;
    vp.style.top = h ? `${Math.round((avail / 2) + 4)}px` : '50%';
  }

  /* ---------- 控件 ---------- */
  const bar = document.createElement('div');
  bar.id = 'pv-bar';
  bar.innerHTML = `
    <div id="pv-row1">
      <button id="pv-play" title="播放 / 暂停（空格）">▶</button>
      <div id="pv-track">
        <div id="pv-rail"></div>
        <div id="pv-fill"></div>
        <div id="pv-ticks"></div>
        <div id="pv-knob"></div>
      </div>
      <div id="pv-time">00:00.0 / 00:00.0</div>
      <div id="pv-hint">空格 播放 · ←/→ 1s · Shift 5s · , / . 逐帧 · F 全屏 · H 隐藏</div>
    </div>
    <div id="pv-row2">
      <div id="pv-scenes"></div>
    </div>
  `;
  document.body.appendChild(bar);

  const playBtn = bar.querySelector('#pv-play');
  const track = bar.querySelector('#pv-track');
  const fill = bar.querySelector('#pv-fill');
  const knob = bar.querySelector('#pv-knob');
  const ticks = bar.querySelector('#pv-ticks');
  const timeEl = bar.querySelector('#pv-time');
  const sceneBox = bar.querySelector('#pv-scenes');

  fit();
  // 控件高度会随字体加载/场景行换行变化，用 ResizeObserver 兜住，避免舞台被压住
  if (window.ResizeObserver) new ResizeObserver(() => fit()).observe(bar);
  requestAnimationFrame(fit);

  /* ---------- 时间格式化 ---------- */
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function fmt(t) {
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${pad(m)}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
  }

  /* ---------- 场景刻度与按钮 ---------- */
  SCENES.forEach((sc, i) => {
    const tick = document.createElement('i');
    tick.style.left = `${(sc.start / DUR) * 100}%`;
    ticks.appendChild(tick);

    const b = document.createElement('button');
    b.textContent = `${i + 1} ${LABELS[sc.id] || sc.id}`;
    b.dataset.start = String(sc.start);
    b.dataset.idx = String(i);
    b.title = `${sc.id} · ${fmt(sc.start)} – ${fmt(sc.start + sc.dur)}`;
    b.addEventListener('click', () => {
      playing = false;
      playBtn.textContent = '▶';
      setFrame(sc.start + 0.001);
      b.blur();
    });
    sceneBox.appendChild(b);
  });

  /* ---------- 状态 ---------- */
  let t = 0;
  let playing = false;
  let last = 0;
  let dragging = false;

  function paint() {
    const p = t / DUR;
    fill.style.width = `${p * 100}%`;
    knob.style.left = `${p * 100}%`;
    timeEl.textContent = `${fmt(t)} / ${fmt(DUR)}`;

    const cur = SCENES.findIndex((s) => t >= s.start && t < s.start + s.dur);
    const idx = cur === -1 ? SCENES.length - 1 : cur;
    Array.from(sceneBox.children).forEach((b, i) => {
      b.classList.toggle('on', i === idx);
    });
    const active = sceneBox.children[idx];
    if (active && !dragging) {
      const box = sceneBox.getBoundingClientRect();
      const rb = active.getBoundingClientRect();
      if (rb.left < box.left || rb.right > box.right) {
        sceneBox.scrollLeft = active.offsetLeft - sceneBox.clientWidth / 2 + active.offsetWidth / 2;
      }
    }
  }

  function setFrame(v) {
    t = Math.max(0, Math.min(DUR, v));
    window.DEMO.seek(t);
    paint();
  }

  function togglePlay() {
    playing = !playing;
    playBtn.textContent = playing ? '❚❚' : '▶';
    if (playing) {
      if (t >= DUR - 0.05) setFrame(0);
      last = performance.now();
      requestAnimationFrame(loop);
    }
  }

  function loop(now) {
    if (!playing) return;
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    t += dt;
    if (t >= DUR) {
      t = DUR;
      window.DEMO.seek(t);
      paint();
      playing = false;
      playBtn.textContent = '▶';
      return;
    }
    window.DEMO.seek(t);
    paint();
    requestAnimationFrame(loop);
  }

  /* ---------- 拖动 ---------- */
  function seekFromEvent(e) {
    const r = track.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    setFrame(p * DUR);
  }
  track.addEventListener('pointerdown', (e) => {
    dragging = true;
    playing = false;
    playBtn.textContent = '▶';
    track.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  track.addEventListener('pointermove', (e) => {
    if (dragging) seekFromEvent(e);
  });
  track.addEventListener('pointerup', (e) => {
    dragging = false;
    try { track.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  /* ---------- 键盘 ---------- */
  document.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 5 : 1;
    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        playing = false; playBtn.textContent = '▶';
        setFrame(t - step);
        break;
      case 'ArrowRight':
        e.preventDefault();
        playing = false; playBtn.textContent = '▶';
        setFrame(t + step);
        break;
      case ',':
        playing = false; playBtn.textContent = '▶';
        setFrame(t - 1 / 15);
        break;
      case '.':
        playing = false; playBtn.textContent = '▶';
        setFrame(t + 1 / 15);
        break;
      case 'h':
      case 'H':
        bar.classList.toggle('hidden');
        fit();
        break;
      case 'f':
      case 'F':
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
        break;
      default:
        break;
    }
  });

  playBtn.addEventListener('click', togglePlay);
  window.addEventListener('resize', fit);
  document.addEventListener('fullscreenchange', fit);

  /* ---------- 起步 ---------- */
  setFrame(0);
  console.log(`[preview] 就绪 · ${DUR}s · ${SCENES.length} 个场景`);
})();
