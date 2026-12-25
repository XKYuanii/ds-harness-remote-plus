import type { Action } from './ai-action.js'
import { controlActions } from './ai-controls.js'
import { catalogActions } from './ai-catalog.js'
import { settingsActions } from './ai-settings.js'
import { interactionActions } from './ai-interactions.js'
import { messageActions } from './ai-messages.js'
import { scheduleActions } from './ai-schedule.js'

export const actions: Record<string, Action> = Object.create(null)
for (const group of [controlActions, catalogActions, settingsActions, interactionActions, messageActions, scheduleActions]) {
  for (const [name, action] of Object.entries(group)) {
    if (Object.hasOwn(actions, name)) throw new Error('DUPLICATE_ACTION')
    actions[name] = action
  }
}
