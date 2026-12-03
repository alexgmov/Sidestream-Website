(() => {
  'use strict';

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');

  const desktopAccountMedia = matchMedia('(min-width: 901px)');
  const profileToggle = document.querySelector('#profile-toggle');
  const loginDialog = document.querySelector('#login-dialog');
  if (profileToggle && loginDialog) {
    profileToggle.addEventListener('click', () => {
      if (!desktopAccountMedia.matches) return;
      loginDialog.showModal();
    });
    loginDialog.querySelector('.login-close')?.addEventListener('click', () => loginDialog.close());
    loginDialog.addEventListener('click', event => {
      if (event.target !== loginDialog) return;
      const bounds = loginDialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) loginDialog.close();
    });
    loginDialog.addEventListener('close', () => {
      const target = desktopAccountMedia.matches ? profileToggle : document.querySelector('.header .wordmark');
      target?.focus({ preventScroll: true });
    });
    desktopAccountMedia.addEventListener('change', () => {
      if (!desktopAccountMedia.matches && loginDialog.open) loginDialog.close();
    });
  }

  const mobileDownloadMedia = matchMedia('(max-width: 900px)');

  const workflow = document.querySelector('#features.workflow-section');
  const workflowSteps = Array.from(workflow?.querySelectorAll('[data-workflow-step]') || []);
  const workflowLinks = Array.from(workflow?.querySelectorAll('[data-step-link]') || []);
  if (workflowSteps.length && workflowLinks.length) {
    let workflowFrame = 0;
    let activeStep = null;

    function updateWorkflowStep() {
      workflowFrame = 0;
      const center = document.documentElement.clientHeight * 0.35;
      let selected = workflowSteps[0];
      let nearestEdge = Infinity;
      let nearestCenter = Infinity;
      for (const step of workflowSteps) {
        const bounds = step.getBoundingClientRect();
        // Follow the upper reading area, then the nearest step between cards.
        const edgeDistance = Math.max(bounds.top - center, center - bounds.bottom, 0);
        const centerDistance = Math.abs((bounds.top + bounds.bottom) / 2 - center);
        if (edgeDistance < nearestEdge ||
            (edgeDistance === nearestEdge && centerDistance < nearestCenter)) {
          selected = step;
          nearestEdge = edgeDistance;
          nearestCenter = centerDistance;
        }
      }
      const key = selected.dataset.workflowStep;
      if (key === activeStep) return;
      activeStep = key;
      workflowSteps.forEach(step => step.classList.toggle('is-active', step === selected));
      workflowLinks.forEach(link => {
        const active = link.dataset.stepLink === key;
        link.classList.toggle('is-active', active);
        if (active) link.setAttribute('aria-current', 'step');
        else link.removeAttribute('aria-current');
      });
    }

    function queueWorkflowUpdate() {
      if (!workflowFrame) workflowFrame = requestAnimationFrame(updateWorkflowStep);
    }

    // Native anchors and history retain their normal scrolling behavior.
    window.addEventListener('scroll', queueWorkflowUpdate, { passive: true });
    window.addEventListener('resize', queueWorkflowUpdate, { passive: true });
    window.addEventListener('hashchange', queueWorkflowUpdate);
    window.addEventListener('pageshow', queueWorkflowUpdate);
    window.addEventListener('load', queueWorkflowUpdate, { once: true });
    if ('ResizeObserver' in window) new ResizeObserver(queueWorkflowUpdate).observe(workflow);
    queueWorkflowUpdate();
  }

  const stage = document.querySelector('#panel-stage');
  const card = document.querySelector('#panel-card');
  const video = document.querySelector('#panel-demo');
  if (!stage || !card || !video) return;

  // null follows the system preference; explicit play/pause survives visibility changes.
  let playbackChoice = null;
  let inView = false;
  let autoplayBlocked = false;
  let playAttempt = 0;
  let tiltFrame = 0;
  let currentX = 0;
  let currentY = 0;
  let targetX = 0;
  let targetY = 0;
  let shineX = 50;
  let shineY = 30;
  let targetShineX = 50;
  let targetShineY = 30;

  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  // JavaScript owns autoplay so reduced motion is respected before the first frame.
  video.autoplay = false;

  // Mobile demo camera. Coordinates follow the existing 1512x886, 7.75s asset.
  // Keep the 600x554 crop fixed in size so the page never moves with the camera.
  let cameraFrame = null;
  const hasVideoFrames = typeof video.requestVideoFrameCallback === 'function';

  function cameraEnabled() {
    return mobileDownloadMedia.matches && !reducedMotion.matches;
  }

  function cameraEase(progress) {
    const p = Math.max(0, Math.min(1, progress));
    return p * p * p * (p * (p * 6 - 15) + 10);
  }

  function cameraAt(time) {
    // Anticipate the 4.8s grab, follow its curved route, then settle at the drop.
    const p = cameraEase((time - 4.5) / 1.2);
    const q = 1 - p;
    const returnHome = 1 - cameraEase((time - 6.65) / 1);
    return {
      x: (3 * q * p * p * 110 + p * p * p * 180) * returnHome,
      y: (3 * q * q * p * 120 + 3 * q * p * p * 332 + p * p * p * 332) * returnHome
    };
  }

  function paintCamera(time = video.currentTime) {
    const position = cameraEnabled() ? cameraAt(time) : { x: 0, y: 0 };
    card.style.setProperty('--demo-pan-x', `${(-position.x / 1512 * 100).toFixed(5)}%`);
    card.style.setProperty('--demo-pan-y', `${(-position.y / 886 * 100).toFixed(5)}%`);
  }

  function stopCamera() {
    if (cameraFrame === null) return;
    if (hasVideoFrames) video.cancelVideoFrameCallback(cameraFrame);
    else cancelAnimationFrame(cameraFrame);
    cameraFrame = null;
  }

  function scheduleCamera() {
    if (cameraFrame !== null || !cameraEnabled() || video.paused || video.ended || !inView || document.hidden) return;
    // Media timestamps keep the crop aligned through buffering, pauses and loops.
    if (hasVideoFrames) {
      cameraFrame = video.requestVideoFrameCallback((now, metadata) => {
        cameraFrame = null;
        paintCamera(metadata.mediaTime);
        scheduleCamera();
      });
    } else {
      cameraFrame = requestAnimationFrame(() => {
        cameraFrame = null;
        paintCamera();
        scheduleCamera();
      });
    }
  }

  function syncCamera() {
    stopCamera();
    paintCamera();
    scheduleCamera();
  }

  mobileDownloadMedia.addEventListener('change', syncCamera);
  video.addEventListener('loadedmetadata', syncCamera);
  video.addEventListener('seeked', syncCamera);
  // End mobile demo camera.

  function wantsPlayback() {
    return playbackChoice === null ? !reducedMotion.matches : playbackChoice;
  }

  function shouldPlay() {
    return wantsPlayback() && inView && !document.hidden && !autoplayBlocked;
  }

  function updateControl() {
    const playing = !video.paused && !video.ended;
    video.setAttribute('aria-label', playing ? 'Pause Sidestream demo' : 'Play Sidestream demo');
    video.dataset.state = playing ? 'playing' : 'paused';
  }

  async function syncPlayback() {
    const attempt = ++playAttempt;
    if (!shouldPlay()) {
      video.pause();
      updateControl();
      return;
    }
    if (!video.paused) return updateControl();
    try {
      await video.play();
      if (attempt === playAttempt && !shouldPlay()) video.pause();
    } catch (_) {
      if (attempt === playAttempt && shouldPlay()) autoplayBlocked = true;
    }
    updateControl();
  }

  function togglePlayback() {
    playbackChoice = video.paused || video.ended;
    autoplayBlocked = false;
    syncPlayback();
  }
  video.addEventListener('click', togglePlayback);
  video.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    togglePlayback();
  });
  video.addEventListener('play', () => {
    if (!shouldPlay()) video.pause();
    updateControl();
    syncCamera();
  });
  video.addEventListener('pause', () => { updateControl(); syncCamera(); });
  video.addEventListener('ended', () => { updateControl(); syncCamera(); });
  video.addEventListener('error', () => {
    autoplayBlocked = true;
    stopCamera();
    updateControl();
  });

  function tiltEnabled() {
    return finePointer.matches && !reducedMotion.matches && inView && !document.hidden;
  }

  function paintTilt() {
    card.style.setProperty('--tilt-x', `${currentX.toFixed(3)}deg`);
    card.style.setProperty('--tilt-y', `${currentY.toFixed(3)}deg`);
    card.style.setProperty('--shine-x', `${shineX.toFixed(2)}%`);
    card.style.setProperty('--shine-y', `${shineY.toFixed(2)}%`);
  }

  function animateTilt() {
    tiltFrame = 0;
    if (!tiltEnabled()) return resetTilt(true);
    currentX += (targetX - currentX) * 0.12;
    currentY += (targetY - currentY) * 0.12;
    shineX += (targetShineX - shineX) * 0.12;
    shineY += (targetShineY - shineY) * 0.12;
    const settled = Math.abs(targetX - currentX) < 0.01 &&
      Math.abs(targetY - currentY) < 0.01 &&
      Math.abs(targetShineX - shineX) < 0.1 &&
      Math.abs(targetShineY - shineY) < 0.1;
    if (settled) {
      currentX = targetX;
      currentY = targetY;
      shineX = targetShineX;
      shineY = targetShineY;
    }
    paintTilt();
    if (!settled) tiltFrame = requestAnimationFrame(animateTilt);
  }

  function requestTilt() {
    if (!tiltFrame) tiltFrame = requestAnimationFrame(animateTilt);
  }

  function resetTilt(immediate = false) {
    targetX = targetY = 0;
    targetShineX = 50;
    targetShineY = 30;
    if (immediate || !tiltEnabled()) {
      cancelAnimationFrame(tiltFrame);
      tiltFrame = 0;
      currentX = currentY = 0;
      shineX = 50;
      shineY = 30;
      paintTilt();
    } else requestTilt();
  }

  stage.addEventListener('pointermove', event => {
    if (!tiltEnabled() || event.pointerType === 'touch') return;
    // Measure the untransformed outer stage so the card never chases its own bounds.
    const bounds = stage.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const x = Math.max(-1, Math.min(1, (event.clientX - bounds.left) / bounds.width * 2 - 1));
    const y = Math.max(-1, Math.min(1, (event.clientY - bounds.top) / bounds.height * 2 - 1));
    targetX = -y * 4;
    targetY = x * 6;
    targetShineX = (x + 1) * 50;
    targetShineY = (y + 1) * 50;
    requestTilt();
  });
  stage.addEventListener('pointerleave', () => resetTilt());
  stage.addEventListener('pointercancel', () => resetTilt());

  function updateEnvironment() {
    if (!tiltEnabled()) resetTilt(true);
    syncPlayback();
    syncCamera();
  }

  reducedMotion.addEventListener('change', updateEnvironment);
  finePointer.addEventListener('change', () => resetTilt(true));
  document.addEventListener('visibilitychange', updateEnvironment);

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => {
      inView = entries[0].isIntersecting && entries[0].intersectionRatio >= 0.12;
      updateEnvironment();
    }, { threshold: [0, 0.12] }).observe(stage);
  } else {
    inView = true;
    syncPlayback();
  }

  window.addEventListener('pagehide', () => {
    ++playAttempt;
    video.pause();
    stopCamera();
    resetTilt(true);
  });
  window.addEventListener('pageshow', updateEnvironment);
  paintTilt();
  paintCamera();
  updateControl();
})();
