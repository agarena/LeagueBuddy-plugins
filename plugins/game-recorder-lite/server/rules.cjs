'use strict'

// 局内事件规则引擎（纯逻辑，不直接做网络/磁盘/进程操作）。
// 规则仅三条：五杀（pentakill）、阵亡（death）、抢龙（steal）。
// 核心口径：按 EventID 去重、首帧只做基准、每条触发按自身事件时间独立计算 [event-pre, event+post]。
// 规则之间绝不互相取消或合并：阵亡不会结束对局监听，死后持续伤害完成的五杀照常触发。
// 阵亡双通道互补：ChampionKill(VictimName) 精确锚定 + allPlayers 自身 isDead 存活翻转兜底（与宿主实战规则一致），
// 同一次死亡在 6 秒去重窗内只出一个窗口；短暂离线恢复后规则引擎自动复活，绝不吞掉后续对局事件。

const DEATH_DEDUPE_MS = 6000

const { normText, isSelfName } = require('./live.cjs')
const { RULE_DEFS, RULE_MAP, RULE_IDS, DEFAULT_SETTINGS, getRuleWindowSeconds } = require('./presets.cjs')

function computeEventWallMs(eventTimeSec, snapshotGameTime, pollWallMs) {
  const t = Number(eventTimeSec)
  const g = Number(snapshotGameTime)
  const p = Number(pollWallMs)
  if (!Number.isFinite(p)) return 0
  if (!Number.isFinite(t) || !Number.isFinite(g)) return p
  // 事件发生在 eventTime，距离当前快照 gameTime 已过去 (g - t) 秒（游戏暂停时两者同步暂停）
  const deltaMs = (g - t) * 1000
  const est = p - deltaMs
  return Math.round(Math.min(p, Math.max(p - 20000, est)))
}

function isWinResult(result) {
  const r = normText(result)
  return r === 'win' || r === 'victory' || r === 'won' || r === '胜利'
}

function isLossResult(result) {
  const r = normText(result)
  return r === 'lose' || r === 'loss' || r === 'defeat' || r === 'losing' || r === '失败'
}

// 抢龙细分标签（均 ≤4 字，便于成片列表一眼区分抢的是什么目标）
function describeStealTarget(ev) {
  if (ev.name === 'BaronKill') return { label: '抢男爵', objective: '纳什男爵' }
  if (ev.name === 'HeraldKill') return { label: '抢先锋', objective: '峡谷先锋' }
  if (ev.name === 'DragonKill') {
    const dt = String(ev.dragonType || '').trim().toLowerCase()
    if (dt === 'elder') return { label: '抢远古龙', objective: '远古巨龙', dragonType: ev.dragonType }
    return { label: '抢小龙', objective: '小龙', dragonType: ev.dragonType || '' }
  }
  return { label: '抢龙', objective: '史诗野怪' }
}

