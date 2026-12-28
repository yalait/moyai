import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import type { AppConfig } from "../config.js"
import { actionPath } from "../mattermost/actions.js"
import type { MattermostChat } from "../mattermost/index.js"
import { WorkspaceError } from "../workspace/messages.js"

const admin = "/api/admin/integrations/mattermost"
const revision = z.string().uuid()
const credentials = z.object({
  revision: revision.nullable(), baseUrl: z.string().trim().min(1).max(2048),
  botToken: z.string().trim().min(1).max(4096).regex(/^\S+$/),
}).strict()

export function registerMattermostRoutes(app: FastifyInstance, config: AppConfig, chat?: MattermostChat) {
  // The sealed, post-bound DM capability authenticates a click, not a browser cookie.
  if (chat) app.post(actionPath, { bodyLimit: 16_384, config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async request => chat.handleAction(request.body).catch(() => ({ ephemeral_text: "Check the current session in Moyai." })))
  app.register(async routes => {
    // Parser and database errors may contain credentials.
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError) return reply.code(error.statusCode).send({ error: error.message })
      const status = error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500
      return reply.code(status).send({ error: status === 400 ? "Check your Mattermost settings and try again." : "Mattermost settings are unavailable." })
    })
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (!can(user, "mattermost.manage")) return reply.code(403).send({ error: "You don’t have permission to manage Mattermost." })
    })
    if (!chat) {
      routes.get(admin, async () => { throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503) })
      return
    }
    const limited = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }
    routes.get(admin, async () => chat.status())
    routes.post(`${admin}/test`, limited, async () => chat.status(true))
    routes.put(admin, { bodyLimit: 8192, ...limited }, async request => {
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter your Mattermost server URL and bot token.")
      const { revision, ...settings } = parsed.data
      return chat.save(revision, settings)
    })
    routes.delete(admin, async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Mattermost settings and try again.", 409)
      return chat.save(parsed.data.revision, null)
    })
  })
}
