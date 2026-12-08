/**
 * Keeps the pointer from giving the app away during a screen share. Our windows are excluded from
 * capture, but the pointer is not: it is drawn into the shared screen by the OS, so an I-beam over
 * answer text, a hand over a button or a resize arrow would show the interviewer that something
 * invisible is there. styles.css pins every element to the plain arrow; this stops native tooltips
 * (the `title` attribute), which open in their own window that screen sharing does capture.
 */
function dropTooltips(e: Event) {
  for (let el = e.target as Element | null; el && el !== document.documentElement; el = el.parentElement) {
    const title = el.getAttribute('title');
    if (title === null) continue;
    // Kept for screen readers; the tooltip itself is what must not appear.
    if (title && !el.hasAttribute('aria-label')) el.setAttribute('aria-label', title);
    el.removeAttribute('title');
  }
}

// Capture phase, on hover in: the title is gone long before the tooltip's delay runs out.
document.addEventListener('pointerover', dropTooltips, true);
document.addEventListener('focusin', dropTooltips, true);
