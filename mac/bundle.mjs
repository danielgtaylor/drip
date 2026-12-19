// Bundle the studio in a standalone local document. WKWebView can load
// it offline without a localhost server or relaxed file-origin permissions.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const asset = (ext) => readdirSync('dist/assets').find((f) => f.endsWith(ext))
const data = (file, type) => 'data:' + type + ';base64,' + readFileSync('dist/' + file).toString('base64')
const css = readFileSync('dist/assets/' + asset('.css'), 'utf8').replace(
  /url\([^)]*woff2[^)]*\)/g,
  'url(' + data('assets/' + asset('.woff2'), 'font/woff2') + ')',
)
const js = readFileSync('dist/assets/' + asset('.js'), 'utf8').replaceAll(
  './mark.png?v=4',
  data('mark.png', 'image/png'),
)
const sample = data('alpine.png', 'image/png')
const html = readFileSync('dist/index.html', 'utf8')
  .replace(/<link rel="(?:apple-touch-icon|manifest)".*?>/g, '')
  .replace(/<script .*?<\/script>/, '')
  .replace(/<link rel="stylesheet".*?>/, () => '<style>' + css + '</style>')
  .replaceAll('./favicon.png?v=4', data('favicon.png', 'image/png'))
  .replace(
    '</body>',
    () =>
      '<script>window.dripSample="' +
      sample +
      '"</script><script type="module">' +
      js.replaceAll('</script', '<\\/script') +
      '</script></body>',
  )
writeFileSync('build/Drip.app/Contents/Resources/studio.html', html)
