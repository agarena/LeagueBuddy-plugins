'use strict';

/**
 * 音频文件响应辅助：按扩展名映射 Content-Type、按 Range 流式返回本地文件。
 * 供本地音乐与播放缓存复用。
 */

const fs = require('fs');

const AUDIO_MIME_BY_EXT = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
};

function audioContentTypeForExt(ext) {
  const key = String(ext || '').replace(/^\./, '').toLowerCase();
  return AUDIO_MIME_BY_EXT[key] || 'application/octet-stream';
}

function audioExtForContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('flac')) return '.flac';
  if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
  if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('aac')) return '.m4a';
  if (ct.includes('ogg') || ct.includes('opus')) return '.ogg';
  if (ct.includes('wav')) return '.wav';
  return '.mp3';
}

function writeRangeNotSatisfiable(res, headers, total) {
  res.writeHead(416, Object.assign({}, headers, {
    'Content-Range': 'bytes */' + total,
    'Content-Length': 0,
  }));
  res.end();
}

function pipeFileStream(stream, res) {
  const destroy = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', destroy);
  res.once('error', destroy);
  stream.on('error', () => {
    destroy();
    try { res.destroy(); } catch (_) {}
  });
  stream.pipe(res);
}

function serveFileWithRange(req, res, filePath, contentType, extraHeaders) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    return false;
  }
  if (!stat.isFile()) return false;
  const total = stat.size;
  const headers = Object.assign(
    {
      'Content-Type': contentType || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
    extraHeaders || {}
  );
  const rangeRaw = req && req.headers && req.headers.range ? String(req.headers.range).trim() : '';
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeRaw);
  if (match) {
    let start;
    let end;
    if (match[1] === '' && match[2] === '') {
      writeRangeNotSatisfiable(res, headers, total);
      return true;
    }
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        writeRangeNotSatisfiable(res, headers, total);
        return true;
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? total - 1 : Number(match[2]);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
      writeRangeNotSatisfiable(res, headers, total);
      return true;
    }
    if (end >= total) end = total - 1;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    pipeFileStream(fs.createReadStream(filePath, { start, end }), res);
    return true;
  }
  headers['Content-Length'] = total;
  res.writeHead(200, headers);
  pipeFileStream(fs.createReadStream(filePath), res);
  return true;
}

module.exports = {
  AUDIO_MIME_BY_EXT,
  audioContentTypeForExt,
  audioExtForContentType,
  serveFileWithRange,
};
