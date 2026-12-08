/** Immutable DSH role configuration admits only project tools and the controller's inference service. */
import { z } from 'zod'

/** The only active role is the internal Chat conversation. */
export const roleSchema = z.literal('chat')

/** Only these tool names belong to the chat agent. */
export const roleTools = {
  chat: ['send_voice', 'plan_opportunity', 'read_files', 'search_memory', 'request_identity_binding', 'confirm_identity_binding'],
} as const
