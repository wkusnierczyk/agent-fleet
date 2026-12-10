import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';

/** An error whose message the caller is to see. */
export const refuse = (status: 400 | 403 | 404 | 409, message: string): HTTPException =>
  new HTTPException(status, { res: Response.json({ error: message }, { status }) });

/** The request's JSON body in the shape of `schema`; anything else is refused with what is wrong. */
export async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const input: unknown = await c.req.json().catch(() => undefined);
  const result = schema.safeParse(input);
  if (!result.success) throw refuse(400, z.prettifyError(result.error));
  return result.data;
}

/** The numeric id in the path. */
export function idOf(c: Context): number {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id)) throw refuse(404, 'no such record');
  return id;
}
