/** Every package in the bundles, under the one it is resolved from: tsdown refuses any other, and build.ts adds the licence of each. */
export const BUNDLED: Record<string, string[]> = {
  '': ['ws', 'jsonc-parser', '@carbium/mcp', '@grpc/grpc-js', '@grpc/proto-loader'],
  '@carbium/mcp': ['zod', '@modelcontextprotocol/server'],
  '@modelcontextprotocol/server': ['@modelcontextprotocol/core'],
  '@grpc/grpc-js': ['@js-sdsl/ordered-map'],
  '@grpc/proto-loader': ['protobufjs', 'long', 'lodash.camelcase'],
  protobufjs: ['aspromise', 'base64', 'codegen', 'eventemitter', 'fetch', 'float', 'path', 'pool', 'utf8'].map((part) => `@protobufjs/${part}`),
}
