const NOTICE_ID = 'app-feedback-notice';
let noticeTimeout;

export function showAppNotice(message, type = 'info') {
    let notice = document.getElementById(NOTICE_ID);
    if (!notice) {
        notice = document.createElement('div');
        notice.id = NOTICE_ID;
        notice.setAttribute('role', 'status');
        notice.setAttribute('aria-live', 'polite');
        notice.style.cssText = [
            'position:fixed',
            'right:20px',
            'bottom:20px',
            'z-index:10000',
            'display:flex',
            'align-items:center',
            'gap:14px',
            'max-width:min(440px,calc(100vw - 32px))',
            'padding:14px 16px',
            'border:1px solid var(--border)',
            'border-radius:10px',
            'background:var(--surface)',
            'color:var(--text)',
            'box-shadow:0 8px 24px color-mix(in srgb, var(--navy-800) 16%, transparent)',
            'font:500 14px/1.45 system-ui,sans-serif',
        ].join(';');

        const text = document.createElement('span');
        text.dataset.noticeMessage = 'true';
        text.style.flex = '1';

        const close = document.createElement('button');
        close.type = 'button';
        close.setAttribute('aria-label', 'Dismiss notification');
        close.textContent = '×';
        close.style.cssText = 'border:0;background:transparent;color:var(--text-secondary);font-size:22px;line-height:1;cursor:pointer;padding:0 2px;';
        close.addEventListener('click', () => {
            window.clearTimeout(noticeTimeout);
            noticeTimeout = undefined;
            notice.remove();
        });

        notice.append(text, close);
        document.body.appendChild(notice);
    }

    const text = notice.querySelector('[data-notice-message]');
    text.textContent = String(message || '');
    const noticeColors = {
        success: ['var(--success-soft)', 'var(--success)'],
        error: ['var(--danger-soft)', 'var(--danger)'],
        warning: ['var(--warning-soft)', 'var(--warning)'],
        info: ['var(--info-soft)', 'var(--info)'],
    };
    const [background, foreground] = noticeColors[type] || noticeColors.info;
    notice.style.background = background;
    notice.style.color = foreground;
    notice.style.borderLeft = `4px solid ${foreground}`;
    notice.setAttribute('role', type === 'error' ? 'alert' : 'status');

    window.clearTimeout(noticeTimeout);
    noticeTimeout = window.setTimeout(() => {
        notice.remove();
        noticeTimeout = undefined;
    }, 5000);
}
