// Employer uploads: POST /uploads (signed-in) stores a file in R2 (binding FILES) and
// returns its public URL; GET /files/:key serves it back. Used for employer logos and
// posting attachments (ToR / job description documents).
import { badRequest, notFound } from '../error';
import { ok, requireUser, type Ctx, type RouteDef } from '../http';

/** Big enough for a scanned ToR, small enough to keep a bad upload cheap. */
const MAX_BYTES = 10 * 1024 * 1024;

/** Content types a posting may carry → the stored key's extension. */
const ALLOWED: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
};

const KEY_PATTERN = /^[a-zA-Z0-9_-]+\.(png|jpg|webp|gif|svg|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv)$/;

export const routes: RouteDef[] = [
  { method: 'POST', pattern: '/uploads', auth: 'protected', handler: upload },
  { method: 'GET', pattern: '/files/:key', auth: 'public', handler: serve },
];

async function upload(ctx: Ctx): Promise<Response> {
  requireUser(ctx);

  let form: FormData;
  try {
    form = await ctx.req.formData();
  } catch {
    throw badRequest('Send the file as multipart/form-data in a `file` field.');
  }
  const entry = form.get('file');
  if (!entry || typeof entry === 'string') throw badRequest('No file was attached.');

  const file = entry as File;
  const type = (file.type || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED[type];
  if (!ext) {
    throw badRequest('That file type is not supported — upload an image, PDF, Word, Excel or PowerPoint file.');
  }
  if (file.size <= 0) throw badRequest('The file is empty.');
  if (file.size > MAX_BYTES) throw badRequest('The file is larger than 10 MB.');

  const key = `${crypto.randomUUID()}.${ext}`;
  await ctx.env.FILES.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: type },
  });

  const origin = new URL(ctx.req.url).origin;
  return ok(
    {
      url: `${origin}/files/${key}`,
      key,
      name: file.name || `upload.${ext}`,
      size: file.size,
      content_type: type,
    },
    undefined,
    201,
  );
}

async function serve(ctx: Ctx): Promise<Response> {
  const key = ctx.params.key;
  if (!KEY_PATTERN.test(key)) throw notFound('File not found');
  const object = await ctx.env.FILES.get(key);
  if (!object) throw notFound('File not found');

  const headers = new Headers();
  headers.set('content-type', object.httpMetadata?.contentType || 'application/octet-stream');
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('content-disposition', `inline; filename="${key}"`);
  return new Response(object.body, { headers });
}
