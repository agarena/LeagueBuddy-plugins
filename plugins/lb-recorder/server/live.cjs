'use strict'

// Live Client Data（https://127.0.0.1:2999/liveclientdata/allgamedata）拉取与快照归一化。
// 只允许 loopback 地址，忽略自签证书；自我匹配同时兼容 Name 与 Name#TAG。

const https = require('node:https')

const LIVE_HOST = '127.0.0.1'
const LIVE_PORT = 2999
const LIVE_PATH = '/liveclientdata/allgamedata'
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1']

function normText(value) {
  return String(value == null ? '' : value).normalize('NFKC').trim().toLowerCase()
}

function teamInfo(teamRaw) {
  const k = normText(teamRaw)
  if (k === '100' || k === 'order' || k === 'team-100' || k === 'team_order' || k === 'blue' || k === '1') {
    return { num: 100, key: 'ORDER' }
  }
  if (k === '200' || k === 'chaos' || k === 'team-200' || k === 'team_chaos' || k === 'red' || k === '2') {
    return { num: 200, key: 'CHAOS' }
  }
  return { num: 0, key: '' }
}

function teamKeyFromAny(value) {
  return teamInfo(value).key
}

function baseNameOf(normName) {
  const idx = normName.lastIndexOf('#')
  return idx > 0 ? normName.slice(0, idx) : normName
}

function playerNamesOf(p) {
  if (!p || typeof p !== 'object') return []
  return [p.summonerName, p.riotId, p.riotIdGameName, p.displayName]
    .map((v) => String(v == null ? '' : v))
    .filter(Boolean)
}

function defaultRequestJson(url, timeout = 1500) {
  let parsed
  try { parsed = new URL(url) } catch (_) { return Promise.resolve(null) }
  if (parsed.protocol !== 'https:' || !LOOPBACK_HOSTS.includes(parsed.hostname)) return Promise.resolve(null)
  const timeoutMs = Math.max(200, Number(timeout) || 1500)

  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      resolve(value)
    }
    let req = null
    const hardTimer = setTimeout(() => {
      try { if (req) req.destroy() } catch (_) {}
      finish(null)
    }, timeoutMs + 300)
    if (typeof hardTimer.unref === 'function') hardTimer.unref()

    try {
      req = https.get(url, { rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
        if (!res || res.statusCode !== 200) {
          if (res) res.resume()
          finish(null)
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > 12 * 1024 * 1024) {
            try { res.destroy() } catch (_) {}
            finish(null)
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8')
            const obj = JSON.parse(text)
            finish(obj && typeof obj === 'object' ? obj : null)
          } catch (_) { finish(null) }
        })
        res.on('error', () => finish(null))
      })
    } catch (_) {
      finish(null)
      return
    }
    req.on('timeout', () => {
      try { req.destroy() } catch (_) {}
      finish(null)
    })
    req.on('error', () => finish(null))
  })
}

async function fetchLiveGameData(options = {}) {
  const host = options.host || LIVE_HOST
  if (!LOOPBACK_HOSTS.includes(host)) return null
  const port = Number(options.port || process.env.GAME_RECORDER_LIVE_PORT) || LIVE_PORT
  const pathname = options.path || LIVE_PATH
  const timeout = Number(options.timeout) || 1500
  const requester = typeof options.requestJson === 'function' ? options.requestJson : defaultRequestJson
  try {
    const raw = await requester(`https://${host}:${port}${pathname}`, timeout)
    return raw && typeof raw === 'object' ? raw : null
  } catch (_) {
    return null
  }
}

