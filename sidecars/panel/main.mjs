import { createPanelServer } from '../../src/server/index.mjs'

const port = Number(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
  process.env.ANTIGRAVITY_SIDECAR_UI_PORT ||
  process.env.PORT ||
  0
)
const server = createPanelServer()
server.listen(port, '127.0.0.1', () => {
  console.log(`[sidecar] listening on 127.0.0.1:${server.address().port}`)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close())
