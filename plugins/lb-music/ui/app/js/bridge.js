/* Listen1 播放器桥接（插件 iframe 版）
 *
 * 原版支持 front / background 两种模式（background 依赖 chrome 扩展后台页）。
 * 插件 iframe 内只保留 front 模式：音频播放器与 UI 在同一环境（window.threadPlayer）。
 */

function getFrontPlayer() {
  return window.threadPlayer;
}

function getPlayer(mode) {
  if (mode === 'front') {
    return getFrontPlayer();
  }
  return getFrontPlayer();
}

function getPlayerAsync(mode, callback) {
  return callback(getFrontPlayer());
}

const frontPlayerListener = [];
function addFrontPlayerListener(listener) {
  frontPlayerListener.push(listener);
}

function addPlayerListener(mode, listener) {
  return addFrontPlayerListener(listener);
}

function frontPlayerSendMessage(message) {
  frontPlayerListener.forEach((listener) => {
    listener(message);
  });
}

function playerSendMessage(mode, message) {
  frontPlayerSendMessage(message);
}
