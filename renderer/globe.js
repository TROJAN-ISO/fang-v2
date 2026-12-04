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
      STATIONS.forEach((s) => { this.state[s.id] = { mode: 'idle', until: 0, lastPacket: 0 }; });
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

    loop(t) {
      this.draw(t);
      this.raf = requestAnimationFrame(this.loop);
    }

    draw(t) {
      const c = this.canvas;
      if (!c.isConnected) return;
      const dpr = window.devicePixelRatio || 1;
      const W = c.clientWidth, H = c.clientHeight;
      if (!W || !H) return;
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
      const g = c.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const speed = this.reduce ? 0.25 : 1;
      const cx = W / 2, cy = H / 2 - 10;
      const R = Math.min(W * 0.62, H) * 0.3;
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
      const pos = (st) => [st.fx * W, st.fy * H];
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

      const strokePts = (pts, eq) => {
        for (let k = 0; k < pts.length - 1; k++) {
          const p = pts[k], q = pts[k + 1], front = p[2] < 0;
          g.strokeStyle = front || eq ? C.bright : C.dim;
          g.lineWidth = front ? (eq ? 2 : 1.4) : 1;
          g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
        }
      };
      for (let i = 0; i < 16; i++) {
        const lon = (Math.PI * 2 / 16) * i, pts = [];
        for (let j = 0; j < 37; j++) {
          const lat = -Math.PI / 2 + (Math.PI / 36) * j;
          pts.push(proj(R * Math.cos(lat) * Math.cos(lon), R * Math.sin(lat), R * Math.cos(lat) * Math.sin(lon), ang, tilt));
        }
        strokePts(pts, false);
      }
      for (let i = 1; i < 9; i++) {
        const lat = -Math.PI / 2 + (Math.PI / 9) * i, pts = [];
        for (let j = 0; j < 49; j++) {
          const lon = (Math.PI * 2 / 48) * j;
          pts.push(proj(R * Math.cos(lat) * Math.cos(lon), R * Math.sin(lat), R * Math.cos(lat) * Math.sin(lon), ang, tilt));
        }
        strokePts(pts, i === 4);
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
        g.fillStyle = C.fill; g.beginPath(); g.arc(p[0], p[1], r, 0, Math.PI * 2); g.fill();
        if (st.mode === 'working') {
          g.strokeStyle = C.bright; g.lineWidth = 2; g.beginPath(); g.arc(p[0], p[1], r, 0, Math.PI * 2); g.stroke();
          g.setLineDash([6, 8]); g.lineDashOffset = -t / 40; g.lineWidth = 1.5; g.beginPath(); g.arc(p[0], p[1], r + 7, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
        } else if (st.mode === 'blocked' || st.mode === 'error') {
          g.globalAlpha = 0.55 + 0.45 * Math.sin(t / 300);
          g.strokeStyle = st.mode === 'blocked' ? C.blocked : C.error; g.lineWidth = 2; g.setLineDash([4, 4]);
          g.beginPath(); g.arc(p[0], p[1], r, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
        } else { g.strokeStyle = C.idle; g.lineWidth = 1.5; g.beginPath(); g.arc(p[0], p[1], r, 0, Math.PI * 2); g.stroke(); }
        g.fillStyle = st.mode === 'idle' ? C.muted : st.mode === 'blocked' ? C.blocked : st.mode === 'error' ? C.error : '#FFB27A';
        g.font = '600 15px "Space Grotesk", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(s.init, p[0], p[1] + 1);
        g.fillStyle = C.text; g.font = '600 13px Inter, sans-serif'; g.fillText(s.id, p[0], p[1] + r + 16);
        g.fillStyle = C.muted; g.font = '400 11px Inter, sans-serif';
        g.fillText(st.mode === 'idle' ? s.sub : st.mode === 'error' ? 'error' : st.mode, p[0], p[1] + r + 31);
      }
    }
  }

  window.FangGlobe = Globe;
})();
