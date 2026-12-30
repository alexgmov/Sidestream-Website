(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  const hero = $('.hero');
  const dialog = $('#setup-dialog');
  const setupVideo = $('#setup-video');
  const accountDialog = $('#account-dialog');
  const accountToggle = $('#account-toggle');
  let setupPlaybackBlocked = false;
  let heroVisible = true;
  let platform = /Windows/i.test(navigator.userAgent) ? 'windows' : 'mac';
  // Keep each layer on a circle. Scroll adds rotation and depth while the
  // complete scene leaves the viewport naturally, as in the reference.
  const orbitCards = $$('.orbit-card').map(node => ({
    node, ring: Number(node.dataset.ring), angle: Number(node.dataset.angle)
  }));
  let orbitFrame = 0;
  let orbitTime = 0;
  let lastFrame = 0;
  let orbitRadius = 690;
  let orbitSize = 1;
  let compactOrbit = false;
  let scrollTarget = 0;
  let scrollProgress = 0;

  function readOrbitScroll() {
    const box = hero.getBoundingClientRect();
    scrollTarget = Math.max(0, Math.min(1, -box.top / box.height));
  }
  function paintOrbit() {
    const progress = reducedMotion.matches ? 0 : scrollProgress;
    for (const { node, ring, angle } of orbitCards) {
      const direction = ring === 1 ? -1 : 1;
      const turn = angle + direction * (orbitTime * .016 + progress * .5);
      const radius = orbitRadius * (compactOrbit ? [.73, 1.05, 1.43] : [.51, .75, 1])[ring] * (1 + progress * .14);
      const x = Math.cos(turn) * radius;
      const y = Math.sin(turn) * radius;
      const tilt = Math.sin(turn * 2 + ring) * 24 + progress * direction * 12;
      node.style.transform = `translate(-50%,-50%) translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) rotate(${tilt.toFixed(2)}deg)`;
    }
  }
  function sizeOrbit() {
    const box = hero.getBoundingClientRect();
    compactOrbit = box.width < 760;
    orbitRadius = compactOrbit ? Math.max(350, box.height * .48) : Math.min(box.width * .49, box.height * .69);
    orbitSize = compactOrbit ? .72 : Math.min(1.15, Math.max(.7, box.width / 1440));
    orbitCards.forEach(({ node, ring }) => {
      node.style.setProperty('--w', `${[75, 113, 155][ring] * orbitSize}px`);
    });
    readOrbitScroll();
    paintOrbit();
  }
  function animateOrbit(timestamp) {
    orbitFrame = 0;
    if (hero.dataset.paused === 'true') return;
    const elapsed = lastFrame ? Math.min((timestamp - lastFrame) / 1000, .05) : 0;
    lastFrame = timestamp;
    orbitTime += elapsed;
    scrollProgress += (scrollTarget - scrollProgress) * (1 - Math.exp(-elapsed * 12));
    paintOrbit();
    orbitFrame = requestAnimationFrame(animateOrbit);
  }
  window.addEventListener('scroll', readOrbitScroll, { passive: true });
  new ResizeObserver(sizeOrbit).observe(hero);
  sizeOrbit();

  function syncMotion() {
    const paused = reducedMotion.matches || !heroVisible || document.hidden || dialog.open || accountDialog.open;
    hero.dataset.paused = String(paused);
    cancelAnimationFrame(orbitFrame);
    lastFrame = 0;
    if (!paused) orbitFrame = requestAnimationFrame(animateOrbit);
    else if (reducedMotion.matches) paintOrbit();
  }
  reducedMotion.addEventListener('change', syncMotion);
  document.addEventListener('visibilitychange', syncMotion);
  new IntersectionObserver(([entry]) => { heroVisible = entry.isIntersecting; syncMotion(); }, { threshold: .05 }).observe(hero);
  hero.addEventListener('pointermove', event => {
    if (!finePointer.matches || hero.dataset.paused === 'true') return;
    const box = hero.getBoundingClientRect();
    hero.style.setProperty('--pointer-x', `${((event.clientX - box.left) / box.width - .5) * 7}px`);
    hero.style.setProperty('--pointer-y', `${((event.clientY - box.top) / box.height - .5) * 7}px`);
  });
  hero.addEventListener('pointerleave', () => {
    hero.style.setProperty('--pointer-x', '0px');
    hero.style.setProperty('--pointer-y', '0px');
  });
  syncMotion();

  // Hide unavailable decorative videos instead of repeating one fallback image.
  $$('.orbit-card img').forEach(img => img.addEventListener('error', () => {
    img.closest('.orbit-card').hidden = true;
  }, { once: true }));

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const installInstructions = {
    mac: ['Open the downloaded Sidestream .dmg file.', 'Double-click Install Sidestream.pkg and follow the installer.', 'When installation finishes, reopen Premiere Pro.'],
    windows: ['Open the downloaded Sidestream installer (.exe).', 'Follow the installer to install Sidestream for Premiere Pro.', 'When installation finishes, reopen Premiere Pro.'],
  };
  function setPlatform(value) {
    platform = value;
    $$('[data-platform]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.platform === value)));
    const download = $('#installer-download');
    download.href = `https://sidestream.tv/api/download${value === 'windows' ? '?platform=win32-x64' : ''}`;
    download.textContent = `Download for ${value === 'windows' ? 'Windows' : 'Mac'} ↓`;
    $('#install-instructions').replaceChildren(...installInstructions[value].map(instruction => element('li', '', instruction)));
  }
  function syncSetupVideo() {
    const active = dialog.open && dialog.dataset.step === '2' && !document.hidden;
    setupVideo.muted = true;
    setupVideo.controls = reducedMotion.matches || setupPlaybackBlocked;
    if (!active || reducedMotion.matches) { setupVideo.pause(); return; }
    setupVideo.play().catch(() => {
      if (dialog.open && dialog.dataset.step === '2' && !document.hidden) {
        setupPlaybackBlocked = true;
        setupVideo.controls = true;
      }
    });
  }
  reducedMotion.addEventListener('change', syncSetupVideo);

  function setStep(step) {
    dialog.dataset.step = String(step);
    $$('.setup-step').forEach(panel => { panel.hidden = Number(panel.dataset.step) !== step; });
    $$('[data-progress]').forEach(item => {
      if (Number(item.dataset.progress) === step) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
    // Keep the dialog name/description tied to the currently visible step.
    const active = $(`.setup-step[data-step="${step}"]`);
    $$('.setup-step h2').forEach(heading => heading.removeAttribute('id'));
    active.querySelector('h2').id = 'setup-title';
    $$('.setup-step>p').forEach(paragraph => { if (paragraph.id === 'setup-description') paragraph.removeAttribute('id'); });
    active.querySelector('p').id = 'setup-description';
    dialog.scrollTop = 0;
    syncSetupVideo();
    if (dialog.open) {
      const heading = active.querySelector('h2');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
  function focusMobileHandoff() {
    const form = $('#mobile-download-handoff');
    if (!matchMedia('(max-width: 900px)').matches || !form) return false;
    form.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center' });
    setTimeout(() => $('#mobile-download-email').focus({ preventScroll: true }), reducedMotion.matches ? 0 : 350);
    return true;
  }
  $$('[data-mobile-handoff]').forEach(link => link.addEventListener('click', event => {
    if (focusMobileHandoff()) event.preventDefault();
  }));
  function openSetup() {
    if (focusMobileHandoff()) return;
    setupPlaybackBlocked = false;
    setupVideo.pause();
    if (setupVideo.readyState > 0) setupVideo.currentTime = 0;
    setPlatform(platform);
    setStep(0);
    dialog.showModal();
    syncMotion();
  }
  $$('[data-onboard]').forEach(button => button.addEventListener('click', event => { event.preventDefault(); openSetup(); }));
  $$('[data-platform]').forEach(button => button.addEventListener('click', () => setPlatform(button.dataset.platform)));
  $$('[data-next]').forEach(button => button.addEventListener('click', () => setStep(Number(button.dataset.next))));
  // A normal browser download, followed by instructions. No installation detection is claimed.
  $('#installer-download').addEventListener('click', () => { setTimeout(() => setStep(1), 250); });
  $('#installer-download').target = '_blank';
  $('#installer-download').rel = 'noopener';
  dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
  $('#finish-setup').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { setupVideo.pause(); syncMotion(); });
  document.addEventListener('visibilitychange', syncSetupVideo);
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });

  accountToggle.addEventListener('click', () => { accountDialog.showModal(); syncMotion(); });
  accountDialog.querySelector('.dialog-close').addEventListener('click', () => accountDialog.close());
  accountDialog.addEventListener('close', () => { accountToggle.focus({ preventScroll: true }); syncMotion(); });
  accountDialog.addEventListener('click', event => {
    if (event.target !== accountDialog) return;
    const bounds = accountDialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) accountDialog.close();
  });

  const demo = $('#demo-video');
  let demoVisible = false;
  function syncDemo() {
    if (demoVisible && !document.hidden && !reducedMotion.matches) demo.play().catch(() => {});
    else demo.pause();
  }
  new IntersectionObserver(([entry]) => { demoVisible = entry.isIntersecting; syncDemo(); }, { threshold: .2 }).observe(demo);
  reducedMotion.addEventListener('change', syncDemo);
  document.addEventListener('visibilitychange', syncDemo);

})();
