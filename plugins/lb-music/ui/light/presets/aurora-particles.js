/* LeagueBuddy 轻量背景预设 — 极光粒子
 * 经典脚本（无 import/export），注册到 window.LightPresetRegistry。
 * 视觉数据全部来自 frame.analysis（真实音频分析）：bass/mid/treble/energy/beat + bands(48) + wave(32)。
 */
(function () {
  'use strict';

  window.LightPresetRegistry = window.LightPresetRegistry || {};

  var BAR_COUNT = 120;
  var MAX_PARTICLES = 120;
  var ACCENT_RGB = '79, 227, 193';
  var BLUE_RGB = '63, 112, 255';
  var PURPLE_RGB = '145, 92, 255';

  function clamp01(v) {
    v = Number(v);
    if (!isFinite(v)) return 0;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function clampValue(v, min, max, fallback) {
    var n = Number(v);
    if (!isFinite(n)) return fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  window.LightPresetRegistry['aurora-particles'] = {
    id: 'aurora-particles',
    name: '极光粒子',
    description: '极光光团、节拍光环、环形频谱与漂浮粒子',
    create: function (env) {
      env = env || {};
      var bars = new Float32Array(BAR_COUNT);
      var particles = [];
      for (var i = 0; i < MAX_PARTICLES; i += 1) {
        particles.push({
          x: Math.random(),
          y: Math.random(),
          r: 0.8 + Math.random() * 1.8,
          vx: (Math.random() - 0.5) * 0.0008,
          vy: -0.0006 - Math.random() * 0.0012,
          phase: Math.random() * Math.PI * 2,
          speed: 0.4 + Math.random() * 1.2,
        });
      }
      var W = 1;
      var H = 1;

      function blob(ctx, x, y, radius, rgb, alpha) {
        var g = ctx.createRadialGradient(x, y, 0, x, y, radius);
        g.addColorStop(0, 'rgba(' + rgb + ',' + alpha.toFixed(3) + ')');
        g.addColorStop(0.55, 'rgba(' + rgb + ',' + (alpha * 0.42).toFixed(3) + ')');
        g.addColorStop(1, 'rgba(' + rgb + ',0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }

      function sampleBand(bands, norm) {
        if (!bands || !bands.length) return 0;
        var pos = norm * (bands.length - 1);
        var i0 = Math.floor(pos);
        var i1 = Math.min(bands.length - 1, i0 + 1);
        var f = pos - i0;
        return clamp01((Number(bands[i0]) || 0) * (1 - f) + (Number(bands[i1]) || 0) * f);
      }

      function resize(w, h) {
        W = Math.max(1, Number(w) || 1);
        H = Math.max(1, Number(h) || 1);
      }

      function draw(frame) {
        if (!frame || !frame.ctx) return;
        var ctx = frame.ctx;
        var w = Number(frame.w) || W;
        var h = Number(frame.h) || H;
        var t = Number(frame.t) || 0;
        var dt = Math.min(0.1, Math.max(0.001, Number(frame.dt) || 0.016));
        var analysis = frame.analysis || {};
        var settings = frame.settings || {};
        var reduced = !!frame.reducedMotion;

        var intensity = clampValue(settings.intensity, 0.4, 1.6, 1);
        var particleTarget = Math.round(clampValue(settings.particleCount, 0, 120, 46));
        if (reduced) particleTarget = Math.min(particleTarget, 16);

        var bass = clamp01(clamp01(analysis.bass) * intensity);
        var mid = clamp01(clamp01(analysis.mid) * intensity);
        var treb = clamp01(clamp01(analysis.treble) * intensity);
        var energy = clamp01(clamp01(analysis.energy) * intensity);
        var beat = clamp01(analysis.beat);
        var bands = analysis.bands;
        var wave = analysis.wave;

        // 深色底 + 中心柔和底色
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = '#090b10';
        ctx.fillRect(0, 0, w, h);

        var base = ctx.createRadialGradient(w * 0.62, h * 0.44, 20, w * 0.62, h * 0.44, Math.max(w, h) * 0.72);
        base.addColorStop(0, 'rgba(24, 38, 48, 0.72)');
        base.addColorStop(0.55, 'rgba(12, 17, 25, 0.4)');
        base.addColorStop(1, 'rgba(6, 8, 12, 0)');
        ctx.fillStyle = base;
        ctx.fillRect(0, 0, w, h);

        var cx = w * 0.63;
        var cy = h * 0.44;
        var drift = reduced ? 0 : 1;
        // 尺度系数：大窗口约 1.2，小预览约 0.5
        var scale = Math.max(0.5, Math.min(w / 1600, h / 900));
        var blobBase = Math.max(120, Math.min(w * 0.30, h * 0.62));

        // 3 个极光光团：低频/中频/高频分别驱动呼吸与漂移
        ctx.globalCompositeOperation = 'lighter';
        blob(
          ctx,
          cx + Math.sin(t * 0.21) * w * 0.13 * drift,
          cy + Math.cos(t * 0.17) * h * 0.10 * drift,
          blobBase + bass * 150 * scale,
          ACCENT_RGB,
          Math.min(0.7, (0.10 + bass * 0.13 + beat * 0.05) * intensity)
        );
        blob(
          ctx,
          w * 0.26 + Math.cos(t * 0.19 + 1.4) * w * 0.10 * drift,
          h * 0.70 + Math.sin(t * 0.23) * h * 0.08 * drift,
          blobBase * 0.9 + mid * 130 * scale,
          BLUE_RGB,
          Math.min(0.7, (0.08 + mid * 0.12) * intensity)
        );
        blob(
          ctx,
          w * 0.88 + Math.sin(t * 0.16 + 2.1) * w * 0.08 * drift,
          h * 0.22 + Math.cos(t * 0.2 + 0.6) * h * 0.08 * drift,
          blobBase * 0.8 + treb * 110 * scale,
          PURPLE_RGB,
          Math.min(0.7, (0.07 + treb * 0.10) * intensity)
        );

        // 节拍光环
        for (var ring = 0; ring < 3; ring += 1) {
          var r = (128 + ring * 58 + bass * 34 + beat * (26 + ring * 8)) * scale;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(79, 227, 193, ' + Math.max(0, Math.min(1, (0.055 + beat * 0.10 - ring * 0.012) * intensity)).toFixed(3) + ')';
          ctx.lineWidth = Math.max(0.8, (1.2 + beat * 0.8) * Math.min(1, scale));
          ctx.stroke();
        }

        // 环形频谱：120 根细条由 analysis.bands(48) 插值
        var baseR = (142 + bass * 26) * scale;
        for (var bi = 0; bi < BAR_COUNT; bi += 1) {
          var angle = (bi / BAR_COUNT) * Math.PI * 2 - Math.PI / 2;
          var norm = bi / (BAR_COUNT - 1);
          var targetVal = sampleBand(bands, norm);
          bars[bi] += (targetVal - bars[bi]) * Math.min(1, dt * 14);
          var value = bars[bi];
          var inner = baseR + (bi % 2 === 0 ? 0 : 4 * scale);
          var len = (5 + value * 92 + beat * 6) * scale;
          var x1 = cx + Math.cos(angle) * inner;
          var y1 = cy + Math.sin(angle) * inner;
          var x2 = cx + Math.cos(angle) * (inner + len);
          var y2 = cy + Math.sin(angle) * (inner + len);
          var hue = 162 + 76 * (0.5 + 0.5 * Math.sin(angle * 1.2 + t * 0.15));
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.strokeStyle = 'hsla(' + hue.toFixed(1) + ', 86%, 66%, ' + Math.min(1, (0.14 + value * 0.42) * intensity).toFixed(3) + ')';
          ctx.lineWidth = Math.max(1, (1.5 + value * 1.5) * Math.min(1, scale));
          ctx.lineCap = 'round';
          ctx.stroke();
        }

        // 底部波形线：直接使用 analysis.wave(32)
        if (wave && wave.length) {
          ctx.beginPath();
          var yBase = h * 0.84;
          var amp = (8 + energy * 42) * scale;
          var count = wave.length;
          for (var wi = 0; wi < count; wi += 1) {
            var x = (wi / (count - 1)) * w;
            var v = Math.max(-1, Math.min(1, Number(wave[wi]) || 0));
            var y = yBase + v * amp;
            if (wi === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = 'rgba(79, 227, 193, ' + Math.min(1, (0.10 + energy * 0.22) * intensity).toFixed(3) + ')';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }

        // 漂浮粒子：数量由 settings.particleCount 控制，高频闪烁
        for (var pi = 0; pi < particleTarget; pi += 1) {
          var p = particles[pi];
          if (drift) {
            p.x += p.vx * dt * 60 * intensity + Math.sin(t * p.speed + p.phase) * 0.00012;
            p.y += p.vy * dt * 60 * (0.6 + 0.4 * intensity);
            if (p.y < -0.03) { p.y = 1.03; p.x = Math.random(); }
            if (p.x < -0.03) p.x = 1.03;
            if (p.x > 1.03) p.x = -0.03;
          }
          var twinkle = 0.5 + 0.5 * Math.sin(t * (1.2 + p.speed) + p.phase);
          var alpha = Math.min(0.75, (0.10 + twinkle * 0.20 + treb * 0.35) * intensity);
          ctx.beginPath();
          ctx.arc(p.x * w, p.y * h, p.r * (1 + treb * 0.6), 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(196, 244, 238, ' + alpha.toFixed(3) + ')';
          ctx.fill();
        }

        ctx.globalCompositeOperation = 'source-over';
      }

      function destroy() {
        bars.fill(0);
        particles.length = 0;
      }

      return {
        resize: resize,
        draw: draw,
        destroy: destroy,
      };
    },
  };
})();