function createRuleEngine(options = {}) {
  const getSettings = typeof options.getSettings === 'function'
    ? options.getSettings
    : () => DEFAULT_SETTINGS
  let gameSeq = 0
  let game = null

  function getGameId() {
    return game ? game.gameId : null
  }

  function buildWindowCommand(ruleId, label, evId, eventTimeSec, eventWallMs, ctx, extraMeta) {
    const settings = getSettings()
    const w = getRuleWindowSeconds(settings, ruleId)
    const pre = w.preSeconds
    const post = w.postSeconds
    const startWallMs = Math.max(0, Math.round(eventWallMs - pre * 1000))
    const endWallMs = Math.round(eventWallMs + post * 1000)
    return {
      type: 'window',
      ruleId,
      ruleName: (RULE_MAP[ruleId] && RULE_MAP[ruleId].name) || ruleId,
      label: label || (RULE_MAP[ruleId] && RULE_MAP[ruleId].label) || ruleId,
      eventId: String(evId),
      gameId: game ? game.gameId : '',
      eventTimeSec: Number(eventTimeSec) || 0,
      eventWallMs: Math.round(eventWallMs),
      startWallMs,
      endWallMs,
      preSeconds: pre,
      postSeconds: post,
      meta: Object.assign({ gameTimeSec: ctx && ctx.gameTime }, extraMeta || {})
    }
  }

  function makeGameEndedCommand(reason, endedAtWallMs) {
    if (!game) return null
    return {
      type: 'game-ended',
      gameId: game.gameId,
      reason,
      endedAtWallMs: Math.round(endedAtWallMs),
      gameTime: game.lastGameTime || 0,
      needVictoryLookup: false
    }
  }

  function startNewGame(snapshot, ctx) {
    gameSeq += 1
    const pollWallMs = Number(ctx.pollWallMs || ctx.wallMs) || Date.now()
    game = {
      gameId: ctx.gameId || `game-${gameSeq}-${pollWallMs}`,
      mapName: snapshot.mapName || '',
      mode: snapshot.mode || '',
      startedAtWallMs: pollWallMs,
      lastGameTime: snapshot.gameTime || 0,
      lastSeenWallMs: pollWallMs,
      initialized: false,
      seenIds: new Set(),
      ended: false,
      endedReason: '',
      gameEndWallMs: 0,
      selfAlive: undefined, // undefined = 首帧尚未播种存活基准
      selfPuuid: snapshot.selfPuuid || '',
      selfName: snapshot.selfName || '',
      recentDeathWallMs: []
    }
    return {
      type: 'game-started',
      gameId: game.gameId,
      mapName: game.mapName,
      mode: game.mode,
      startedAtWallMs: game.startedAtWallMs
    }
  }

  function matchRule(ruleId, ev, snapshot) {
    const settings = getSettings()
    const w = getRuleWindowSeconds(settings, ruleId)
    if (!w.enabled) return null

    switch (ruleId) {
      case 'pentakill': {
        // 只认自己五杀：连杀数 >=5 或 PentaKill 事件；死后持续伤害完成五杀同样会下发 Multikill(KillStreak>=5)
        const isPenta = (ev.name === 'Multikill' && ev.killStreak >= 5) || ev.name === 'PentaKill'
        if (!isPenta || !isSelfName(snapshot, ev.killerName)) return null
        return { label: '五杀', meta: { killStreak: ev.killStreak || 5 } }
      }
      case 'death': {
        if (ev.name !== 'ChampionKill' || !isSelfName(snapshot, ev.victimName) || isSelfName(snapshot, ev.killerName)) return null
        return { label: '阵亡', meta: { killerName: ev.killerName, victimName: ev.victimName } }
      }
      case 'steal': {
        if (ev.name !== 'BaronKill' && ev.name !== 'HeraldKill' && ev.name !== 'DragonKill') return null
        if (ev.stolen !== true) return null // 必须游戏判定为「抢来的」（Stolen=True / true）
        if (!isSelfName(snapshot, ev.killerName)) return null // 必须你自己最后一击
        const info = describeStealTarget(ev)
        return {
          label: info.label,
          meta: {
            objective: info.objective,
            dragonType: info.dragonType || '',
            killerName: ev.killerName,
            stolen: true
          }
        }
      }
      default:
        return null
    }
  }

  function update(snapshot, context = {}) {
    if (!snapshot || typeof snapshot !== 'object') return []
    const ctx = Object.assign({}, context, { gameTime: snapshot.gameTime })
    const pollWallMs = Number(ctx.pollWallMs != null ? ctx.pollWallMs : (ctx.wallMs != null ? ctx.wallMs : Date.now()))
    ctx.pollWallMs = pollWallMs
    const out = []

    // 新一局判定：游戏时间回退 >3s 或地图切换
    if (game) {
      const timeRewind = (Number(snapshot.gameTime) || 0) + 3 < (Number(game.lastGameTime) || 0)
      const mapChanged = !!(snapshot.mapName && game.mapName && snapshot.mapName !== game.mapName)
      if (timeRewind || mapChanged) {
        if (!game.ended) {
          const oldEnd = makeGameEndedCommand('new-game', game.lastSeenWallMs || pollWallMs)
          if (oldEnd) out.push(oldEnd)
        }
        game = null
      }
    }

    if (!game) out.push(startNewGame(snapshot, ctx))

    game.lastGameTime = Number(snapshot.gameTime) || 0
    game.mapName = snapshot.mapName || game.mapName
    game.mode = snapshot.mode || game.mode
    game.lastSeenWallMs = pollWallMs
    if (snapshot.selfName) game.selfName = snapshot.selfName
    if (snapshot.selfPuuid) game.selfPuuid = snapshot.selfPuuid

    // 更新自身存活状态（首帧只播种基准，不触发）
    const selfPlayers = Array.isArray(snapshot.players) ? snapshot.players.filter((p) => p && p.isSelf) : []
    const prevSelfAlive = game.selfAlive
    let selfDiedByState = false
    if (selfPlayers.length) {
      const aliveNow = !selfPlayers.some((p) => p.isDead === true)
      game.selfAlive = aliveNow
      if (prevSelfAlive === true && aliveNow === false) selfDiedByState = true
    }

    // 按 EventID 去重：把没见过的事件标记为已见
    const fresh = []
    const allEv = Array.isArray(snapshot.events) ? snapshot.events : []
    for (const ev of allEv) {
      if (!ev || ev.id == null) continue
      const id = String(ev.id)
      if (game.seenIds.has(id)) continue
      game.seenIds.add(id)
      fresh.push(ev)
    }
    if (game.seenIds.size > 20000) {
      const arr = [...game.seenIds].slice(-10000)
      game.seenIds = new Set(arr)
    }

    const isFirst = !game.initialized
    game.initialized = true
    if (isFirst) {
      // 首帧只做基准：绝不触发任何窗口或结束动作
      return out
    }

    if (game.ended) {
      // 只有真实 GameEnd 事件才永久锁死本局监听；短暂离线（live-unavailable）一旦 2999 恢复立即自动复活！
      if (game.endedReason && game.endedReason !== 'game-end-event') {
        game.ended = false
        game.endedReason = ''
      } else {
        return out
      }
    }

    fresh.sort((a, b) => (a.time - b.time) || (a.index - b.index))

    const deathRuleOn = getRuleWindowSeconds(getSettings(), 'death').enabled
    const hasRecentDeath = (nearWallMs) => {
      game.recentDeathWallMs = (game.recentDeathWallMs || []).filter((t) => Math.abs(nearWallMs - t) <= DEATH_DEDUPE_MS)
      return game.recentDeathWallMs.some((t) => Math.abs(t - nearWallMs) <= DEATH_DEDUPE_MS)
    }

    // 三条普通规则按各自事件独立触发；GameEnd 只标记本局结束、不取消任何已生成窗口
    for (const ev of fresh) {
      if (ev.name === 'GameEnd' || ev.name === 'Victory') continue
      for (const ruleId of RULE_IDS) {
        const hit = matchRule(ruleId, ev, snapshot)
        if (!hit) continue
        const eventWallMs = computeEventWallMs(ev.time, snapshot.gameTime, pollWallMs)
        if (ruleId === 'death') {
          if (hasRecentDeath(eventWallMs)) continue // 与 isDead 兜底通道针对同一次死亡只出一片
          game.recentDeathWallMs.push(eventWallMs)
          out.push(buildWindowCommand(ruleId, hit.label, ev.id, ev.time, eventWallMs, ctx, Object.assign({}, hit.meta, { via: 'ChampionKill' })))
          continue
        }
        out.push(buildWindowCommand(ruleId, hit.label, ev.id, ev.time, eventWallMs, ctx, hit.meta))
      }
    }

    // 阵亡兜底通道：ChampionKill 的 VictimName 没匹配上（或事件缺失），但自身 isDead 从活着变为死亡时照样触发
    if (selfDiedByState && deathRuleOn) {
      const approxEventWallMs = pollWallMs - 500 // 1s 轮询下观测延迟中位数约 0.5s，前 15s / 后 10s 窗口完整覆盖
      if (!hasRecentDeath(approxEventWallMs)) {
        game.recentDeathWallMs.push(approxEventWallMs)
        out.push(buildWindowCommand('death', '阵亡', `state-${Math.round(snapshot.gameTime * 10)}-${pollWallMs}`, snapshot.gameTime, approxEventWallMs, ctx, { via: 'isDead' }))
      }
    }

    // 对局结束信号：只标记 ended，后续不再接收普通新事件（但本帧 GameEnd 之前的事件已全部保留）
    const endEv = fresh.find((ev) => ev.name === 'GameEnd' || ev.name === 'Victory')
    if (endEv) {
      const eventWallMs = computeEventWallMs(endEv.time, snapshot.gameTime, pollWallMs)
      game.ended = true
      game.endedReason = 'game-end-event'
      game.gameEndWallMs = eventWallMs
      const endCmd = makeGameEndedCommand('game-end-event', eventWallMs)
      if (endCmd) out.push(endCmd)
    }

    return out
  }

  function markGameEnded(reason = 'live-unavailable', endedAtWallMs = Date.now()) {
    if (!game || game.ended) return []
    const endAt = Number(endedAtWallMs) || game.lastSeenWallMs || Date.now()
    game.ended = true
    game.endedReason = reason
    game.gameEndWallMs = endAt
    const cmd = makeGameEndedCommand(reason, endAt)
    return cmd ? [cmd] : []
  }

  // 兼容保留：已移除胜利规则，不再产生胜利窗口
  function confirmVictory() {
    return []
  }

  function reset() {
    game = null
  }

  function getState() {
    if (!game) return { active: false, game: null }
    return {
      active: !game.ended,
      game: {
        gameId: game.gameId,
        mapName: game.mapName,
        mode: game.mode,
        gameTime: game.lastGameTime,
        startedAtWallMs: game.startedAtWallMs,
        ended: game.ended,
        endedReason: game.endedReason || '',
        selfName: game.selfName || '',
        selfPuuid: game.selfPuuid || '',
        selfAlive: game.selfAlive,
        gameEndWallMs: game.gameEndWallMs,
        baselineSeeded: game.initialized,
        seenCount: game.seenIds.size
      }
    }
  }

  return {
    update,
    markGameEnded,
    confirmVictory,
    reset,
    getState,
    getGameId
  }
}

module.exports = {
  RULE_DEFS,
  computeEventWallMs,
  isWinResult,
  isLossResult,
  describeStealTarget,
  createRuleEngine
}
