/* A small amount of motion within the paint. No dependencies or network calls. */
(() => {
  'use strict';
  const canvas = document.querySelector('#landscape');
  const toggle = document.querySelector('#motion-toggle');
  const label = toggle?.querySelector('.motion-label');
  if (!canvas) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const stillRequested = new URLSearchParams(window.location.search).get('motion') === 'off';
  let paused = reducedMotion.matches || stillRequested;
  let explicitlyToggled = false;
  let available = false;
  let raf = 0;
  let lastFrame = 0;
  let elapsed = 0;
  let theme = document.documentElement.dataset.theme === 'day' ? 'day' : 'night';
  let nightMix = theme === 'night' ? 1 : 0;
  let themeTransition = null;
  let draw = () => {};

  function updateControl() {
    canvas.dataset.motion = available && !paused ? 'playing' : 'paused';
    if (!toggle) return;
    toggle.disabled = !available;
    toggle.removeAttribute('aria-pressed');
    toggle.setAttribute('aria-label', available
      ? (paused ? 'Play landscape motion' : 'Pause landscape motion')
      : 'Landscape shown as a still painting');
    toggle.dataset.motion = available && !paused ? 'playing' : 'paused';
    if (label) label.textContent = available ? (paused ? 'Play motion' : 'Pause motion') : 'Still painting';
  }

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    lastFrame = 0;
  }

  function frame(now) {
    raf = 0;
    if (!available || (paused && !themeTransition) || document.hidden) return;
    if (!lastFrame) lastFrame = now - 1000 / 30;
    const delta = now - lastFrame;
    if (delta >= 1000 / 30) {
      if (!paused) elapsed += Math.min(delta, 80) / 1000;
      if (themeTransition) {
        const progress = Math.min(1, (now - themeTransition.started) / 420);
        const eased = progress * progress * (3 - 2 * progress);
        nightMix = themeTransition.from + (themeTransition.to - themeTransition.from) * eased;
        if (progress === 1) themeTransition = null;
      }
      lastFrame = now;
      draw(elapsed);
    }
    if (!paused || themeTransition) raf = requestAnimationFrame(frame);
  }

  function resume() {
    if (available && (!paused || themeTransition) && !document.hidden && !raf) raf = requestAnimationFrame(frame);
  }

  function settleTheme() {
    nightMix = theme === 'night' ? 1 : 0;
    themeTransition = null;
    if (available) draw(elapsed);
  }

  document.addEventListener('sidestream:themechange', (event) => {
    if (event.detail?.theme !== 'day' && event.detail?.theme !== 'night') return;
    theme = event.detail.theme;
    canvas.dataset.theme = theme;
    const target = theme === 'night' ? 1 : 0;
    if (!available || reducedMotion.matches || document.hidden) {
      settleTheme();
    } else {
      // Restart from the currently displayed blend, so rapid reversals never jump.
      themeTransition = nightMix === target ? null : {
        from: nightMix, to: target, started: performance.now()
      };
      resume();
    }
  });

  function fallback() {
    available = false;
    stop();
    canvas.style.opacity = '0';
    updateControl();
  }

  toggle?.addEventListener('click', () => {
    if (!available) return;
    explicitlyToggled = true;
    paused = !paused;
    if (paused && !themeTransition) stop(); else resume();
    updateControl();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stop();
      if (themeTransition) settleTheme();
    } else resume();
  });

  reducedMotion.addEventListener('change', (event) => {
    if (event.matches && themeTransition) settleTheme();
    if (explicitlyToggled || stillRequested) return;
    paused = event.matches;
    if (paused) stop(); else resume();
    updateControl();
  });

  canvas.dataset.theme = theme;
  updateControl();
  try {
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: false
    });
    if (!gl) return fallback();

    const vertex = `
      attribute vec2 a_position;
      varying vec2 v_uv;
      void main() {
        v_uv = vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5);
        gl_Position = vec4(a_position, 0.0, 1.0);
      }
    `;
    const fragment = `
      precision mediump float;
      uniform sampler2D u_day;
      uniform sampler2D u_night;
      uniform vec2 u_coverDay;
      uniform vec2 u_coverNight;
      uniform vec2 u_pixelDay;
      uniform vec2 u_pixelNight;
      uniform float u_time;
      uniform float u_nightMix;
      varying vec2 v_uv;
      vec3 paint(sampler2D painting, vec2 cover, vec2 pixel, float nocturne) {
        vec2 uv = (v_uv - 0.5) * cover + 0.5;
        vec3 original = texture2D(painting, uv).rgb;

        // The actual S-bend follows the painting from the horizon to lower right.
        float bend = mix(0.40, 0.88, smoothstep(0.69, 0.96, uv.y));
        float width = mix(0.025, 0.215, smoothstep(0.66, 1.0, uv.y));
        float riverShape = 1.0 - smoothstep(width * 0.62, width, abs(uv.x - bend));
        // The nocturne water is desaturated silver-blue; green bank paint stays fixed.
        float bluePaint = smoothstep(mix(-0.015, 0.005, nocturne), mix(0.07, 0.055, nocturne), original.b - original.r)
                        * smoothstep(mix(-0.025, -0.008, nocturne), mix(0.035, 0.025, nocturne), original.b - original.g);
        float river = riverShape * bluePaint * smoothstep(0.645, 0.72, uv.y);
        vec2 ripple = vec2(
          sin(uv.y * 155.0 + u_time * 0.72) * 3.625
          + sin(uv.y * 91.0 - uv.x * 28.0 - u_time * 0.43) * 1.625,
          sin(uv.x * 63.0 + uv.y * 48.0 + u_time * 0.50) * 1.15
        );

        // Moonlit cloud paint is warmer than the charcoal-blue sky, even in shadow.
        // Spatial masks leave the tree branches, open-sky stars and moon anchored.
        float luminance = dot(original, vec3(0.2126, 0.7152, 0.0722));
        float cloudWarmth = original.r / max(original.b, 0.01);
        float upperLeftCloud = 1.0 - smoothstep(0.70, 1.0,
          length((uv - vec2(0.27, 0.31)) / vec2(0.10, 0.075)));
        float lowerLeftCloud = 1.0 - smoothstep(0.70, 1.0,
          length((uv - vec2(0.285, 0.435)) / vec2(0.11, 0.065)));
        float leftClouds = max(upperLeftCloud, lowerLeftCloud)
                         * smoothstep(0.22, 0.25, uv.x);
        float rightClouds = smoothstep(0.69, 0.74, uv.x)
                          * (1.0 - smoothstep(0.27, 0.315, uv.y));
        float outsideMoon = smoothstep(1.0, 1.22,
          length((uv - vec2(0.934, 0.093)) / vec2(0.055, 0.09)));
        float cloud = max(leftClouds, rightClouds) * mix(1.0, outsideMoon, nocturne)
                    * smoothstep(mix(0.78, 0.58, nocturne), mix(0.95, 0.72, nocturne), cloudWarmth)
                    * smoothstep(mix(0.69, 0.095, nocturne), mix(0.85, 0.19, nocturne), luminance);
        vec2 drift = vec2(
          sin(u_time * 0.130 + uv.y * 3.0) * 4.5,
          sin(u_time * 0.098 + uv.x * 4.0) * 1.5
        );
        vec2 displacement = (ripple * river + drift * cloud) * pixel;
        return texture2D(painting, clamp(uv + displacement, 0.001, 0.999)).rgb;
      }
      void main() {
        vec3 day = paint(u_day, u_coverDay, u_pixelDay, 0.0);
        vec3 night = paint(u_night, u_coverNight, u_pixelNight, 1.0);
        gl_FragColor = vec4(mix(day, night, u_nightMix), 1.0);
      }
    `;

    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        throw new Error('Landscape shader could not compile.');
      }
      return shader;
    }

    const program = gl.createProgram();
    const vertexShader = compile(gl.VERTEX_SHADER, vertex);
    const fragmentShader = compile(gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Landscape program could not link.');
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const uniforms = {
      time: gl.getUniformLocation(program, 'u_time'),
      nightMix: gl.getUniformLocation(program, 'u_nightMix'),
      coverDay: gl.getUniformLocation(program, 'u_coverDay'),
      coverNight: gl.getUniformLocation(program, 'u_coverNight'),
      pixelDay: gl.getUniformLocation(program, 'u_pixelDay'),
      pixelNight: gl.getUniformLocation(program, 'u_pixelNight')
    };

    function loadPainting(src) {
      return new Promise((resolve, reject) => {
        const painting = new Image();
        painting.onload = () => resolve(painting);
        painting.onerror = reject;
        painting.src = src;
      });
    }

    Promise.all([
      loadPainting('/landing/assets/painted-stream.png'),
      loadPainting('/landing/assets/painted-stream-nocturne.png')
    ]).then(([day, night]) => {
      try {
        function upload(painting, unit, sampler, pixel) {
          const texture = gl.createTexture();
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, painting);
          gl.uniform1i(gl.getUniformLocation(program, sampler), unit);
          gl.uniform2f(pixel, 1 / painting.naturalWidth, 1 / painting.naturalHeight);
        }
        upload(day, 0, 'u_day', uniforms.pixelDay);
        upload(night, 1, 'u_night', uniforms.pixelNight);

        draw = (time) => {
          gl.uniform1f(uniforms.time, time);
          gl.uniform1f(uniforms.nightMix, nightMix);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        };
        function resize() {
          const bounds = canvas.getBoundingClientRect();
          const width = Math.max(1, bounds.width);
          const height = Math.max(1, bounds.height);
          const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
          canvas.width = Math.round(width * dpr);
          canvas.height = Math.round(height * dpr);
          gl.viewport(0, 0, canvas.width, canvas.height);
          const viewportAspect = width / height;
          [[day, uniforms.coverDay], [night, uniforms.coverNight]].forEach(([painting, cover]) => {
            const imageAspect = painting.naturalWidth / painting.naturalHeight;
            gl.uniform2f(cover,
              Math.min(1, viewportAspect / imageAspect),
              Math.min(1, imageAspect / viewportAspect));
          });
          draw(elapsed);
        }
        available = true;
        resize();
        canvas.style.opacity = '1';
        updateControl();
        if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
        else window.addEventListener('resize', resize, { passive: true });
        resume();
      } catch (_) {
        fallback();
      }
    }).catch(fallback);

    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      fallback();
    });
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', resume);
  } catch (_) {
    fallback();
  }
})();
