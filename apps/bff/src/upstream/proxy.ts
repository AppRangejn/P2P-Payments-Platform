import { HttpException } from '@nestjs/common';
import type { Response } from 'express';
import {
  FORWARDED_RESPONSE_HEADERS,
  UpstreamResponse,
} from './upstream.client';

const MAX_TEXT = 300;

function cleanText(v: unknown): string | undefined {
  return typeof v === 'string' ? v.slice(0, MAX_TEXT) : undefined;
}

/**
 * The only parts of an upstream error body that reach the browser: Nest's
 * standard shape (`statusCode`, `error`, `message`) plus the domain `code`.
 * Anything else (stack traces, SQL, internal ids) is dropped, and text is
 * length-capped (spec §4.3: errors must not leak internals).
 */
export function publicErrorBody(status: number, body: unknown): object {
  const src =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)
      : {};
  const message = Array.isArray(src.message)
    ? src.message
        .slice(0, 20)
        .map(cleanText)
        .filter((m) => m !== undefined)
    : cleanText(src.message);
  return {
    statusCode: status,
    ...(cleanText(src.error) ? { error: cleanText(src.error) } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(cleanText(src.code) ? { code: cleanText(src.code) } : {}),
  };
}

/**
 * Turns an upstream answer into the BFF response: 4xx become the same status
 * with a sanitized body (the caller can act on it), success keeps its status
 * and body, and a small allow-list of headers is forwarded.
 */
export function relay(up: UpstreamResponse, res: Response): unknown {
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = up.headers.get(name);
    if (value !== null && value.length <= 256 && !/[\r\n]/.test(value)) {
      res.setHeader(name, value);
    }
  }
  if (up.status >= 400) {
    throw new HttpException(publicErrorBody(up.status, up.body), up.status);
  }
  res.status(up.status);
  return up.body ?? null;
}
