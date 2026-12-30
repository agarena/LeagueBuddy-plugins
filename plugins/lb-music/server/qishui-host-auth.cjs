'use strict';

/**
 * 汽水音乐官方扫码登录（原版 qishui-auth-v6 的宿主桥接适配器，GPL-3.0-only）。
 *
 * 原版 qishui-auth-v6.js 依赖 Electron 隐藏 BrowserWindow + 隔离 session + bdms.js
 * 生成签名参数，插件后端是普通 Node 子进程无法创建窗口；因此把该运行时托管到宿主
 * `auth.openWindow` 的 `qishui` 模式（electron/plugins/auth-window.js），本文件保持
 * 原版 qishui-auth-v6 对外接口（configure/getQrCode/checkQrConnect/clear），
 * 由 qishui-qr-login.js 原样调用。
 */

const crypto = require('crypto');
const os = require('os');
const QRCode = require('qrcode');
const config = require('./config.cjs');

let hooks = { getConfig: null, updateConfig: null };

function configure(next) {
  if (next && typeof next === 'object') hooks = next;
}

function randomDigits(length, firstMax = 9) {
  let value = String(crypto.randomInt(1, Math.max(2, firstMax + 1)));
  while (value.length < length) value += String(crypto.randomInt(0, 10));
  return value;
}

function ensureIdentity() {
  if (typeof hooks.getConfig !== 'function' || typeof hooks.updateConfig !== 'function') {
    throw new Error('Qishui V6 auth runtime is not configured');
  }
  const current = hooks.getConfig() || {};
  const patch = {};
  if (!current.deviceId) patch.deviceId = randomDigits(16, 8);
  if (!current.installId) patch.installId = randomDigits(15, 8);
  if (!current.verifyPortraitId) patch.verifyPortraitId = crypto.randomUUID() + '.login';
  if (!current.computerName) patch.computerName = os.hostname() || 'Windows-PC';
  if (Object.keys(patch).length) hooks.updateConfig(patch);
  const next = hooks.getConfig() || {};
  return {
    deviceId: String(next.deviceId),
    installId: String(next.installId),
    verifyPortraitId: String(next.verifyPortraitId),
    computerName: String(next.computerName || 'Windows-PC'),
  };
}

function hostAuthPayload(action, extra) {
  return Object.assign(
    {
      mode: 'qishui',
      action,
      assetsDir: config.paths.qishuiAssetsDir,
      identity: ensureIdentity(),
    },
    extra || {}
  );
}

async function getQrCode() {
  const identity = ensureIdentity();
  const result = await config.hostRequest('auth.openWindow', hostAuthPayload('create', { identity }));
  const token = result && result.token ? String(result.token) : '';
  const scanUrl = result && result.scanUrl ? String(result.scanUrl) : '';
  if (!token || !scanUrl) {
    const error = new Error('QISHUI_QR_PAYLOAD_INCOMPLETE');
    error.code = 'QISHUI_QR_PAYLOAD_INCOMPLETE';
    throw error;
  }
  if (result.msToken) hooks.updateConfig({ msToken: String(result.msToken) });
  const qrDataUrl = await QRCode.toDataURL(scanUrl, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 360,
    color: { dark: '#000000', light: '#ffffff' },
  });
  return {
    message: 'success',
    data: {
      token,
      qrcode: qrDataUrl,
      qrcode_index_url: String(result.qrcodeIndexUrl || ''),
      scan_url: scanUrl,
      expire_time: Number(result.expireTime || 0),
    },
  };
}

async function checkQrConnect(token) {
  const identity = ensureIdentity();
  const result = await config.hostRequest(
    'auth.openWindow',
    hostAuthPayload('check', { token: String(token || ''), identity })
  );
  if (result && (result.cookie || result.msToken)) {
    const patch = {};
    if (result.cookie) patch.cookie = String(result.cookie);
    if (result.msToken) patch.msToken = String(result.msToken);
    if (Object.keys(patch).length) hooks.updateConfig(patch);
  }
  const envelope = result && result.envelope && typeof result.envelope === 'object'
    ? result.envelope
    : { message: 'error', data: {} };
  return envelope;
}

async function clear() {
  try {
    await config.hostRequest('auth.openWindow', {
      mode: 'qishui',
      action: 'clear',
      assetsDir: config.paths.qishuiAssetsDir,
    });
  } catch (_) {}
}

module.exports = { configure, getQrCode, checkQrConnect, clear };
