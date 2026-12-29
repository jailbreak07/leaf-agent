export const MANAGED_TOUR_STYLES = `/* ── 10. Managed runtime welcome & spotlight onboarding tour ─────────────── */
[data-managed-runtime-welcome] {
  container: welcome / inline-size;
  width: min(100%, 704px);
  padding: 28px clamp(20px, 4vw, 32px) 40px;
  color: var(--ink);
  text-align: left;
}
[data-managed-runtime-welcome] header {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
  gap: 10px 16px;
  margin-bottom: 32px;
}
[data-managed-runtime-welcome] h2 {
  font: 600 26px/1.4 var(--font-display);
  letter-spacing: -.035em;
  text-wrap: balance;
}
[data-managed-runtime-welcome] p {
  font-size: var(--size-body);
  line-height: 1.7;
  color: var(--muted);
  text-wrap: balance;
}
[data-managed-runtime-welcome] header p { grid-column: 1 / -1; text-wrap: pretty; }
[data-managed-tour-replay] {
  grid-area: 1 / 2;
  display: inline-flex;
  align-items: center;
  justify-self: start;
  gap: 7px;
  padding: 0 13px;
  height: 32px;
  border-radius: 100px;
  color: var(--ink-2);
  box-shadow: inset 0 0 0 1px var(--edge), var(--shadow-card);
  font: 500 var(--size-meta)/1 var(--font-ui);
}
[data-managed-runtime-welcome] li {
  display: grid;
  grid-template-columns: 1.4rem 13em 1fr;
  gap: 24px;
  align-items: baseline;
  padding: 18px 0;
  border-top: 1px solid var(--rule);
}
[data-managed-runtime-welcome] li span {
  color: var(--accent);
  font: 500 12.5px/1.4 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
[data-managed-runtime-welcome] h3 { font-size: 15px; font-weight: 600; line-height: 1.45; }
@container welcome (max-width: 560px) {
  [data-managed-runtime-welcome] header { grid-template-columns: 1fr; margin-bottom: 24px; }
  [data-managed-runtime-welcome] h2 { font-size: clamp(20px, 7.2cqi, 24px); }
  [data-managed-tour-replay] { grid-area: auto; margin-top: 4px; }
  [data-managed-runtime-welcome] li { grid-template-columns: 1.4rem 1fr; gap: 5px 12px; padding: 14px 0; }
  [data-managed-runtime-welcome] li p { grid-column: 2; }
}

[data-managed-onboarding-tour] {
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: none;
  --tour-mask: rgb(18 23 30 / 50%);
  --tour-surface: var(--sheet);
  --tour-edge: rgb(0 0 0 / 8%);
}
:root[data-theme="dark"] [data-managed-onboarding-tour] {
  --tour-mask: rgb(3 5 8 / 65%);
  --tour-surface: color-mix(in srgb, var(--sheet), white 5%);
  --tour-edge: rgb(255 255 255 / 16%);
  letter-spacing: .01em;
}
[data-managed-onboarding-tour]::backdrop { background: transparent; }
[data-managed-onboarding-tour]:has([data-managed-tour-cutout][hidden]) { background: var(--tour-mask); }
[data-managed-tour-cutout] {
  position: absolute;
  border-radius: 12px;
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--accent) 36%, transparent),
    0 0 0 1px rgb(255 255 255 / 68%),
    0 0 0 4px rgb(255 255 255 / 10%),
    0 0 24px color-mix(in srgb, var(--accent) 16%, transparent),
    0 0 0 9999px var(--tour-mask);
}
[data-managed-tour-card] {
  width: 340px;
  max-width: calc(100vw - 24px);
  padding: 20px;
  border-radius: 14px;
  background: var(--tour-surface);
  box-shadow: inset 0 0 0 1px var(--tour-edge), 0 2px 5px rgb(0 0 0 / 8%), 0 12px 36px -8px rgb(0 0 0 / 26%);
}
.tour-progress {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--muted);
  font: 500 12px/16px var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.tour-progress span { margin-right: 6px; }
.tour-progress i { width: 9px; height: 3px; border-radius: 2px; background: var(--edge); }
.tour-progress i[data-current="true"] { width: 22px; background: var(--accent); }
[data-managed-tour-card] h3 { margin-top: 14px; font-size: 16px; font-weight: 600; line-height: 1.45; letter-spacing: -.025em; text-wrap: balance; }
[data-managed-tour-card] p { margin-top: 7px; font-size: var(--size-body); color: var(--ink-2); line-height: 1.65; text-wrap: balance; }
.tour-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 20px 0 0 -8px;
  font-size: var(--size-meta);
  font-weight: 500;
}
.tour-actions button { height: 34px; padding: 0 8px; border-radius: 8px; }
.tour-actions button:first-child { margin-right: auto; color: var(--muted); }
.tour-actions button:hover { background: var(--hover); color: var(--ink); }
.tour-actions button:last-child {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding-inline: 14px;
  color: var(--sig-ink);
  background: var(--sig);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%), var(--shadow-card);
}
.tour-actions button:last-child:hover { background: var(--sig-hover); }
.tour-actions svg { rotate: 180deg; }
@media (prefers-reduced-motion: no-preference) {
  [data-managed-tour-cutout] {
    transition-property: top, left, width, height;
    transition-duration: 220ms;
    transition-timing-function: cubic-bezier(.22, 1, .36, 1);
  }
  [data-managed-tour-card] { animation: tour-enter 150ms cubic-bezier(.2,.8,.2,1) both; }
  [data-step="2"] [data-managed-tour-card] { animation-name: tour-enter-rail; }
  [data-step="3"] [data-managed-tour-card] { --tour-offset: -6px; }
  .tour-progress i { transition: width 180ms var(--ease-enter), background 150ms; }
}
@media (prefers-reduced-motion: no-preference) and (min-width: 768px) {
  [data-step="2"] [data-managed-tour-card] { --tour-offset: -6px 0; }
}
@keyframes tour-enter { from { opacity: 0; translate: 0 var(--tour-offset, 6px); } }
@keyframes tour-enter-rail { from { opacity: 0; translate: var(--tour-offset, 0 6px); } }

/* Short mobile layouts normally hide both bars. Reveal just the active
   target over the chat without resizing the underlying conversation. */
@media (max-width: 767.98px) and (max-height: 500px) {
  :root:has([data-managed-onboarding-tour][data-step="2"]) [data-mobile-nav] {
    display: grid;
    position: fixed;
    inset: auto 0 0;
    z-index: 40;
  }
  :root:has([data-managed-onboarding-tour][data-step="3"]) [data-topbar] {
    display: flex;
    position: fixed;
    inset: 0 0 auto;
  }
}
`;
