// Port of src/routes/assistant.rs — `POST /assistant/query` (Bearer) and its internal twin
// for the Discord bot.
//
// Both routes are thin: identity in, `assistant.answer()` out. The engine owns routing,
// grounding, charging and refunding, so the two callers cannot drift apart.
import { ok, readJson, requireUser } from '../http';
import type { RouteDef } from '../http';
import { answer, searchRowJson, userForDiscord } from '../assistant';
import type { Answer } from '../assistant';

function payload(result: Answer): Record<string, any> {
  return {
    intent: result.intent,
    reply: result.reply,
    jobs: result.rows.map((row) => searchRowJson(row)),
    credits: result.credits,
  };
}

export const routes: RouteDef[] = [
  {
    // The web portal's variant: the member is identified by their token.
    method: 'POST',
    pattern: '/assistant/query',
    auth: 'protected',
    handler: async (ctx) => {
      const body = await readJson<Record<string, any>>(ctx.req);
      const message = typeof body?.message === 'string' ? body.message : '';
      const user = requireUser(ctx);
      const result = await answer(ctx.state, user.id, message);
      return ok(payload(result), { charged_queries: result.charged_queries });
    },
  },
  {
    // The bot's variant: a Discord member has no bearer token, so the snowflake is the
    // identity. An unknown snowflake is a 404 — the bot registers the member first.
    method: 'POST',
    pattern: '/internal/assistant/query',
    auth: 'internal',
    handler: async (ctx) => {
      const body = await readJson<Record<string, any>>(ctx.req);
      const discordId = typeof body?.discord_id === 'string' ? body.discord_id : '';
      const message = typeof body?.message === 'string' ? body.message : '';
      const userId = await userForDiscord(ctx.state, discordId);
      const result = await answer(ctx.state, userId, message);
      return ok(payload(result), {
        charged_queries: result.charged_queries,
        user_id: userId,
      });
    },
  },
];
