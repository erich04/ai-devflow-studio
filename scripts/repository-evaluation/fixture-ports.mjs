import { createServer } from 'node:net'
import { once } from 'node:events'

// These two archived suites start their own HTTP/TCP fixtures on 127.0.0.1.
// Restrict Seatbelt to freshly allocated ports, never arbitrary existing loopback services.
const required = new Set([
  'apps/desktop/electron/native-coding-provider-trace.test.ts',
  'packages/shared/src/provider-error.test.ts',
])
export async function fixturePorts(command) {
  if (!command?.split(' ').some((f) => required.has(f))) return []
  const sockets = []
  try {
    for (let n = 0; n < 3; n++) {
      const s = createServer()
      s.listen(0, '127.0.0.1')
      sockets.push(s)
      await once(s, 'listening')
    }
    return sockets.map((s) => s.address().port)
  } finally {
    await Promise.all(sockets.map((s) => new Promise((done) => s.close(done))))
  }
}

function verify(ports) {
  if (
    !Array.isArray(ports) ||
    ports.length > 3 ||
    new Set(ports).size !== ports.length ||
    ports.some((p) => !Number.isSafeInteger(p) || p < 1024 || p > 65535)
  )
    throw Error('Invalid fixture ports')
}

export function fixturePolicy(ports) {
  verify(ports)
  return ports
    .map((p) =>
      [
        '(allow network-bind (local tcp "localhost:' + p + '"))',
        '(allow network-inbound (local tcp "localhost:' + p + '"))',
        '(allow network-outbound (remote tcp "localhost:' + p + '"))',
      ].join('\n'),
    )
    .join('\n')
}

// The only shim is port assignment for the exact ephemeral IPv4 bind overload.
// The real kernel, HTTP server, client, timeouts and assertions stay in use.
export function fixtureScript(ports) {
  verify(ports)
  if (!ports.length) return ''
  return `const proto=require('node:net').Server.prototype, original=proto.listen
const ports=${JSON.stringify(ports)}
proto.listen=function(...args){
 if(args[0]===0 && args[1]==='127.0.0.1'){
  const port=ports.shift()
  if(!port)throw Error('No free test fixture port')
  args[0]=port
  this.once('close',()=>ports.push(port))
 }
 return original.apply(this,args)
}
`
}
