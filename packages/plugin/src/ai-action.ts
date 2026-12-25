import { z } from 'zod'
import type { SessionRow } from './remote-session-tools.js'
import type { RemoteTypertGatewayTarget } from './typert-gateway-contract.js'

export const id = z.string().min(1).max(256)
export const operationId = z.string().regex(/^[0-9a-f]{32}$/)
export const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const host = { hostId: id }
const workspace = { ...host, workspaceId: id }
const session = { ...workspace, sessionId: id }

type Scope = 'host' | 'workspace' | 'session'
interface Access { g: RemoteTypertGatewayTarget; signal: AbortSignal }
interface AtSession extends Access { row: SessionRow }
interface Writer { dispatch(endpoint: string, args: Record<string, unknown>): Promise<unknown> }
export type ActionContext = Access & Partial<AtSession & Writer>
export interface Action {
  scope: Scope
  write: boolean
  description: string
  schema: z.ZodObject
  run(ctx: ActionContext, args: Record<string, unknown>): Promise<unknown>
}

// Define each operation once. The host validates the full address after binding
// resolution. The build exports the same field definitions to MCP and the CLI.
function define<C extends Access>() {
  return <B extends z.ZodRawShape>(scope: Scope, write: boolean, base: B) =>
    <F extends z.ZodRawShape>(description: string, fields: F,
      run: (ctx: C, args: z.infer<z.ZodObject<B>> & z.infer<z.ZodObject<F>>) => Promise<unknown>): Action => ({
      scope, write, description, schema: z.strictObject({ ...base, ...fields }),
      run(ctx, args) {
        return run(ctx as C, args as z.infer<z.ZodObject<B>> & z.infer<z.ZodObject<F>>)
      },
    })
}

export const sessionRead = define<AtSession>()('session', false, session)
export const sessionWrite = define<AtSession & Writer>()('session', true, { ...session, operationId })
export const workspaceRead = define<Access>()('workspace', false, workspace)
export const workspaceWrite = define<Access & Writer>()('workspace', true, { ...workspace, operationId })
export const hostRead = define<Access>()('host', false, host)
export const hostWrite = define<Access & Writer>()('host', true, { ...host, operationId })