function buildSelfMatcher(raw, extraSelf = {}) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const active = data.activePlayer && typeof data.activePlayer === 'object' ? data.activePlayer : {}
  const players = Array.isArray(data.allPlayers) ? data.allPlayers : []

  const extraFullRiotId = (extraSelf && extraSelf.gameName && extraSelf.tagLine)
    ? `${extraSelf.gameName}#${extraSelf.tagLine}`
    : ''
  const activeRawNames = [active.summonerName, active.riotId, active.riotIdGameName, active.displayName,
    extraSelf && extraSelf.summonerName, extraSelf && extraSelf.riotId, extraSelf && extraSelf.gameName,
    extraFullRiotId]
    .filter((v) => v != null && String(v).trim())
  const activeExact = new Set()
  const activeBase = new Set()
  for (const n of activeRawNames) {
    const k = normText(n)
    if (!k) continue
    activeExact.add(k)
    activeBase.add(baseNameOf(k))
  }
  const activePuuids = [active.puuid, extraSelf && extraSelf.puuid]
    .map((v) => String(v == null ? '' : v).trim()).filter(Boolean)

  let best = null
  let bestScore = -1
  for (const p of players) {
    if (!p || typeof p !== 'object') continue
    let score = -1
    const puuid = String(p.puuid == null ? '' : p.puuid).trim()
    if (puuid && activePuuids.includes(puuid)) score = 100
    const names = playerNamesOf(p).map(normText).filter(Boolean)
    const fullHit = names.some((n) => activeExact.has(n))
    if (fullHit) score = Math.max(score, 50)
    if (score < 50) {
      const baseHit = names.some((n) => activeBase.has(baseNameOf(n)))
      if (baseHit) score = Math.max(score, 20)
    }
    if (score > bestScore) { bestScore = score; best = p }
  }

  const selfPlayer = bestScore >= 20 ? best : null
  const exactKeys = new Set(activeExact)
  const baseKeys = new Set(activeBase)
  if (selfPlayer) {
    for (const n of playerNamesOf(selfPlayer)) {
      const k = normText(n)
      if (!k) continue
      exactKeys.add(k)
      baseKeys.add(baseNameOf(k))
    }
  }

  function isSelfName(value) {
    const k = normText(value)
    if (!k) return false
    if (exactKeys.has(k)) return true
    const b = baseNameOf(k)
    if (baseKeys.has(b)) return true
    return false
  }

  const info = selfPlayer ? teamInfo(selfPlayer.team) : { num: 0, key: '' }
  const displaySelf = selfPlayer
    ? String(selfPlayer.riotId || selfPlayer.summonerName || selfPlayer.riotIdGameName || '')
    : String(active.summonerName || '')

  return {
    isSelfName,
    exactKeys,
    baseKeys,
    selfPlayer,
    selfTeam: info.key,
    selfTeamNum: info.num,
    selfPuuid: selfPlayer ? String(selfPlayer.puuid || '') : String(active.puuid || ''),
    selfName: displaySelf,
    selfKeys: [...exactKeys, ...baseKeys].filter((v, i, arr) => arr.indexOf(v) === i)
  }
}

function lookupPlayerTeam(snapshot, rawName) {
  if (!rawName || !snapshot || !Array.isArray(snapshot.players)) return null
  const k = normText(rawName)
  if (!k) return null
  const b = baseNameOf(k)
  // 先精确匹配全名（含 #tag），再退基础名
  for (const p of snapshot.players) {
    if (p.fullNames && p.fullNames.includes(k)) return p
  }
  for (const p of snapshot.players) {
    if (p.names && p.names.includes(b)) return p
  }
  return null
}

function eventNamePriority(name) {
  if (name === 'ChampionKill') return 0
  if (name === 'Multikill' || name === 'PentaKill') return 1
  return 2
}

