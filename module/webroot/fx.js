'use strict';
// Motion and sound for the WebUI: page transitions, press springs, the sheet and toast motion,
// the segmented-control thumbs and a soft click on presses. Everything here is look and feel;
// app.js works the same without it. Under reduced motion nothing moves.
// The click is a 100 ms cut of "hi75-soft" from library-UI sounds/button-sounds (MIT, (c) Josh Comeau).

const FX = (() => {
  const RM = matchMedia('(prefers-reduced-motion: reduce)');
  const OUT = 'cubic-bezier(0.16, 1, 0.3, 1)', SPRING = 'cubic-bezier(0.3, 1.15, 0.5, 1)', EXIT = 'cubic-bezier(0.5, 0, 0.7, 1)';
  const still = () => RM.matches || typeof Element.prototype.animate !== 'function';
  const rtl = () => document.documentElement.dir === 'rtl';

  /* pages: the new tab slides in from the side it lies on, its cards follow one by one */
  function page(el, dir) {
    if (!el || still()) return;
    const dx = dir * (rtl() ? -16 : 16);
    el.animate([{ opacity: 0, transform: `translateX(${dx}px)` }, { opacity: 1, transform: 'none' }], { duration: 360, easing: OUT });
    [...el.children].slice(0, 10).forEach((n, i) => {
      n.animate([{ opacity: 0, transform: `translate(${dx * 0.75}px, ${dir ? 0 : 8}px)` }, { opacity: 1, transform: 'none' }],
        { duration: 380, delay: 60 + i * 50, easing: OUT, fill: 'backwards' });
    });
  }

  /* the sheet rises with a spring; on a tablet it pops */
  function sheetIn(sheet) {
    if (still()) return;
    sheet.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: OUT });
    const pop = matchMedia('(min-width: 760px)').matches;
    sheet.firstElementChild.animate(pop
      ? [{ opacity: 0, transform: 'translateY(12px) scale(0.97)' }, { opacity: 1, transform: 'none' }]
      : [{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: pop ? 340 : 460, easing: SPRING });
  }
  function sheetOut(sheet, done) {
    if (still()) { done(); return; }
    sheet.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: EXIT, fill: 'forwards' });
    const a = sheet.firstElementChild.animate([{ transform: 'none' }, { transform: 'translateY(24px) scale(0.98)' }], { duration: 180, easing: EXIT, fill: 'forwards' });
    a.onfinish = () => { sheet.getAnimations({ subtree: true }).forEach(x => x.cancel()); done(); };
  }

  /* toasts drop in from above their spot and fade away */
  function toastIn(el) {
    if (still()) return;
    el.animate([{ opacity: 0, transform: 'translateY(12px) scale(0.96)' }, { opacity: 1, transform: 'none' }], { duration: 380, easing: SPRING });
  }
  function toastOut(el, done) {
    if (still()) { done(); return; }
    el.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(8px)' }], { duration: 200, easing: EXIT }).onfinish = done;
  }

  /* segmented controls: the thumb sits under the pressed button */
  function syncSeg(seg) {
    const btns = [...seg.querySelectorAll('button')];
    seg.style.setProperty('--n', btns.length);
    const i = btns.findIndex(b => b.getAttribute('aria-pressed') === 'true');
    seg.style.setProperty('--i', Math.max(0, i));
  }
  function watchSegs() {
    document.querySelectorAll('.seg').forEach(seg => {
      syncSeg(seg);
      new MutationObserver(() => syncSeg(seg)).observe(seg, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
    });
  }

  /* sound: a pool of <audio> elements, unlocked on the first real tap because WebViews only start
     audio inside a user gesture */
  const SRC = 'click.mp3', VOL = 0.55;
  // Off until switched on in Tools: an <audio> element plays even with the phone on silent.
  let on = false, pool = [], at = 0, unlocked = false;
  try { on = localStorage.getItem('fbs.sound') === '1'; } catch { /* default off */ }
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    for (let i = 0; i < 4; i++) {
      const a = new Audio(SRC);
      a.preload = 'auto';
      a.volume = VOL;
      pool.push(a);
    }
  }
  function click() {
    if (!on || !unlocked) return;
    const a = pool[at++ % pool.length];
    try {
      a.currentTime = 0;
      const p = a.play();
      if (p && p.catch) p.catch(() => {});
    } catch { /* no sound is fine */ }
  }
  function setSound(v) {
    on = !!v;
    try { localStorage.setItem('fbs.sound', on ? '1' : '0'); } catch { /* per-session only */ }
    if (on) { unlock(); click(); }
  }

  /* press: scale down fast, spring back on release */
  const PRESS = 'button, .lbtn, .opt, label.check, label.setrow';
  let pressed = null;
  function target(e) {
    const b = e.target.closest && e.target.closest(PRESS);
    return b && !b.disabled && !b.closest('.slide') ? b : null;
  }
  document.addEventListener('pointerdown', e => {
    const b = target(e);
    if (!b) return;
    if (unlocked) click();
    if (still()) return;
    pressed = b;
    b.animate([{ scale: 1 }, { scale: 0.97 }], { duration: 110, easing: 'ease-out', fill: 'forwards', id: 'press' });
  }, true);
  function release() {
    if (!pressed) return;
    const b = pressed;
    pressed = null;
    b.getAnimations().forEach(a => { if (a.id === 'press') a.cancel(); });
    b.animate([{ scale: 0.97 }, { scale: 1 }], { duration: 340, easing: SPRING });
  }
  ['pointerup', 'pointercancel', 'dragstart'].forEach(t => document.addEventListener(t, release, true));
  ['touchend', 'pointerup', 'click', 'keydown'].forEach(t => document.addEventListener(t, e => {
    if (unlocked) return;
    unlock();
    if (t !== 'keydown' && target(e)) click();
  }, true));

  /* numbers count up once when a card first shows them */
  function countTo(el, to, ms = 700) {
    if (still()) { el.textContent = to; return; }
    const t0 = performance.now();
    const step = now => {
      const p = Math.min(1, (now - t0) / ms);
      el.textContent = Math.round(to * (1 - Math.pow(1 - p, 3)));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  return { page, sheetIn, sheetOut, toastIn, toastOut, watchSegs, syncSeg, click, setSound, sound: () => on, countTo, still };
})();
