'use strict';

/**
 * 英雄问答（aram-quiz）· 共享 HTTP 工具
 * 仅依赖 Node 内置模块；本地服务只监听 127.0.0.1，所有 /api/* 必须带 token。
 */

const crypto = require('node:crypto');

const MAX_BODY_BYTES = 64 * 1024;

function corsHeaders(extra) {
  return Object.assign(
    {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type, x-lb-token',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Max-Age': '600',
    },
    extra || {}
  );
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(data == null ? null : data), 'utf8');
  res.writeHead(
    status,
    corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
  );
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, {
    error: message || '请求失败',
    message: message || '请求失败',
    code: code || undefined,
  });
}

function readBody(req, maxBytes) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : MAX_BODY_BYTES;
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > limit) {
      const err = new Error('请求体过大');
      err.code = 'BODY_TOO_LARGE';
      err.statusCode = 413;
      reject(err);
      req.destroy();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.code = 'BODY_TOO_LARGE';
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (_) {
        const err = new Error('请求体不是合法 JSON');
        err.code = 'INVALID_JSON';
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

module.exports = {
  MAX_BODY_BYTES,
  corsHeaders,
  sendJson,
  sendError,
  readBody,
  tokenMatches,
};
