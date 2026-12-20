(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  const hero = $('.hero');
  const queryInput = $('#search-query');
  const results = $('#search-results');
  const grid = $('#results-grid');
  const status = $('#search-status');
  const dialog = $('#setup-dialog');
  const setupVideo = $('#setup-video');
  const accountDialog = $('#account-dialog');
  const accountToggle = $('#account-toggle');
  let setupPlaybackBlocked = false;
  let heroVisible = true;
  let suggestionTimer;
  let suggestionIndex = 0;
  let requestNumber = 0;
  let searchAbort;
  let selectedVideo = null;
  let platform = /Windows/i.test(navigator.userAgent) ? 'windows' : 'mac';
  const examples = ['cinematic b-roll', 'a song for your next edit', 'Premiere Pro tutorials', 'NASA launch footage'];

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
      const turn = angle + direction * (orbitTime * .012 + progress * .5);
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
    clearInterval(suggestionTimer);
    if (!paused) suggestionTimer = setInterval(() => {
      if (document.activeElement === queryInput || queryInput.value) return;
      suggestionIndex = (suggestionIndex + 1) % examples.length;
      queryInput.placeholder = `Search for ${examples[suggestionIndex]}`;
    }, 4200);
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

  // External thumbnails may disappear. Retain a local product image as a fallback.
  function protectImage(img) {
    img.addEventListener('error', () => { img.src = '/landing/assets/panel-demo-reference-poster.jpg'; }, { once: true });
  }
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
  function durationLabel(seconds) {
    if (!Number.isFinite(seconds)) return 'Video';
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total % 3600 / 60);
    return `${hours ? `${hours}:` : ''}${hours ? String(minutes).padStart(2, '0') : minutes}:${String(total % 60).padStart(2, '0')}`;
  }
  function renderVideo(video, index) {
    const card = element('article', 'result-card');
    card.style.animationDelay = `${Math.min(index, 5) * 45}ms`;
    const cover = element('a', 'result-cover');
    cover.href = video.url;
    cover.target = '_blank';
    cover.rel = 'noopener noreferrer';
    cover.setAttribute('aria-label', `Watch ${video.title} on YouTube`);
    const img = element('img');
    img.src = video.thumbnail;
    img.alt = '';
    img.width = 480;
    img.height = 360;
    img.loading = index < 6 ? 'eager' : 'lazy';
    img.referrerPolicy = 'no-referrer';
    protectImage(img);
    cover.append(img, element('span', 'result-duration', durationLabel(video.duration)));
    const heading = element('h3', '', video.title);
    const views = Number.isFinite(video.views) ? ` · ${new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(video.views)} views` : '';
    const channel = element('p', 'result-channel', `${video.channel}${views}`);
    const actions = element('div', 'result-actions');
    const download = element('button', 'button button-primary', 'Download ↓');
    download.setAttribute('aria-label', `Download ${video.title} with Sidestream`);
    download.addEventListener('click', () => openSetup(video));
    const watch = element('a', '', 'Watch on YouTube ↗');
    watch.href = video.url;
    watch.target = '_blank';
    watch.rel = 'noopener noreferrer';
    actions.append(download, watch);
    card.append(cover, heading, channel, actions);
    return card;
  }

  async function searchYouTube(query) {
    query = query.trim();
    if (query.length < 2 || query.length > 120) {
      queryInput.setCustomValidity('Enter a search between 2 and 120 characters.');
      queryInput.reportValidity();
      return;
    }
    const request = ++requestNumber;
    searchAbort?.abort();
    searchAbort = new AbortController();
    queryInput.value = query;
    queryInput.blur();
    results.hidden = false;
    $('#results-title').textContent = `“${query}”`;
    status.textContent = 'Searching YouTube…';
    grid.setAttribute('aria-busy', 'true');
    grid.replaceChildren(...Array.from({ length: 6 }, () => {
      const skeleton = element('div', 'skeleton');
      skeleton.setAttribute('aria-hidden', 'true');
      return skeleton;
    }));
    results.scrollIntoView({ behavior: reducedMotion.matches ? 'instant' : 'smooth', block: 'start' });
    results.focus({ preventScroll: true });
    try {
      const response = await fetch(`/api/preview/youtube-search?q=${encodeURIComponent(query)}`, { signal: searchAbort.signal, headers: { Accept: 'application/json' } });
      if (!(response.headers.get('content-type') || '').includes('application/json')) throw new Error('Search is available in the local preview. Start the preview server and try again.');
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not reach YouTube. Please try again.');
      if (request !== requestNumber) return;
      // Render external text as textContent, never HTML. URLs derive only from validated IDs.
      const videos = (data.videos || []).filter(video => /^[a-zA-Z0-9_-]{11}$/.test(video.id)).map(video => ({ ...video, url: `https://www.youtube.com/watch?v=${video.id}`, thumbnail: `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg` }));
      grid.replaceChildren(...videos.map(renderVideo));
      status.textContent = videos.length ? `${videos.length} videos. Find one you like, then bring it into your edit.` : 'No videos found. Try a different search.';
    } catch (error) {
      if (request !== requestNumber || error.name === 'AbortError') return;
      grid.replaceChildren();
      status.textContent = error.message || 'Could not load results. Please try again.';
    } finally { if (request === requestNumber) grid.setAttribute('aria-busy', 'false'); }
  }
  queryInput.addEventListener('input', () => queryInput.setCustomValidity(''));
  $('#youtube-search').addEventListener('submit', event => { event.preventDefault(); searchYouTube(queryInput.value); });
  $$('[data-query]').forEach(button => button.addEventListener('click', () => {
    queryInput.setCustomValidity('');
    searchYouTube(button.dataset.query);
  }));
  $('#close-results').addEventListener('click', () => {
    ++requestNumber;
    searchAbort?.abort();
    results.hidden = true;
    hero.scrollIntoView({ behavior: reducedMotion.matches ? 'instant' : 'smooth' });
    queryInput.focus({ preventScroll: true });
  });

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
  function openSetup(video = null) {
    if (focusMobileHandoff()) return;
    setupPlaybackBlocked = false;
    setupVideo.pause();
    if (setupVideo.readyState > 0) setupVideo.currentTime = 0;
    selectedVideo = video;
    $('#selected-video').hidden = !video;
    $('#copy-video-link').hidden = !video;
    $('#copy-status').textContent = '';
    $('#video-link-fallback').hidden = true;
    if (video) {
      $('#selected-thumb').src = video.thumbnail;
      $('#selected-title').textContent = video.title;
    }
    $('#setup-paste-description').textContent = video ? 'Copy your video link, paste it into Sidestream, then download and drag it into your timeline.' : 'Search for a video, preview it, then download and drag it into your timeline.';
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
  $('#copy-video-link').addEventListener('click', async () => {
    if (!selectedVideo) return;
    try {
      await navigator.clipboard.writeText(selectedVideo.url);
      $('#copy-status').textContent = 'Copied. Paste it into the search bar in Sidestream.';
    } catch {
      const input = $('#video-link-fallback');
      input.value = selectedVideo.url;
      input.hidden = false;
      input.focus();
      input.select();
      $('#copy-status').textContent = 'Select and copy the link below.';
    }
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
