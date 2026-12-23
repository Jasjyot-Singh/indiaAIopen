import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: Record<string, unknown>) => new HttpError(400, 'bad_request', msg, details);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const fields = Object.fromEntries(r.error.issues.map((i) => [i.path.join('.') || '_', i.message]));
    throw new HttpError(400, 'validation_error', 'Invalid request', { fields });
  }
  return r.data;
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: 'not_found', message: `No route for ${req.method} ${req.path}` });
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'validation_error', message: 'Invalid request' });
    return;
  }
  // body-parser errors (malformed JSON, too large)
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'invalid_json', message: 'Request body is not valid JSON' });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'payload_too_large', message: 'Request body too large' });
    return;
  }
  console.error('[http] unhandled error', err);
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong' });
};
