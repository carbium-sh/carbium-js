// Makes geyser.json from proto/, the public Yellowstone files without the two calls Carbon Stream does not serve: node src/geyser.mjs
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const protobuf = createRequire(createRequire(import.meta.url).resolve('@grpc/proto-loader'))('protobufjs')
const root = new protobuf.Root()
root.resolvePath = (_from, name) => fileURLToPath(new URL(`proto/${name.split('/').pop()}`, import.meta.url))
await root.load(['geyser.proto'])
root.resolveAll()
writeFileSync(new URL('geyser.json', import.meta.url), JSON.stringify(root.toJSON()))
