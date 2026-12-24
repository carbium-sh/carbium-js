import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  dts: true,
  fixedExtension: true,
  target: 'node22',
  platform: 'neutral',
  clean: true,
})
