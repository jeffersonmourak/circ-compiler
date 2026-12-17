// A share link the page refused for its size. The reader followed a link and
// is looking at some other project, so the reason goes in the banner over the
// editor, as an alert, and stays until they dismiss it.

import { iconMarkup } from './icons.ts';

export function showShareRefusal(banner: HTMLElement, message: string): void {
  banner.textContent = '';
  banner.setAttribute('role', 'alert');
  banner.dataset.shareRefusal = '';
  const icon = document.createElement('span');
  icon.className = 'pg-banner-icon';
  icon.innerHTML = iconMarkup('warning');
  const text = document.createElement('span');
  text.className = 'pg-banner-text';
  // The sentence before the colon is the headline; the rest is the detail.
  const colon = message.indexOf(':');
  if (colon > 0) {
    const lead = document.createElement('strong');
    lead.textContent = message.slice(0, colon);
    text.append(lead, `${message.slice(colon)} `);
  } else {
    text.textContent = `${message} `;
  }
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = 'Dismiss';
  dismiss.addEventListener('click', () => {
    banner.hidden = true;
    banner.textContent = '';
    banner.removeAttribute('role');
    delete banner.dataset.shareRefusal;
  });
  banner.append(icon, text, dismiss);
  banner.hidden = false;
}
