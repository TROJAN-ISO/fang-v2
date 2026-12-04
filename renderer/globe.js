'use strict';
// Port of the orange pygame globe to canvas. Stations around it light up from
// FANG's job signals; packets fly between the globe and whoever is working.
(function () {
  const C = { bright: '#FF7300', mid: '#B44100', dim: '#552000', glow: '#FFDC78', line: '#3A2A1E', idle: '#4A3D33', blocked: '#FFD27A', error: '#FF9A7A', text: '#F3EDE7', muted: '#A89A8E', fill: '#17120F' };
  const STATIONS = [
    { id: 'Jira', sub: 'GEEK tickets', fx: 0.13, fy: 0.15, init: 'J', inbound: true },
    { id: 'a1my', sub: 'planning', fx: 0.08, fy: 0.52, init: 'A' },
    { id: 'Raphael', sub: 'coding', fx: 0.2, fy: 0.86, init: 'R' },
    { id: 'Brief', sub: 'Downloads/sprint', fx: 0.46, fy: 0.87, init: 'B' },
    { id: 'pr-ready', sub: 'PR description', fx: 0.7, fy: 0.85, init: 'P' },
    { id: 'GitHub', sub: 'PRs', fx: 0.87, fy: 0.15, init: 'G', inbound: true },
    { id: 'Veronica', sub: 'reviewing', fx: 0.91, fy: 0.6, init: 'V' }
  ];

  class Globe {
    constructor(canvas) {
      this.canvas = canvas;
      this.reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.angle = 0;
      this.packets = [];
      this.state = {};
      STATIONS.forEach((s) => { this.state[s.id] = { mode: 'idle', until: 0, lastPacket: 0, spin: Math.random() * Math.PI * 2 }; });
      this.surface = Array.from({ length: 14 }, () => ({
        lat: (Math.random() * 2 - 1) * Math.PI / 2.2,
        lon: Math.random() * Math.PI * 2,
        sLon: [-0.03, -0.02, 0.02, 0.03][Math.floor(Math.random() * 4)],
        sLat: [-0.015, 0, 0, 0.015][Math.floor(Math.random() * 4)]
      }));
      this.orbits = Array.from({ length: 6 }, (_, i) => ({ a: (Math.PI * 2 / 6) * i, s: 0.025 + (i % 2) * 0.015, r: 1.14 + (i % 3) * 0.06, t: (-35 + i * 18) * Math.PI / 180 }));
      this.loop = this.loop.bind(this);
      this.raf = requestAnimationFrame(this.loop);
    }

    // signal: { agent, type: 'work' | 'done' | 'blocked' | 'error' | 'info' }
    signal(sig) {
      const st = this.state[sig.agent];
      if (!st) return;
      const now = performance.now();
      if (sig.type === 'work') {
        st.mode = 'working'; st.until = now + 8000;
        if (now - st.lastPacket > 220) { st.lastPacket = now; this.spawn(sig.agent); }
      } else if (sig.type === 'blocked') { st.mode = 'blocked'; st.until = Infinity; }
      else if (sig.type === 'error') { st.mode = 'error'; st.until = now + 15000; }
      else if (sig.type === 'done') { st.mode = 'idle'; st.until = 0; this.spawn(sig.agent); }
    }

    clearBlocked(agent) { if (this.state[agent]?.mode === 'blocked') this.state[agent].mode = 'idle'; }

    spawn(id) {
      const st = STATIONS.find((s) => s.id === id);
      if (!st || this.packets.length > 60) return;
      this.packets.push({ st, p: 0, v: 0.009 + Math.random() * 0.006, inbound: Boolean(st.inbound) });
    }

    stop() { cancelAnimationFrame(this.raf); }

    // Each station is a small spinning wireframe globe: slow and dim when idle,
    // fast and bright with orbiting sparks while working, frozen and pulsing
    // when it's blocked or failed.
    drawStation(g, x, y, r, st, t, speed) {
      const mode = st.mode;
      const col = { working: [C.bright, C.mid], idle: [C.idle, '#2A211B'], blocked: [C.blocked, '#5A4A2A'], error: [C.error, '#5A2E24'] }[mode];
      st.spin += ({ working: 0.05, idle: 0.006 }[mode] || 0) * speed;
      const pulse = mode === 'blocked' || mode === 'error' ? 0.55 + 0.45 * Math.sin(t / 300) : 1;

      if (mode === 'working') {
        const glow = g.createRadialGradient(x, y, r * 0.6, x, y, r * 1.9);
        glow.addColorStop(0, 'rgba(255,115,0,0.28)'); glow.addColorStop(1, 'rgba(255,115,0,0)');
        g.fillStyle = glow; g.beginPath(); g.arc(x, y, r * 1.9, 0, Math.PI * 2); g.fill();
      }
      g.fillStyle = C.fill; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();

      // Wireframe: 6 meridians and 3 parallels, front and back batched.
      const sr = r * 0.78, tilt = 0.38, ay = st.spin;
      const proj = (lat, lon) => {
        const px = sr * Math.cos(lat) * Math.cos(lon), py = sr * Math.sin(lat), pz = sr * Math.cos(lat) * Math.sin(lon);
        const x1 = px * Math.cos(ay) - pz * Math.sin(ay), z1 = pz * Math.cos(ay) + px * Math.sin(ay);
        return [x + x1, y + py * Math.cos(tilt) - z1 * Math.sin(tilt), z1 * Math.cos(tilt) + py * Math.sin(tilt)];
      };
      const front = new Path2D(), back = new Path2D();
      const line = (pts) => { for (let k = 0; k < pts.length - 1; k++) { const b = pts[k][2] < 0 ? front : back; b.moveTo(pts[k][0], pts[k][1]); b.lineTo(pts[k + 1][0], pts[k + 1][1]); } };
      for (let i = 0; i < 6; i++) line(Array.from({ length: 13 }, (_, j) => proj(-Math.PI / 2 + (Math.PI / 12) * j, (Math.PI / 6) * i)));
      for (const lat of [-0.6, 0, 0.6]) line(Array.from({ length: 19 }, (_, j) => proj(lat, (Math.PI * 2 / 18) * j)));
      g.globalAlpha = pulse;
      g.lineWidth = 0.8; g.strokeStyle = col[1]; g.stroke(back);
      g.lineWidth = 1.1; g.strokeStyle = col[0]; g.stroke(front);

      // Rim, plus a counter-rotating dashed halo while working.
      g.lineWidth = mode === 'idle' ? 1.5 : 2; g.strokeStyle = col[0];
      if (mode === 'blocked' || mode === 'error') g.setLineDash([4, 4]);
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      if (mode === 'working') {
        g.setLineDash([6, 8]); g.lineDashOffset = -t / 40; g.lineWidth = 1.2;
        g.beginPath(); g.arc(x, y, r + 7, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      }

      // Sparks on a tilted orbit: two fast ones while working, one slow when idle.
      const sparks = mode === 'working' ? 2 : mode === 'idle' ? 1 : 0;
      for (let k = 0; k < sparks; k++) {
        const a = st.spin * (mode === 'working' ? 1.6 : 3) + k * Math.PI;
        const ox = x + Math.cos(a) * r * 1.3, oy = y + Math.sin(a) * r * 0.45 - Math.cos(a) * r * 0.25;
        const behind = Math.sin(a) < 0 && Math.hypot(ox - x, oy - y) < r;
        if (behind) continue;
        g.fillStyle = mode === 'working' ? C.glow : C.idle;
        g.beginPath(); g.arc(ox, oy, mode === 'working' ? 2.6 : 1.6, 0, Math.PI * 2); g.fill();
      }
      g.globalAlpha = 1;
    }

    loop(t) {
      this.draw(t);
      this.raf = requestAnimationFrame(this.loop);
    }

    draw(t) {
      const c = this.canvas;
      if (!c.isConnected) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const W = c.clientWidth, H = c.clientHeight;
      if (!W || !H) return;
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
      const g = c.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const speed = this.reduce ? 0.25 : 1;
      const cx = W / 2, cy = H / 2 - 10;
      // Smaller globe leaves room for the station circles around it.
      const R = Math.min(W * 0.62, H) * 0.22;
      this.angle += 0.015 * speed;
      const ang = this.angle, tilt = 22 * Math.PI / 180;
      const proj = (x, y, z, ay, tx) => {
        const x1 = x * Math.cos(ay) - z * Math.sin(ay);
        const z1 = z * Math.cos(ay) + x * Math.sin(ay);
        const y2 = y * Math.cos(tx) - z1 * Math.sin(tx);
        const z2 = z1 * Math.cos(tx) + y * Math.sin(tx);
        const fov = R * 3.1, s = fov / (fov + z2);
        return [cx + x1 * s, cy + y2 * s, z2];
      };
      // Keep every station and its two label lines inside the canvas.
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const pos = (st) => [clamp(st.fx * W, 60, W - 60), clamp(st.fy * H, 34, H - 62)];
      const now = performance.now();
      for (const s of STATIONS) {
        const st = this.state[s.id];
        if ((st.mode === 'working' || st.mode === 'error') && now > st.until) st.mode = 'idle';
      }

      g.setLineDash([3, 6]); g.lineWidth = 1; g.strokeStyle = C.line;
      for (const s of STATIONS) {
        const p = pos(s);
        g.beginPath(); g.moveTo(cx, cy); g.quadraticCurveTo((cx + p[0]) / 2, Math.min(cy, p[1]) - 30, p[0], p[1]); g.stroke();
      }
      g.setLineDash([]);

      g.lineWidth = 1; g.strokeStyle = C.dim;
      g.beginPath(); g.arc(cx, cy, R * 1.33, 0, Math.PI * 2); g.stroke();
      g.lineWidth = 3; g.strokeStyle = C.mid;
      for (let i = 0; i < 4; i++) {
        const s0 = ang * 1.5 + i * Math.PI / 2;
        g.beginPath(); g.arc(cx, cy, R * 1.24, s0, s0 + 50 * Math.PI / 180); g.stroke();
      }

      // One path per line style instead of one stroke per segment: ~1000 stroke
      // calls a frame down to 4, which is what kept the window smooth.
      const buckets = { front: new Path2D(), frontEq: new Path2D(), back: new Path2D(), backEq: new Path2D() };
      const addPts = (pts, eq) => {
        for (let k = 0; k < pts.length - 1; k++) {
          const p = pts[k], q = pts[k + 1];
          const b = buckets[(p[2] < 0 ? 'front' : 'back') + (eq ? 'Eq' : '')];
          b.moveTo(p[0], p[1]); b.lineTo(q[0], q[1]);
        }
      };
      for (let i = 0; i < 16; i++) {
        const lon = (Math.PI * 2 / 16) * i, pts = [];
        for (let j = 0; j < 37; j++) {
          const lat = -Math.PI / 2 + (Math.PI / 36) * j;
          pts.push(proj(R * Math.cos(lat) * Math.cos(lon), R * Math.sin(lat), R * Math.cos(lat) * Math.sin(lon), ang, tilt));
        }
        addPts(pts, false);
      }
      for (let i = 1; i < 9; i++) {
        const lat = -Math.PI / 2 + (Math.PI / 9) * i, pts = [];
        for (let j = 0; j < 49; j++) {
          const lon = (Math.PI * 2 / 48) * j;
          pts.push(proj(R * Math.cos(lat) * Math.cos(lon), R * Math.sin(lat), R * Math.cos(lat) * Math.sin(lon), ang, tilt));
        }
        addPts(pts, i === 4);
      }
      for (const [key, color, width] of [['back', C.dim, 1], ['backEq', C.bright, 1], ['front', C.bright, 1.4], ['frontEq', C.bright, 2]]) {
        g.strokeStyle = color; g.lineWidth = width; g.stroke(buckets[key]);
      }

      for (const n of this.surface) {
        n.lon += n.sLon * speed; n.lat += n.sLat * speed;
        if (Math.abs(n.lat) > Math.PI / 2.2) n.sLat *= -1;
        const p = proj(R * Math.cos(n.lat) * Math.cos(n.lon), R * Math.sin(n.lat), R * Math.cos(n.lat) * Math.sin(n.lon), ang, tilt);
        if (p[2] < 10) {
          g.lineWidth = 1; g.strokeStyle = C.bright; g.beginPath(); g.arc(p[0], p[1], 5, 0, Math.PI * 2); g.stroke();
          g.fillStyle = C.glow; g.beginPath(); g.arc(p[0], p[1], 2, 0, Math.PI * 2); g.fill();
        }
      }
      for (const o of this.orbits) {
        o.a += o.s * speed;
        const r = R * o.r, p = proj(r * Math.cos(o.a), 0, r * Math.sin(o.a), 0, o.t);
        if (p[2] < 40) {
          g.lineWidth = 1; g.strokeStyle = C.mid; g.beginPath(); g.arc(p[0], p[1], 6, 0, Math.PI * 2); g.stroke();
          g.fillStyle = C.glow; g.beginPath(); g.arc(p[0], p[1], 3, 0, Math.PI * 2); g.fill();
        } else { g.fillStyle = C.dim; g.beginPath(); g.arc(p[0], p[1], 2, 0, Math.PI * 2); g.fill(); }
      }

      // Working stations keep a steady stream of packets.
      for (const s of STATIONS) {
        const st = this.state[s.id];
        if (st.mode === 'working' && now - st.lastPacket > (this.reduce ? 1600 : 500)) { st.lastPacket = now; this.spawn(s.id); }
      }
      this.packets = this.packets.filter((pk) => pk.p < 1);
      for (const pk of this.packets) {
        pk.p += pk.v * speed;
        const sp = pos(pk.st);
        const a0 = pk.inbound ? sp : [cx, cy], a1 = pk.inbound ? [cx, cy] : sp;
        const ctl = [(cx + sp[0]) / 2, Math.min(cy, sp[1]) - 30];
        for (let k = 0; k < 6; k++) {
          const u = Math.max(0, pk.p - k * 0.018);
          const x = (1 - u) * (1 - u) * a0[0] + 2 * (1 - u) * u * ctl[0] + u * u * a1[0];
          const y = (1 - u) * (1 - u) * a0[1] + 2 * (1 - u) * u * ctl[1] + u * u * a1[1];
          g.globalAlpha = 1 - k / 6; g.fillStyle = C.glow;
          g.beginPath(); g.arc(x, y, 3.2 - k * 0.4, 0, Math.PI * 2); g.fill();
        }
        g.globalAlpha = 1;
      }

      for (const s of STATIONS) {
        const st = this.state[s.id], p = pos(s), r = 26;
        this.drawStation(g, p[0], p[1], r, st, t, speed);
        g.fillStyle = C.fill; g.beginPath(); g.arc(p[0], p[1], r * 0.42, 0, Math.PI * 2); g.fill();
        g.fillStyle = st.mode === 'idle' ? C.muted : st.mode === 'blocked' ? C.blocked : st.mode === 'error' ? C.error : '#FFB27A';
        g.font = '600 13px "Space Grotesk", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(s.init, p[0], p[1] + 1);
        g.fillStyle = C.text; g.font = '600 13px Inter, sans-serif'; g.fillText(s.id, p[0], p[1] + r + 16);
        g.fillStyle = C.muted; g.font = '400 11px Inter, sans-serif';
        g.fillText(st.mode === 'idle' ? s.sub : st.mode === 'error' ? 'error' : st.mode, p[0], p[1] + r + 31);
      }
    }
  }

  window.FangGlobe = Globe;
})();
