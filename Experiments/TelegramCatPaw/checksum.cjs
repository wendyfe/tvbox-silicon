const { createHash } = require('node:crypto');
const fs = require('node:fs');
const digest = createHash('md5').update(fs.readFileSync('dist/index.js')).digest('hex');
fs.writeFileSync('dist/index.js.md5', digest + '\n');
