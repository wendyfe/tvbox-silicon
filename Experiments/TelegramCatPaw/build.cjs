const { build } = require('esbuild');

build({
  entryPoints: ['source.cjs'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  loader: { '.html': 'text' },
  outfile: 'dist/index.js',
  plugins: [{
    name: 'javascript-websocket-dependencies',
    setup(builder) {
      builder.onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, args => ({
        path: require.resolve(args.path + '/fallback.js'),
      }));
    },
  }],
}).then(() => require('./checksum.cjs')).catch(() => { process.exitCode = 1; });
