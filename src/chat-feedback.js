/** Ephemeral waiting UI only: never add these labels to the AI conversation. */
export function createChatFeedback({ messages, surface, status, now }) {
  const doc = messages.ownerDocument;
  const win = doc.defaultView;
  const clock = now ?? (() => win.performance.now());
  let bubble = null;
  let timer = null;

  function stop() {
    if (timer !== null) win.clearInterval(timer);
    timer = null;
    bubble?.remove();
    bubble = null;
  }

  function start() {
    stop();
    const startedAt = clock();
    bubble = doc.createElement('div');
    bubble.id = 'chatPending';
    bubble.className = 'chat-message assistant chat-pending';
    bubble.innerHTML = '<small>拾序</small><div class="chat-pending-line"><span class="chat-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="chat-pending-label" role="status" aria-live="polite"></span></div><p class="chat-pending-meta"><span class="chat-pending-elapsed" aria-hidden="true"></span><span class="chat-pending-hint"></span></p>';
    const label = bubble.querySelector('.chat-pending-label');
    const elapsed = bubble.querySelector('.chat-pending-elapsed');
    const hint = bubble.querySelector('.chat-pending-hint');
    let stage = -1;
    function update() {
      const seconds = Math.max(0, Math.floor((clock() - startedAt) / 1000));
      elapsed.textContent = `已等待 ${seconds} 秒`;
      const nextStage = seconds >= 20 ? 2 : seconds >= 10 ? 1 : 0;
      // Announce only meaningful changes, never every elapsed second.
      if (stage === nextStage) return;
      stage = nextStage;
      label.textContent = ['正在等待回复', '仍在等待服务回复', '服务响应较慢，请稍候'][stage];
      hint.textContent = [
        '回复到达后会显示在这里。',
        '可以先写下一条消息，无需重复发送。',
        '若请求超时，会在这里提示；你的聊天记录会保留。',
      ][stage];
      status.textContent = label.textContent;
    }
    messages.append(bubble);
    update();
    surface.scrollTop = surface.scrollHeight;
    timer = win.setInterval(update, 1000);
  }

  return { start, stop };
}
