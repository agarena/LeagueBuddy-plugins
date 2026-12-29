'use strict';

/**
 * 卡片题库偏好持久化：每张卡片（按宿主 slot id 区分）记住自己当前选中的题库 id，
 * 写到 <dataDir>/card-modes.json。切换后即使重启宿主，下次打开仍恢复上次的题库。
 * slot 固定为宿主的两个接入点（augment / item）；mode 为可扩展的题库 id，
 * 以后新增题库只需在前端题库注册表加一项，后端无需改动。
 */

const path = require('node:path');
const { readJsonFile, writeJsonAtomic } = require('./util.cjs');

const CARD_MODES_FILE = 'card-modes.json';
const VALID_SLOTS = ['augment', 'item'];
const BANK_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

function isValidSlot(value) {
  return VALID_SLOTS.includes(value);
}

function isValidMode(value) {
  return typeof value === 'string' && BANK_ID_RE.test(value);
}

function createCardModeStore({ dataDir } = {}) {
  const file = path.join(dataDir, CARD_MODES_FILE);

  function readAll() {
    const raw = readJsonFile(file, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const slot of VALID_SLOTS) {
      if (isValidMode(raw[slot])) out[slot] = raw[slot];
    }
    return out;
  }

  function getMode(slot) {
    if (!isValidSlot(slot)) return null;
    const all = readAll();
    return all[slot] || slot;
  }

  function setMode(slot, mode) {
    if (!isValidSlot(slot) || !isValidMode(mode)) return null;
    const all = readAll();
    all[slot] = mode;
    writeJsonAtomic(file, all);
    return mode;
  }

  return { file, readAll, getMode, setMode };
}

module.exports = { CARD_MODES_FILE, VALID_SLOTS, isValidSlot, isValidMode, createCardModeStore };
