export function initializeLogger() {
  const { dom, state, utils } = window.ViolationHelper;
  const { logEl, btnCopyLog, logPanel, toggleLog } = dom;
  // FFmpeg 轉檔時每秒可能數十行：以附加文字節點取代重寫整段文字，並限制保留行數
  const MAX_LOG_LINES = 1000;
  const appendLogLine = (line) => {
    logEl.appendChild(document.createTextNode(line));
    while (logEl.childNodes.length > MAX_LOG_LINES) logEl.removeChild(logEl.firstChild);
    // 面板隱藏時不捲動，避免每行都觸發排版；打開面板時再捲到底
    if (state.ui.isLogVisible) logEl.scrollTop = logEl.scrollHeight;
  };

  const log = (...messages) => {
    const timestamp = new Date().toISOString();
    const text = messages.map((message) => {
      if (typeof message === 'string') return message;
      try {
        return JSON.stringify(message);
      } catch {
        return String(message);
      }
    }).join(' ');
    if (logEl) appendLogLine(`\n[${timestamp}] ${text}`);
    console.log(...messages);
  };
  const errlog = (...messages) => {
    log('ERROR:', ...messages);
    console.error(...messages);
  };
  const toast = (message) => {
    const div = document.createElement('div');
    Object.assign(div.style, {
      position: 'fixed', left: '50%', bottom: '24px', transform: 'translateX(-50%)',
      background: '#1d2129', color: '#fff', padding: '8px 12px', borderRadius: '6px',
      fontSize: '14px', zIndex: '9999', border: '1px solid var(--border)'
    });
    div.textContent = message;
    document.body.appendChild(div);
    setTimeout(() => div.remove(), 1200);
  };

  Object.assign(utils, { log, errlog, toast });

  if (toggleLog && logPanel) {
    toggleLog.addEventListener('change', () => {
      logPanel.classList.toggle('show', toggleLog.checked);
      state.ui.isLogVisible = toggleLog.checked;
      if (toggleLog.checked && logEl) logEl.scrollTop = logEl.scrollHeight;
    });
  }
  if (btnCopyLog && logEl) {
    btnCopyLog.addEventListener('click', async () => {
      const text = logEl.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        toast('已複製到剪貼簿');
      } catch {
        const range = document.createRange();
        range.selectNodeContents(logEl);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('copy');
        selection.removeAllRanges();
        toast('已複製到剪貼簿');
      }
    });
  }
}