function extractSnapshot(raw, extraSelf = {}) {
  if (!raw || typeof raw !== 'object') return null
  const gameData = raw.gameData && typeof raw.gameData === 'object' ? raw.gameData : {}
  const matcher = buildSelfMatcher(raw, extraSelf)
  const allPlayers = Array.isArray(raw.allPlayers) ? raw.allPlayers : []
  const selfPlayerIdx = matcher.selfPlayer ? allPlayers.indexOf(matcher.selfPlayer) : -1
  const players = allPlayers.map((p, idx) => {
    const pObj = p && typeof p === 'object' ? p : {}
    const info = teamInfo(pObj.team)
    const rawNames = playerNamesOf(pObj)
    const fullNames = rawNames.map(normText).filter(Boolean)
    const names = []
    for (const n of fullNames) {
      names.push(n, baseNameOf(n))
    }
    const isSelfByPuuid = !!(matcher.selfPuuid && pObj.puuid && String(pObj.puuid) === matcher.selfPuuid)
    const isSelf = selfPlayerIdx >= 0 ? (idx === selfPlayerIdx || isSelfByPuuid) : isSelfByPuuid
    return {
      index: idx,
      puuid: String(pObj.puuid || ''),
      fullNames,
      names: [...new Set(names)],
      teamNum: info.num,
      teamKey: info.key,
      isDead: pObj.isDead === true,
      isSelf,
      championName: String(pObj.championName || '')
    }
  })

  const eventsContainer = raw.events && typeof raw.events === 'object' ? raw.events : {}
  const rawEvents = Array.isArray(eventsContainer.events)
    ? eventsContainer.events
    : (Array.isArray(eventsContainer.Events) ? eventsContainer.Events : (Array.isArray(raw.events) ? raw.events : []))

  const events = []
  for (let index = 0; index < rawEvents.length; index += 1) {
    const ev = rawEvents[index]
    if (!ev || typeof ev !== 'object' || !ev.EventName) continue
    const name = String(ev.EventName)
    let winningTeam = ''
    if (name === 'GameEnd' || name === 'Victory' || ev.WinningTeam != null || ev.Winner != null) {
      winningTeam = String(ev.WinningTeam != null ? ev.WinningTeam : (ev.Winner != null ? ev.Winner : (ev.Team != null ? ev.Team : (ev.TeamID != null ? ev.TeamID : (ev.TeamId != null ? ev.TeamId : '')))))
    }
    events.push({
      index,
      id: ev.EventID != null ? String(ev.EventID) : `idx:${index}`,
      name,
      time: Number(ev.EventTime) || 0,
      killerName: String(ev.KillerName || ''),
      victimName: String(ev.VictimName || ''),
      assists: Array.isArray(ev.Assisters) ? ev.Assisters.map((n) => String(n || '')) : [],
      killStreak: Number(ev.KillStreak) || 0,
      acer: String(ev.Acer || ''),
      acingTeam: String(ev.AcingTeam || ''),
      stolen: ev.Stolen === true || String(ev.Stolen).toLowerCase() === 'true',
      dragonType: String(ev.DragonType || ''),
      result: String(ev.Result != null ? ev.Result : (ev.GameResult != null ? ev.GameResult : '')),
      winningTeam
    })
  }
  events.sort((a, b) => a.time - b.time || eventNamePriority(a.name) - eventNamePriority(b.name) || a.index - b.index)

  return {
    gameTime: Math.max(0, Number(gameData.gameTime) || 0),
    mapName: String(gameData.mapName || ''),
    mode: String(gameData.gameMode || ''),
    selfKeys: matcher.selfKeys,
    selfTeam: matcher.selfTeam,
    selfTeamNum: matcher.selfTeamNum,
    selfPuuid: matcher.selfPuuid,
    selfName: matcher.selfName,
    players,
    events
  }
}

function isSelfName(snapshot, value) {
  if (!snapshot || !value) return false
  const k = normText(value)
  if (!k) return false
  if (Array.isArray(snapshot.selfKeys)) {
    for (const key of snapshot.selfKeys) {
      if (key === k) return true
    }
    const b = baseNameOf(k)
    for (const key of snapshot.selfKeys) {
      if (key === b) return true
    }
  }
  return false
}

module.exports = {
  LIVE_HOST,
  LIVE_PORT,
  LIVE_PATH,
  normText,
  baseNameOf,
  teamInfo,
  teamKeyFromAny,
  defaultRequestJson,
  fetchLiveGameData,
  buildSelfMatcher,
  lookupPlayerTeam,
  extractSnapshot,
  isSelfName
}
