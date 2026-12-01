import { Hono } from 'hono'
import { sandboxStatus } from '../../sandbox/status.js'

export const sandboxRoutes = new Hono()

sandboxRoutes.get('/', c => c.json(sandboxStatus()))
