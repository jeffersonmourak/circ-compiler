// A share link the page refused for its size. The reader followed a link and
// is looking at some other project, so the reason goes in the banner over the
// editor, as an alert, and stays until they dismiss it.

export function showShareRefusal(banner: HTMLElement, message: string): void {
  banner.textContent = '';
  banner.setAttribute('role', 'alert');
  banner.dataset.shareRefusal = '';
  const text = document.createElement('span');
  text.textContent = `${message} `;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = 'Dismiss';
  dismiss.addEventListener('click', () => {
    banner.hidden = true;
    banner.textContent = '';
    banner.removeAttribute('role');
    delete banner.dataset.shareRefusal;
  });
  banner.append(text, dismiss);
  banner.hidden = false;
}
