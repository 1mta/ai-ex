// 上传成功仪式：标语窗口动画「感谢您对人类文明的贡献」（1.5~2.5 秒，可跳过；非 TTY 自动降级为静态标语框）
export const THANKS_SLOGAN = '感谢您对人类文明的贡献';

function staticBox({ id, title }) {
  const lines = [
    '┌────────────────────────────────────────────────┐',
    '│                                                │',
    `│            ✦  ${THANKS_SLOGAN}  ✦            │`,
    '│                                                │',
    `│   你的项目经验已提交审核（${id || 'EXP-XXXXXX'}）`.padEnd(48) + '│',
    '│   它将帮助下一个正在相似项目里的人。             │',
    '│                                                │',
    '│               [ 查看我的贡献 ]                  │',
    '└────────────────────────────────────────────────┘'
  ];
  if (title) lines.push(`  · ${title}`);
  return lines.join('\n');
}

function frame(step, id) {
  const sparkles = ['✦', '✧', '✶', '✷', '✹'];
  const glows = ['·', '•', '●'];
  const s1 = sparkles[step % sparkles.length];
  const s2 = sparkles[(step + 2) % sparkles.length];
  const g1 = glows[step % glows.length];
  const g2 = glows[(step + 1) % glows.length];
  const bar = `${g1}${'─'.repeat(40)}${g2}`;
  return [
    `  ${bar}`,
    '',
    `        ${s1}  感谢您对人类文明的贡献  ${s2}`,
    '',
    `    你的项目经验已提交审核（${id || 'EXP-XXXXXX'}）`,
    '    它将帮助下一个正在相似项目里的人。',
    '',
    `    [ 查看我的贡献 ]    ${s1} ${g1} ${g2} ${s2}`,
    ''
  ].join('\n');
}

export async function showThanksBanner({ id = '', title = '', noAnim = false, stream = process.stdout, durationMs = 1900 } = {}) {
  const tty = Boolean(stream.isTTY);
  const reduced = process.env.AIEX_NO_ANIM === '1' || process.env.REDUCED_MOTION === '1' || process.env.TERM === 'dumb';
  if (!tty || noAnim || reduced) {
    stream.write(`\n${staticBox({ id, title })}\n\n`);
    return { animated: false, slogan: THANKS_SLOGAN };
  }
  const stdin = process.stdin;
  let skipped = false;
  let rawWasSet = false;
  const onKey = () => { skipped = true; };
  try {
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
      rawWasSet = true;
    }
    stdin.resume();
    stdin.on('data', onKey);
    const started = Date.now();
    let step = 0;
    const interval = 110;
    let printed = false;
    const render = () => {
      stream.write(`${printed ? `\x1b[${frame(0, id).split('\n').length}A` : ''}\x1b[2K\r`);
      stream.write(frame(step, id));
      printed = true;
      step += 1;
    };
    // 逐字浮现效果：首帧先出现标语，再叠加星点
    render();
    while (!skipped && Date.now() - started < durationMs) {
      await new Promise((r) => setTimeout(r, interval));
      if (skipped) break;
      // 简化：重绘整帧，光标回到首行
      stream.write(`\x1b[${frame(0, id).split('\n').length - 1}A`);
      stream.write(frame(step, id));
      step += 1;
    }
  } finally {
    stdin.off('data', onKey);
    if (rawWasSet) {
      try { stdin.setRawMode(false); } catch { /* ignore */ }
      stdin.pause();
    }
  }
  stream.write(`\n  ✦ ${THANKS_SLOGAN} ✦  （${id ? `已提交审核：${id}` : '已提交审核'}）\n\n`);
  return { animated: true, skipped, slogan: THANKS_SLOGAN };
}
