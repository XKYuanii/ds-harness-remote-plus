import { createHash } from 'node:crypto'
import { z } from 'zod'
import { id, obj, sessionRead, sessionWrite, type ActionContext } from './ai-action.js'
import { historyRecords } from './remote-session-tools.js'

const seq = z.number().int().nonnegative().describe('Exact message event sequence from read or reply.')
const rating = z.enum(['positive', 'negative'])
const category = z.enum([
  'other', 'task-result', 'instruction-following', 'product-interaction',
  'service-stability', 'resource-cost', 'security-privacy-permission',
])
const ifVersion = id.describe('Observed feedback version from feedback. Omit only when creating a rating.')
const item = z.object({
  messageId: id, rating, category: category.optional(), note: z.string().optional(),
  version: id, createdAt: z.number().optional(), updatedAt: z.number().optional(),
})
const dimensions = { width: z.number().int().positive(), height: z.number().int().positive() }
const imageRef = z.object({
  attachmentId: id, mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  bytes: z.number().int().positive(), ...dimensions, name: z.string().optional(),
  originalDimensions: z.object(dimensions).optional(),
})

// session/attachment only uses sessionId for the permission scope. Derive the
// complete reference from a human-visible event, never from caller input.
async function visibleMessage({ g, signal }: ActionContext, sessionId: string, seq: number) {
  const request = { address: { kind: 'session', sessionId }, throughSeq: seq, maxMessages: 1 }
  const page = obj(await g.invoke({ namespace: 'session', method: 'page', args: { request }, signal }))
  const record = historyRecords(page).find(row => obj(row.event).seq === seq)
  const event = obj(record?.event)
  const data = obj(event.data)
  // Only append-origin records are part of the human transcript. Replacements
  // and injected context may refer to completely different attachments.
  if (event.surfaceOp === 'append' && (event.sessionId === undefined || event.sessionId === sessionId)) {
    if (event.type === 'user/message' && obj(data.source).kind === 'user') return { assistant: false, data }
    if (event.type === 'assistant/message') return { assistant: true, data: obj(data.message) }
  }
  throw new Error('MESSAGE_NOT_FOUND')
}

async function feedbackTarget(ctx: ActionContext, sessionId: string, seq: number) {
  const { assistant, data } = await visibleMessage(ctx, sessionId, seq)
  const visible = typeof data.content === 'string' ? data.content.length > 0 : Array.isArray(data.content)
    && data.content.some(part => ['text', 'image', 'file'].includes(String(obj(part).type)))
  if (!assistant || typeof data.id !== 'string' || !data.id || !visible) {
    throw new Error('ASSISTANT_MESSAGE_NOT_FOUND')
  }
  return data.id
}

// Native feedback returns a business result inside the Typert carrier result.
// A failed version check must never be turned into a successful write or retry.
function feedbackValue(value: unknown) {
  const result = obj(value)
  if (result.ok === undefined) return value // Some gateways unwrap the inner result.
  if (result.ok === true) return result.value
  if (result.ok === false) {
    switch (obj(result.error).code) {
      case 'version-conflict': throw new Error('FEEDBACK_VERSION_CONFLICT')
      case 'target-not-found': throw new Error('ASSISTANT_MESSAGE_NOT_FOUND')
      case 'note-blank': throw new Error('FEEDBACK_NOTE_BLANK')
      case 'note-too-large': throw new Error('FEEDBACK_NOTE_TOO_LARGE')
    }
  }
  throw new Error('INVALID_FEEDBACK_RESULT')
}

export const messageActions = {
  feedback: sessionRead('List native message ratings. Optionally filter to an assistant message by seq.', {
    seq: seq.optional(),
  }, async (ctx, { sessionId, seq }) => {
    const messageId = seq === undefined ? undefined : await feedbackTarget(ctx, sessionId, seq)
    const value = await ctx.g.invoke({
      namespace: 'messageFeedback', method: 'list', args: { request: { sessionId } }, signal: ctx.signal,
    })
    const { items } = z.object({ items: z.array(item) }).parse(feedbackValue(value))
    return messageId === undefined ? { items } : { seq, messageId, items: items.filter(row => row.messageId === messageId) }
  }),
  putFeedback: sessionWrite('Rate a finalized assistant message. Give ifVersion to replace an existing rating.', {
    seq, rating, category: category.optional(), note: z.string().min(1).optional(), ifVersion: ifVersion.optional(),
  }, async (ctx, { sessionId, seq, rating, category, note, ifVersion }) => {
    const messageId = await feedbackTarget(ctx, sessionId, seq)
    const request = { sessionId, messageId, rating, ifVersion: ifVersion ?? null,
      ...(note !== undefined && { note }), ...(category !== undefined && { category }) }
    const saved = item.parse(feedbackValue(await ctx.dispatch('messageFeedback/put', { request })))
    if (saved.messageId !== messageId || saved.rating !== rating) throw new Error('UNCONFIRMED_RESULT')
    return { seq, item: saved }
  }),
  deleteFeedback: sessionWrite('Withdraw the rating on an assistant message, retaining the message.', {
    seq, ifVersion,
  }, async (ctx, { sessionId, seq, ifVersion }) => {
    const messageId = await feedbackTarget(ctx, sessionId, seq)
    const request = { sessionId, messageId, ifVersion }
    const result = feedbackValue(await ctx.dispatch('messageFeedback/delete', { request }))
    if (obj(result).absent !== true) throw new Error('UNCONFIRMED_RESULT')
    return { seq, messageId, absent: true }
  }),
  image: sessionRead('Read one image from a visible message as Base64. The image index is zero-based, default 0.', {
    seq, index: z.number().int().nonnegative().optional(),
  }, async (ctx, { sessionId, seq, index = 0 }) => {
    const { data } = await visibleMessage(ctx, sessionId, seq)
    const images = Array.isArray(data.content) ? data.content.map(obj).filter(part => part.type === 'image') : []
    const parsed = imageRef.safeParse(images[index]?.attachment)
    if (!parsed.success) throw new Error('IMAGE_NOT_FOUND')
    const attachment = parsed.data
    const result = obj(await ctx.g.invoke({ namespace: 'session', method: 'attachment',
      args: { request: { sessionId, attachment } }, signal: ctx.signal }))
    if (result.ok === false) throw new Error('INVALID_IMAGE_RESULT')
    const response = result.ok === true ? obj(result.value) : result
    const ref = imageRef.safeParse(response.attachment)
    if (!ref.success || ref.data.attachmentId !== attachment.attachmentId || ref.data.mediaType !== attachment.mediaType
      || ref.data.bytes !== attachment.bytes || ref.data.width !== attachment.width || ref.data.height !== attachment.height
      || typeof response.data !== 'string') throw new Error('INVALID_IMAGE_RESULT')
    const bytes = Buffer.from(response.data, 'base64')
    if (bytes.length !== attachment.bytes || bytes.toString('base64') !== response.data
      || (attachment.attachmentId.startsWith('sha256:')
        && attachment.attachmentId !== 'sha256:' + createHash('sha256').update(bytes).digest('hex'))) {
      throw new Error('INVALID_IMAGE_RESULT')
    }
    const { name, mediaType, width, height } = attachment
    return { seq, index, type: 'image', mimeType: mediaType, name, width, height, bytes: bytes.length, data: response.data }
  }),
}
