'use strict';

/**
 * 卡片题型偏好持久化：每张卡片（按宿主 slot id 区分）记住自己当前显示的是
 * 海克斯问答（augment）还是出装问答（item），写到 <dataDir>/card-modes.json。
 * 切换后即使重启宿主，下次打开仍恢复上次的题型。
 */

const path = require('node:path');
const { readJsonFile, writeJsonAtomic } = require('./util.cjs');

const CARD_MODES_FILE = 'card-modes.json';
const VALID_MODES = ['augment', 'item'];

function isValidMode(value) {
  return VALID_MODES.includes(value);
}

function createCardModeStore({ dataDir } = {}) {
  const file = path.join(dataDir, CARD_MODES_FILE);

  function readAll() {
    const raw = readJsonFile(file, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const slot of VALID_MODES) {
      if (isValidMode(raw[slot])) out[slot] = raw[slot];
    }
    return out;
  }

  function getMode(slot) {
    if (!isValidMode(slot)) return null;
    const all = readAll();
    return all[slot] || slot;
  }

  function setMode(slot, mode) {
    if (!isValidMode(slot) || !isValidMode(mode)) return null;
    const all = readAll();
    all[slot] = mode;
    writeJsonAtomic(file, all);
    return mode;
  }

  return { file, readAll, getMode, setMode };
}

module.exports = { CARD_MODES_FILE, VALID_MODES, isValidMode, createCardModeStore };
